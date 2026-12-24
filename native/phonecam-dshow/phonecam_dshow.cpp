#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <olectl.h>
#include <dshow.h>
#include <dvdmedia.h>
#include <mmsystem.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <mutex>
#include <thread>
#include <vector>

#include "phonecam_shm.h"

// ============================================================================
// Standalone PhoneCam DirectShow Virtual Camera & Windows 11 MF Virtual Camera
// Zero external dependencies (no OBS, no UnityCapture, no Windows SDK BaseClasses)
// ============================================================================

// {7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9001} -> PhoneCam Camera
static const GUID CLSID_PhoneCamCamera = {
    0x7b4e2d91, 0x4a18, 0x4f3c, {0x9e, 0x62, 0x8c, 0x1d, 0x5f, 0x3a, 0x90, 0x01}
};

// {7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9002} -> Legacy PhoneCam Microphone (purged on register/unregister)
static const GUID CLSID_LegacyPhoneCamAudio = {
    0x7b4e2d91, 0x4a18, 0x4f3c, {0x9e, 0x62, 0x8c, 0x1d, 0x5f, 0x3a, 0x90, 0x02}
};

static HMODULE g_hModule = nullptr;
static std::atomic<long> g_dllRefCount{0};

static void FreeMediaTypeData(AM_MEDIA_TYPE& mt) {
    if (mt.cbFormat != 0 && mt.pbFormat != nullptr) {
        CoTaskMemFree(mt.pbFormat);
        mt.cbFormat = 0;
        mt.pbFormat = nullptr;
    }
    if (mt.pUnk != nullptr) {
        mt.pUnk->Release();
        mt.pUnk = nullptr;
    }
}

static HRESULT CopyMediaTypeData(AM_MEDIA_TYPE* dst, const AM_MEDIA_TYPE* src) {
    if (!dst || !src) return E_POINTER;
    *dst = *src;
    dst->pbFormat = nullptr;
    dst->pUnk = nullptr;
    if (src->cbFormat > 0 && src->pbFormat != nullptr) {
        dst->pbFormat = static_cast<BYTE*>(CoTaskMemAlloc(src->cbFormat));
        if (!dst->pbFormat) {
            dst->cbFormat = 0;
            return E_OUTOFMEMORY;
        }
        std::memcpy(dst->pbFormat, src->pbFormat, src->cbFormat);
    }
    if (src->pUnk) {
        dst->pUnk = src->pUnk;
        dst->pUnk->AddRef();
    }
    return S_OK;
}

static AM_MEDIA_TYPE* CreateMediaTypeCopy(const AM_MEDIA_TYPE* src) {
    auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
    if (!mt) return nullptr;
    std::memset(mt, 0, sizeof(AM_MEDIA_TYPE));
    if (FAILED(CopyMediaTypeData(mt, src))) {
        CoTaskMemFree(mt);
        return nullptr;
    }
    return mt;
}

// ============================================================================
// Video Format Table (YUY2 + NV12 + RGB24 across 4K/1440p/1080p/720p/480p @ 60 & 30fps)
// ============================================================================
enum class VideoPixFmt {
    Yuy2  = 0,
    Nv12  = 1,
    Rgb24 = 2,
};

struct VideoCapSpec {
    int width;
    int height;
    int fps;
    VideoPixFmt fmt;
};

static const VideoCapSpec kVideoCaps[] = {
    // YUY2 (universal DirectShow default)
    {1920, 1080, 60, VideoPixFmt::Yuy2},
    {1920, 1080, 30, VideoPixFmt::Yuy2},
    {3840, 2160, 60, VideoPixFmt::Yuy2},
    {3840, 2160, 30, VideoPixFmt::Yuy2},
    {2560, 1440, 60, VideoPixFmt::Yuy2},
    {2560, 1440, 30, VideoPixFmt::Yuy2},
    {1280,  720, 60, VideoPixFmt::Yuy2},
    {1280,  720, 30, VideoPixFmt::Yuy2},
    { 640,  480, 30, VideoPixFmt::Yuy2},
    // NV12 (preferred by modern WebRTC / Electron / Chromium / MF bridges)
    {1920, 1080, 60, VideoPixFmt::Nv12},
    {1920, 1080, 30, VideoPixFmt::Nv12},
    {3840, 2160, 60, VideoPixFmt::Nv12},
    {3840, 2160, 30, VideoPixFmt::Nv12},
    {2560, 1440, 60, VideoPixFmt::Nv12},
    {2560, 1440, 30, VideoPixFmt::Nv12},
    {1280,  720, 60, VideoPixFmt::Nv12},
    {1280,  720, 30, VideoPixFmt::Nv12},
    { 640,  480, 30, VideoPixFmt::Nv12},
    // RGB24 (legacy DirectShow apps)
    {1920, 1080, 30, VideoPixFmt::Rgb24},
    {1280,  720, 30, VideoPixFmt::Rgb24},
    { 640,  480, 30, VideoPixFmt::Rgb24},
};
static constexpr int kVideoCapCount = static_cast<int>(sizeof(kVideoCaps) / sizeof(kVideoCaps[0]));

static inline GUID PixFmtToSubtype(VideoPixFmt fmt) {
    if (fmt == VideoPixFmt::Nv12) return MEDIASUBTYPE_NV12;
    if (fmt == VideoPixFmt::Rgb24) return MEDIASUBTYPE_RGB24;
    return MEDIASUBTYPE_YUY2;
}

static inline VideoPixFmt SubtypeToPixFmt(const GUID& sub) {
    if (sub == MEDIASUBTYPE_NV12) return VideoPixFmt::Nv12;
    if (sub == MEDIASUBTYPE_RGB24) return VideoPixFmt::Rgb24;
    return VideoPixFmt::Yuy2;
}

static inline size_t CalcVideoRowStride(int width, VideoPixFmt fmt) {
    if (fmt == VideoPixFmt::Rgb24) {
        return (static_cast<size_t>(width) * 3 + 3) & ~static_cast<size_t>(3);
    }
    if (fmt == VideoPixFmt::Nv12) {
        return static_cast<size_t>(width);
    }
    return static_cast<size_t>(width) * 2;
}

static inline size_t CalcVideoFrameBytes(int width, int height, VideoPixFmt fmt) {
    if (fmt == VideoPixFmt::Nv12) {
        return static_cast<size_t>(width) * static_cast<size_t>(height) * 3 / 2;
    }
    return CalcVideoRowStride(width, fmt) * static_cast<size_t>(height);
}

static HRESULT BuildVideoMediaType(const VideoCapSpec& spec, AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));

    auto* vih = static_cast<VIDEOINFOHEADER*>(CoTaskMemAlloc(sizeof(VIDEOINFOHEADER)));
    if (!vih) return E_OUTOFMEMORY;
    std::memset(vih, 0, sizeof(VIDEOINFOHEADER));

    const DWORD bpp = (spec.fmt == VideoPixFmt::Rgb24) ? 24 : ((spec.fmt == VideoPixFmt::Nv12) ? 12 : 16);
    const DWORD sampleSize = static_cast<DWORD>(CalcVideoFrameBytes(spec.width, spec.height, spec.fmt));
    const uint64_t bitRate64 = static_cast<uint64_t>(sampleSize) * static_cast<uint64_t>(spec.fps) * 8ULL;

    vih->rcSource = {0, 0, spec.width, spec.height};
    vih->rcTarget = {0, 0, spec.width, spec.height};
    vih->dwBitRate = static_cast<DWORD>(std::min<uint64_t>(bitRate64, 0xFFFFFFFFULL));
    vih->AvgTimePerFrame = 10000000LL / spec.fps;
    vih->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    vih->bmiHeader.biWidth = spec.width;
    vih->bmiHeader.biHeight = spec.height;
    vih->bmiHeader.biPlanes = 1;
    vih->bmiHeader.biBitCount = static_cast<WORD>(bpp);
    vih->bmiHeader.biCompression =
        (spec.fmt == VideoPixFmt::Rgb24)
            ? BI_RGB
            : ((spec.fmt == VideoPixFmt::Nv12) ? MAKEFOURCC('N', 'V', '1', '2') : MAKEFOURCC('Y', 'U', 'Y', '2'));
    vih->bmiHeader.biSizeImage = sampleSize;

    pmt->majortype = MEDIATYPE_Video;
    pmt->subtype = PixFmtToSubtype(spec.fmt);
    pmt->bFixedSizeSamples = TRUE;
    pmt->bTemporalCompression = FALSE;
    pmt->lSampleSize = sampleSize;
    pmt->formattype = FORMAT_VideoInfo;
    pmt->cbFormat = sizeof(VIDEOINFOHEADER);
    pmt->pbFormat = reinterpret_cast<BYTE*>(vih);
    return S_OK;
}

static inline uint8_t clampU8(int v) {
    return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

// Convert/scale source YUY2 frame into destination YUY2, NV12, or RGB24
static void ConvertAndScaleYuy2(
    const uint8_t* src, int srcW, int srcH,
    uint8_t* dst, int dstW, int dstH, VideoPixFmt dstFmt, bool topDownRgb24 = false
) {
    if (dstFmt == VideoPixFmt::Yuy2 && srcW == dstW && srcH == dstH) {
        std::memcpy(dst, src, static_cast<size_t>(dstW) * dstH * 2);
        return;
    }

    if (dstFmt == VideoPixFmt::Nv12 && srcW == dstW && srcH == dstH) {
        uint8_t* dstY  = dst;
        uint8_t* dstUV = dst + static_cast<size_t>(dstW) * dstH;
        for (int y = 0; y + 1 < dstH; y += 2) {
            const uint8_t* sRow0 = src + static_cast<size_t>(y) * srcW * 2;
            const uint8_t* sRow1 = src + static_cast<size_t>(y + 1) * srcW * 2;
            uint8_t* dY0 = dstY + static_cast<size_t>(y) * dstW;
            uint8_t* dY1 = dstY + static_cast<size_t>(y + 1) * dstW;
            uint8_t* dUV = dstUV + static_cast<size_t>(y / 2) * dstW;
            for (int x = 0; x + 1 < dstW; x += 2) {
                dY0[x]     = sRow0[x * 2 + 0];
                dY0[x + 1] = sRow0[x * 2 + 2];
                dY1[x]     = sRow1[x * 2 + 0];
                dY1[x + 1] = sRow1[x * 2 + 2];
                dUV[x]     = static_cast<uint8_t>((static_cast<int>(sRow0[x * 2 + 1]) + sRow1[x * 2 + 1] + 1) >> 1);
                dUV[x + 1] = static_cast<uint8_t>((static_cast<int>(sRow0[x * 2 + 3]) + sRow1[x * 2 + 3] + 1) >> 1);
            }
        }
        return;
    }

    // Aspect-preserving letterbox/pillarbox fit
    double scale = std::min(static_cast<double>(dstW) / srcW, static_cast<double>(dstH) / srcH);
    const int maxFitW = std::max(2, dstW & ~1);
    const int maxFitH = std::max(2, dstH & ~1);
    int fitW = std::min(maxFitW, std::max(2, static_cast<int>(srcW * scale) & ~1));
    int fitH = std::min(maxFitH, std::max(2, static_cast<int>(srcH * scale) & ~1));
    int offX = std::max(0, ((dstW - fitW) / 2) & ~1);
    int offY = std::max(0, ((dstH - fitH) / 2) & ~1);

    if (dstFmt == VideoPixFmt::Yuy2) {
        const uint32_t blackPair = 0x80108010U;
        auto* dst32 = reinterpret_cast<uint32_t*>(dst);
        const size_t totalPairs = (static_cast<size_t>(dstW) * dstH) / 2;
        for (size_t i = 0; i < totalPairs; ++i) dst32[i] = blackPair;

        for (int y = 0; y < fitH; ++y) {
            int sy = (y * srcH) / fitH;
            const uint8_t* sRow = src + static_cast<size_t>(sy) * srcW * 2;
            uint8_t* dRow = dst + static_cast<size_t>(offY + y) * dstW * 2 + offX * 2;
            for (int x = 0; x < fitW; x += 2) {
                int sx = ((x * srcW) / fitW) & ~1;
                dRow[x * 2 + 0] = sRow[sx * 2 + 0];
                dRow[x * 2 + 1] = sRow[sx * 2 + 1];
                dRow[x * 2 + 2] = sRow[sx * 2 + 2];
                dRow[x * 2 + 3] = sRow[sx * 2 + 3];
            }
        }
    } else if (dstFmt == VideoPixFmt::Nv12) {
        const size_t yPlaneBytes  = static_cast<size_t>(dstW) * dstH;
        const size_t uvPlaneBytes = yPlaneBytes / 2;
        uint8_t* dstY  = dst;
        uint8_t* dstUV = dst + yPlaneBytes;
        std::memset(dstY, 16, yPlaneBytes);
        std::memset(dstUV, 128, uvPlaneBytes);

        for (int y = 0; y < fitH; y += 2) {
            int sy0 = (y * srcH) / fitH;
            int sy1 = std::min(srcH - 1, ((y + 1) * srcH) / fitH);
            const uint8_t* sRow0 = src + static_cast<size_t>(sy0) * srcW * 2;
            const uint8_t* sRow1 = src + static_cast<size_t>(sy1) * srcW * 2;
            uint8_t* dY0 = dstY + static_cast<size_t>(offY + y) * dstW + offX;
            uint8_t* dY1 = dstY + static_cast<size_t>(offY + y + 1) * dstW + offX;
            uint8_t* dUV = dstUV + static_cast<size_t>((offY + y) / 2) * dstW + offX;
            for (int x = 0; x < fitW; x += 2) {
                int sx = ((x * srcW) / fitW) & ~1;
                dY0[x]     = sRow0[sx * 2 + 0];
                dY0[x + 1] = sRow0[sx * 2 + 2];
                dY1[x]     = sRow1[sx * 2 + 0];
                dY1[x + 1] = sRow1[sx * 2 + 2];
                dUV[x]     = static_cast<uint8_t>((static_cast<int>(sRow0[sx * 2 + 1]) + sRow1[sx * 2 + 1] + 1) >> 1);
                dUV[x + 1] = static_cast<uint8_t>((static_cast<int>(sRow0[sx * 2 + 3]) + sRow1[sx * 2 + 3] + 1) >> 1);
            }
        }
    } else {
        const size_t dstStride = CalcVideoRowStride(dstW, VideoPixFmt::Rgb24);
        std::memset(dst, 0, dstStride * static_cast<size_t>(dstH));
        for (int y = 0; y < fitH; ++y) {
            int sy = (y * srcH) / fitH;
            const uint8_t* sRow = src + static_cast<size_t>(sy) * srcW * 2;
            int dstRowIdx = topDownRgb24 ? (offY + y) : (dstH - 1 - (offY + y));
            uint8_t* dRow = dst + static_cast<size_t>(dstRowIdx) * dstStride + offX * 3;
            for (int x = 0; x < fitW; x += 2) {
                int sx = ((x * srcW) / fitW) & ~1;
                int y0 = sRow[sx * 2 + 0];
                int u  = sRow[sx * 2 + 1] - 128;
                int y1 = sRow[sx * 2 + 2];
                int v  = sRow[sx * 2 + 3] - 128;

                int c0 = std::max(0, y0 - 16) * 298;
                int c1 = std::max(0, y1 - 16) * 298;
                int rAdd = 409 * v;
                int gAdd = -100 * u - 208 * v;
                int bAdd = 516 * u;

                dRow[x * 3 + 0] = clampU8((c0 + bAdd + 128) >> 8);
                dRow[x * 3 + 1] = clampU8((c0 + gAdd + 128) >> 8);
                dRow[x * 3 + 2] = clampU8((c0 + rAdd + 128) >> 8);
                if (x + 1 < fitW) {
                    dRow[(x + 1) * 3 + 0] = clampU8((c1 + bAdd + 128) >> 8);
                    dRow[(x + 1) * 3 + 1] = clampU8((c1 + gAdd + 128) >> 8);
                    dRow[(x + 1) * 3 + 2] = clampU8((c1 + rAdd + 128) >> 8);
                }
            }
        }
    }
}

static void FillStandbyFrame(uint8_t* dst, int w, int h, VideoPixFmt fmt, uint32_t frameNum, bool topDownRgb24 = false) {
    // Sleek dark studio slate with subtle animated scan bar so apps clearly see PhoneCam is ready
    const int barY = static_cast<int>(((frameNum * 4) % static_cast<uint32_t>(std::max(2, h))) & ~1);
    if (fmt == VideoPixFmt::Yuy2) {
        for (int y = 0; y < h; ++y) {
            bool isBar = (y >= barY && y < barY + 4);
            uint32_t pair = isBar ? 0x48A8ACA8U : 0x7A188818U;
            auto* row32 = reinterpret_cast<uint32_t*>(dst + static_cast<size_t>(y) * w * 2);
            for (int x = 0; x < w / 2; ++x) row32[x] = pair;
        }
    } else if (fmt == VideoPixFmt::Nv12) {
        uint8_t* dstY  = dst;
        uint8_t* dstUV = dst + static_cast<size_t>(w) * h;
        for (int y = 0; y < h; ++y) {
            bool isBar = (y >= barY && y < barY + 4);
            std::memset(dstY + static_cast<size_t>(y) * w, isBar ? 168 : 24, static_cast<size_t>(w));
        }
        for (int cy = 0; cy < h / 2; ++cy) {
            int y = cy * 2;
            bool isBar = (y >= barY && y < barY + 4);
            uint8_t u = isBar ? 172 : 136;
            uint8_t v = isBar ? 72 : 122;
            uint8_t* uvRow = dstUV + static_cast<size_t>(cy) * w;
            for (int x = 0; x < w; x += 2) {
                uvRow[x]     = u;
                uvRow[x + 1] = v;
            }
        }
    } else {
        const size_t dstStride = CalcVideoRowStride(w, VideoPixFmt::Rgb24);
        for (int y = 0; y < h; ++y) {
            int logicalY = topDownRgb24 ? y : (h - 1 - y);
            bool isBar = (logicalY >= barY && logicalY < barY + 4);
            uint8_t b = isBar ? 248 : 42;
            uint8_t g = isBar ? 189 : 23;
            uint8_t r = isBar ? 56 : 15;
            uint8_t* row = dst + static_cast<size_t>(y) * dstStride;
            for (int x = 0; x < w; ++x) {
                row[x * 3 + 0] = b;
                row[x * 3 + 1] = g;
                row[x * 3 + 2] = r;
            }
            for (size_t pad = static_cast<size_t>(w) * 3; pad < dstStride; ++pad) {
                row[pad] = 0;
            }
        }
    }
}

// ============================================================================
// Generic COM Enumerators (IEnumMediaTypes & IEnumPins)
// ============================================================================
class SimpleEnumMediaTypes : public IEnumMediaTypes {
public:
    explicit SimpleEnumMediaTypes(std::vector<AM_MEDIA_TYPE> types, size_t idx = 0)
        : m_types(std::move(types)), m_idx(idx) {
        g_dllRefCount++;
    }
    virtual ~SimpleEnumMediaTypes() {
        for (auto& mt : m_types) FreeMediaTypeData(mt);
        g_dllRefCount--;
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumMediaTypes) {
            *ppv = static_cast<IEnumMediaTypes*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++m_ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = --m_ref;
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE Next(ULONG cMediaTypes, AM_MEDIA_TYPE** ppMediaTypes, ULONG* pcFetched) override {
        if (!ppMediaTypes) return E_POINTER;
        if (!pcFetched && cMediaTypes != 1) return E_INVALIDARG;
        ULONG fetched = 0;
        while (fetched < cMediaTypes && m_idx < m_types.size()) {
            ppMediaTypes[fetched] = CreateMediaTypeCopy(&m_types[m_idx]);
            if (!ppMediaTypes[fetched]) {
                for (ULONG i = 0; i < fetched; ++i) {
                    if (ppMediaTypes[i]) {
                        FreeMediaTypeData(*ppMediaTypes[i]);
                        CoTaskMemFree(ppMediaTypes[i]);
                        ppMediaTypes[i] = nullptr;
                    }
                }
                if (pcFetched) *pcFetched = 0;
                return E_OUTOFMEMORY;
            }
            fetched++;
            m_idx++;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cMediaTypes) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG cMediaTypes) override {
        m_idx = std::min<size_t>(m_types.size(), m_idx + static_cast<size_t>(cMediaTypes));
        return (m_idx < m_types.size()) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Reset() override {
        m_idx = 0;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Clone(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        std::vector<AM_MEDIA_TYPE> copy;
        copy.reserve(m_types.size());
        for (const auto& mt : m_types) {
            AM_MEDIA_TYPE c{};
            CopyMediaTypeData(&c, &mt);
            copy.push_back(c);
        }
        *ppEnum = new SimpleEnumMediaTypes(std::move(copy), m_idx);
        return S_OK;
    }

private:
    std::atomic<ULONG> m_ref{1};
    std::vector<AM_MEDIA_TYPE> m_types;
    size_t m_idx;
};

class SinglePinEnum : public IEnumPins {
public:
    explicit SinglePinEnum(IPin* pin, bool done = false) : m_pin(pin), m_done(done) {
        if (m_pin) m_pin->AddRef();
        g_dllRefCount++;
    }
    virtual ~SinglePinEnum() {
        if (m_pin) m_pin->Release();
        g_dllRefCount--;
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumPins) {
            *ppv = static_cast<IEnumPins*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++m_ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = --m_ref;
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE Next(ULONG cPins, IPin** ppPins, ULONG* pcFetched) override {
        if (!ppPins) return E_POINTER;
        if (!pcFetched && cPins != 1) return E_INVALIDARG;
        ULONG fetched = 0;
        if (!m_done && cPins > 0 && m_pin) {
            m_pin->AddRef();
            ppPins[0] = m_pin;
            m_done = true;
            fetched = 1;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cPins) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG cPins) override {
        if (cPins > 0) m_done = true;
        return m_done ? S_FALSE : S_OK;
    }
    HRESULT STDMETHODCALLTYPE Reset() override {
        m_done = false;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Clone(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new SinglePinEnum(m_pin, m_done);
        return S_OK;
    }

private:
    std::atomic<ULONG> m_ref{1};
    IPin* m_pin;
    bool m_done;
};

// ============================================================================
// Video Source Filter & Output Pin ("PhoneCam Camera")
// ============================================================================
class PhoneCamVideoFilter;

class PhoneCamVideoPin : public IPin, public IAMStreamConfig, public IKsPropertySet, public IQualityControl {
public:
    explicit PhoneCamVideoPin(PhoneCamVideoFilter* filter) : m_filter(filter) {
        BuildVideoMediaType(kVideoCaps[0], &m_mt);
    }
    ~PhoneCamVideoPin() {
        StopStreaming();
        DisconnectInternal();
        FreeMediaTypeData(m_mt);
    }

    // Delegate ref-counting to owning filter to avoid circular leaks
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override;
    ULONG STDMETHODCALLTYPE AddRef() override;
    ULONG STDMETHODCALLTYPE Release() override;

    // IPin
    HRESULT STDMETHODCALLTYPE Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override {
        if (!pReceivePin) return E_POINTER;
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (m_connected) return VFW_E_ALREADY_CONNECTED;

        if (pmt) {
            // Exact fully-specified media type
            if (QueryAccept(pmt) == S_OK) {
                AM_MEDIA_TYPE chosen{};
                if (FAILED(CopyMediaTypeData(&chosen, pmt))) return E_OUTOFMEMORY;
                HRESULT hr = pReceivePin->ReceiveConnection(this, &chosen);
                if (FAILED(hr)) {
                    FreeMediaTypeData(chosen);
                    return hr;
                }
                return CompleteConnection(pReceivePin, chosen);
            }
            // Partial media type (wildcard majortype/subtype/formattype from FilterGraph / OBS / Zoom)
            bool majorOk = (pmt->majortype == GUID_NULL || pmt->majortype == MEDIATYPE_Video);
            bool partialFormat = (pmt->formattype == GUID_NULL || pmt->pbFormat == nullptr);
            if (!majorOk || !partialFormat) {
                return VFW_E_TYPE_NOT_ACCEPTED;
            }
            for (int i = 0; i < kVideoCapCount; ++i) {
                const GUID capSub = PixFmtToSubtype(kVideoCaps[i].fmt);
                if (pmt->subtype != GUID_NULL && pmt->subtype != capSub) continue;
                AM_MEDIA_TYPE cand{};
                if (SUCCEEDED(BuildVideoMediaType(kVideoCaps[i], &cand))) {
                    if (SUCCEEDED(pReceivePin->ReceiveConnection(this, &cand))) {
                        return CompleteConnection(pReceivePin, cand);
                    }
                    FreeMediaTypeData(cand);
                }
            }
            return VFW_E_NO_ACCEPTABLE_TYPES;
        }

        // No pmt specified: try current preferred format (from IAMStreamConfig::SetFormat) first, then full table
        AM_MEDIA_TYPE chosen{};
        if (SUCCEEDED(CopyMediaTypeData(&chosen, &m_mt))) {
            if (SUCCEEDED(pReceivePin->ReceiveConnection(this, &chosen))) {
                return CompleteConnection(pReceivePin, chosen);
            }
            FreeMediaTypeData(chosen);
        }
        for (int i = 0; i < kVideoCapCount; ++i) {
            AM_MEDIA_TYPE cand{};
            if (SUCCEEDED(BuildVideoMediaType(kVideoCaps[i], &cand))) {
                if (SUCCEEDED(pReceivePin->ReceiveConnection(this, &cand))) {
                    return CompleteConnection(pReceivePin, cand);
                }
                FreeMediaTypeData(cand);
            }
        }
        return VFW_E_NO_ACCEPTABLE_TYPES;
    }

    HRESULT STDMETHODCALLTYPE ReceiveConnection(IPin*, const AM_MEDIA_TYPE*) override { return E_UNEXPECTED; }

    HRESULT STDMETHODCALLTYPE Disconnect() override {
        if (m_streaming || GetParentState() != State_Stopped) return VFW_E_NOT_STOPPED;
        return DisconnectInternal();
    }

    HRESULT STDMETHODCALLTYPE ConnectedTo(IPin** pPin) override {
        if (!pPin) return E_POINTER;
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (!m_connected) { *pPin = nullptr; return VFW_E_NOT_CONNECTED; }
        m_connected->AddRef();
        *pPin = m_connected;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE ConnectionMediaType(AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (!m_connected) return VFW_E_NOT_CONNECTED;
        return CopyMediaTypeData(pmt, &m_mt);
    }

    HRESULT STDMETHODCALLTYPE QueryPinInfo(PIN_INFO* pInfo) override;
    HRESULT STDMETHODCALLTYPE QueryDirection(PIN_DIRECTION* pPinDir) override {
        if (!pPinDir) return E_POINTER;
        *pPinDir = PINDIR_OUTPUT;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QueryId(LPWSTR* Id) override {
        if (!Id) return E_POINTER;
        const wchar_t* name = L"Capture";
        *Id = static_cast<LPWSTR>(CoTaskMemAlloc((std::wcslen(name) + 1) * sizeof(wchar_t)));
        if (!*Id) return E_OUTOFMEMORY;
        std::wcscpy(*Id, name);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE QueryAccept(const AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        if (pmt->majortype != MEDIATYPE_Video) return S_FALSE;
        if (pmt->subtype != MEDIASUBTYPE_YUY2 &&
            pmt->subtype != MEDIASUBTYPE_NV12 &&
            pmt->subtype != MEDIASUBTYPE_RGB24) return S_FALSE;
        if (pmt->formattype != FORMAT_VideoInfo || !pmt->pbFormat || pmt->cbFormat < sizeof(VIDEOINFOHEADER)) return S_FALSE;
        auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(pmt->pbFormat);
        const int64_t w = vih->bmiHeader.biWidth;
        const int64_t hRaw = vih->bmiHeader.biHeight;
        const int64_t h = (hRaw < 0) ? -hRaw : hRaw;
        if (w < 64 || w > 3840 || (w & 1) != 0) return S_FALSE;
        if (h < 64 || h > 2160 || (h & 1) != 0) return S_FALSE;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE EnumMediaTypes(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        std::vector<AM_MEDIA_TYPE> list;
        list.reserve(kVideoCapCount);
        for (int i = 0; i < kVideoCapCount; ++i) {
            AM_MEDIA_TYPE mt{};
            if (SUCCEEDED(BuildVideoMediaType(kVideoCaps[i], &mt))) {
                list.push_back(mt);
            }
        }
        *ppEnum = new SimpleEnumMediaTypes(std::move(list));
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE QueryInternalConnections(IPin**, ULONG*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE EndOfStream() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE BeginFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE EndFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE NewSegment(REFERENCE_TIME, REFERENCE_TIME, double) override { return S_OK; }

    // IAMStreamConfig
    HRESULT STDMETHODCALLTYPE SetFormat(AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        if (QueryAccept(pmt) != S_OK) return VFW_E_TYPE_NOT_ACCEPTED;
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (m_streaming || GetParentState() != State_Stopped) return VFW_E_WRONG_STATE;
        if (m_connected) {
            auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(pmt->pbFormat);
            const size_t needed = CalcVideoFrameBytes(
                vih->bmiHeader.biWidth,
                std::abs(vih->bmiHeader.biHeight),
                SubtypeToPixFmt(pmt->subtype)
            );
            if (needed > static_cast<size_t>(m_mt.lSampleSize) || m_connected->QueryAccept(pmt) != S_OK) {
                return VFW_E_ALREADY_CONNECTED;
            }
        }
        FreeMediaTypeData(m_mt);
        HRESULT hr = CopyMediaTypeData(&m_mt, pmt);
        if (SUCCEEDED(hr) && m_mt.pbFormat && m_mt.cbFormat >= sizeof(VIDEOINFOHEADER)) {
            auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(m_mt.pbFormat);
            m_mt.lSampleSize = static_cast<ULONG>(CalcVideoFrameBytes(
                vih->bmiHeader.biWidth,
                std::abs(vih->bmiHeader.biHeight),
                SubtypeToPixFmt(m_mt.subtype)
            ));
        }
        return hr;
    }

    HRESULT STDMETHODCALLTYPE GetFormat(AM_MEDIA_TYPE** ppmt) override {
        if (!ppmt) return E_POINTER;
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        *ppmt = CreateMediaTypeCopy(&m_mt);
        return *ppmt ? S_OK : E_OUTOFMEMORY;
    }

    HRESULT STDMETHODCALLTYPE GetNumberOfCapabilities(int* piCount, int* piSize) override {
        if (!piCount || !piSize) return E_POINTER;
        *piCount = kVideoCapCount;
        *piSize = sizeof(VIDEO_STREAM_CONFIG_CAPS);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) override {
        if (iIndex < 0 || iIndex >= kVideoCapCount) return S_FALSE;
        if (!ppmt || !pSCC) return E_POINTER;

        auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
        if (!mt) return E_OUTOFMEMORY;
        const auto& spec = kVideoCaps[iIndex];
        HRESULT hr = BuildVideoMediaType(spec, mt);
        if (FAILED(hr)) {
            CoTaskMemFree(mt);
            return hr;
        }
        *ppmt = mt;

        auto* caps = reinterpret_cast<VIDEO_STREAM_CONFIG_CAPS*>(pSCC);
        std::memset(caps, 0, sizeof(VIDEO_STREAM_CONFIG_CAPS));
        caps->guid = FORMAT_VideoInfo;
        caps->VideoStandard = 0;
        caps->InputSize = {spec.width, spec.height};
        caps->MinCroppingSize = {spec.width, spec.height};
        caps->MaxCroppingSize = {spec.width, spec.height};
        caps->CropGranularityX = 2;
        caps->CropGranularityY = 2;
        caps->MinOutputSize = {spec.width, spec.height};
        caps->MaxOutputSize = {spec.width, spec.height};
        caps->OutputGranularityX = 2;
        caps->OutputGranularityY = 2;
        caps->MinFrameInterval = 10000000LL / 60;
        caps->MaxFrameInterval = 10000000LL / 15;
        caps->MinBitsPerSecond = 640 * 480 * 16 * 15;
        caps->MaxBitsPerSecond = 2000000000L;
        return S_OK;
    }

    // IKsPropertySet (required so Chrome/Zoom/Discord recognize PIN_CATEGORY_CAPTURE!)
    HRESULT STDMETHODCALLTYPE Set(REFGUID, DWORD, LPVOID, DWORD, LPVOID, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID, DWORD, LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) override {
        if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
        if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
        if (!pPropData && !pcbReturned) return E_POINTER;
        if (pcbReturned) *pcbReturned = sizeof(GUID);
        if (!pPropData) return S_OK;
        if (cbPropData < sizeof(GUID)) return E_UNEXPECTED;
        *reinterpret_cast<GUID*>(pPropData) = PIN_CATEGORY_CAPTURE;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) override {
        if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
        if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
        if (pTypeSupport) *pTypeSupport = KSPROPERTY_SUPPORT_GET;
        return S_OK;
    }

    // IQualityControl
    HRESULT STDMETHODCALLTYPE Notify(IBaseFilter*, Quality) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE SetSink(IQualityControl*) override { return S_OK; }

    // Streaming lifecycle
    void StartStreaming() {
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (m_streaming || !m_connected || !m_memInput || !m_allocator) return;
        m_allocator->Commit();
        m_streaming = true;
        m_thread = std::thread(&PhoneCamVideoPin::StreamLoop, this);
    }

    void StopStreaming() {
        std::thread toJoin;
        {
            std::lock_guard<std::recursive_mutex> lk(m_lock);
            if (!m_streaming && !m_thread.joinable()) return;
            m_streaming = false;
            if (m_allocator) m_allocator->Decommit();
            if (m_thread.joinable()) {
                toJoin = std::move(m_thread);
            }
        }
        if (toJoin.joinable()) toJoin.join();
    }

private:
    FILTER_STATE GetParentState() const;
    bool TryGetParentStreamTime(REFERENCE_TIME& outStreamTime) const;

    HRESULT DisconnectInternal() {
        std::lock_guard<std::recursive_mutex> lk(m_lock);
        if (!m_connected && !m_memInput && !m_allocator) return S_FALSE;
        if (m_allocator) { m_allocator->Release(); m_allocator = nullptr; }
        if (m_memInput)  { m_memInput->Release();  m_memInput = nullptr; }
        if (m_connected) { m_connected->Release(); m_connected = nullptr; }
        return S_OK;
    }

    HRESULT CompleteConnection(IPin* pReceivePin, AM_MEDIA_TYPE& chosen) {
        IMemInputPin* memPin = nullptr;
        HRESULT hr = pReceivePin->QueryInterface(IID_IMemInputPin, reinterpret_cast<void**>(&memPin));
        if (FAILED(hr) || !memPin) {
            FreeMediaTypeData(chosen);
            return VFW_E_NO_TRANSPORT;
        }

        // Compute exact frame byte size from VIDEOINFOHEADER (some apps leave lSampleSize == 0)
        long exactBytes = static_cast<long>(chosen.lSampleSize);
        if (chosen.pbFormat && chosen.cbFormat >= sizeof(VIDEOINFOHEADER)) {
            auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(chosen.pbFormat);
            const int w = std::max<int>(64, vih->bmiHeader.biWidth);
            const int h = std::max<int>(64, std::abs(vih->bmiHeader.biHeight));
            exactBytes = static_cast<long>(CalcVideoFrameBytes(w, h, SubtypeToPixFmt(chosen.subtype)));
            chosen.lSampleSize = static_cast<ULONG>(exactBytes);
        }
        if (exactBytes <= 0) exactBytes = 1920 * 1080 * 2;

        ALLOCATOR_PROPERTIES req{}, actual{};
        memPin->GetAllocatorRequirements(&req);
        req.cBuffers = std::max<long>(req.cBuffers, 3);
        req.cbBuffer = std::max<long>(req.cbBuffer, exactBytes);
        req.cbAlign  = std::max<long>(req.cbAlign, 1);

        IMemAllocator* alloc = nullptr;
        hr = memPin->GetAllocator(&alloc);
        bool allocReady = false;
        if (SUCCEEDED(hr) && alloc) {
            if (SUCCEEDED(alloc->SetProperties(&req, &actual)) && actual.cbBuffer >= exactBytes) {
                allocReady = true;
            } else {
                alloc->Release();
                alloc = nullptr;
            }
        }
        if (!allocReady) {
            hr = CoCreateInstance(CLSID_MemoryAllocator, nullptr, CLSCTX_INPROC_SERVER, IID_IMemAllocator, reinterpret_cast<void**>(&alloc));
            if (FAILED(hr) || !alloc) {
                memPin->Release();
                FreeMediaTypeData(chosen);
                return hr;
            }
            hr = alloc->SetProperties(&req, &actual);
            if (FAILED(hr) || actual.cbBuffer < exactBytes) {
                alloc->Release();
                memPin->Release();
                FreeMediaTypeData(chosen);
                return FAILED(hr) ? hr : E_FAIL;
            }
        }

        hr = memPin->NotifyAllocator(alloc, FALSE);
        if (FAILED(hr)) {
            alloc->Release();
            memPin->Release();
            FreeMediaTypeData(chosen);
            return hr;
        }

        FreeMediaTypeData(m_mt);
        m_mt = chosen;
        m_connected = pReceivePin;
        m_connected->AddRef();
        m_memInput = memPin;
        m_allocator = alloc;
        return S_OK;
    }

    void StreamLoop() {
        timeBeginPeriod(1);

        int dstW = 1920, dstH = 1080;
        VideoPixFmt dstFmt = VideoPixFmt::Yuy2;
        bool topDownRgb24 = false;
        REFERENCE_TIME avgTime = 10000000LL / 30;
        {
            std::lock_guard<std::recursive_mutex> lk(m_lock);
            if (m_mt.pbFormat && m_mt.cbFormat >= sizeof(VIDEOINFOHEADER)) {
                auto* vih = reinterpret_cast<VIDEOINFOHEADER*>(m_mt.pbFormat);
                dstW = vih->bmiHeader.biWidth;
                dstH = std::abs(vih->bmiHeader.biHeight);
                topDownRgb24 = (vih->bmiHeader.biHeight < 0);
                if (vih->AvgTimePerFrame > 0) avgTime = vih->AvgTimePerFrame;
            }
            dstFmt = SubtypeToPixFmt(m_mt.subtype);
        }

        const size_t dstBytes = CalcVideoFrameBytes(dstW, dstH, dstFmt);

        LARGE_INTEGER qpcFreq{};
        QueryPerformanceFrequency(&qpcFreq);
        const double ticksPerFrame = (qpcFreq.QuadPart > 0)
            ? (static_cast<double>(qpcFreq.QuadPart) * static_cast<double>(avgTime) / 10000000.0)
            : 1.0;

        PhoneCamMappedShm shm;
        uint32_t frameNum = 0;
        REFERENCE_TIME lastRtEnd = 0;
        bool hasStartedRun = false;
        LARGE_INTEGER runStartQpc{};
        int64_t pacedFrames = 0;

        while (m_streaming) {
            // DirectShow live source contract: do NOT push samples while State_Paused!
            if (GetParentState() != State_Running) {
                hasStartedRun = false;
                Sleep(5);
                continue;
            }

            if (!hasStartedRun) {
                QueryPerformanceCounter(&runStartQpc);
                pacedFrames = 0;
                hasStartedRun = true;
            }

            // Lazily attach to cross-session / local PhoneCamVideoShm_v1 whenever desktop bridge is running
            if (!shm.ptr) {
                PhoneCamOpenShmReader(
                    PHONECAM_VIDEO_SHM_FILE_ENV,
                    PHONECAM_VIDEO_SHM_NAME,
                    PHONECAM_VIDEO_SHM_TOTAL_BYTES,
                    PHONECAM_VIDEO_MAGIC,
                    shm
                );
            }

            IMediaSample* sample = nullptr;
            HRESULT hr = m_allocator->GetBuffer(&sample, nullptr, nullptr, 0);
            if (FAILED(hr) || !sample) {
                if (!m_streaming) break;
                Sleep(5);
                continue;
            }

            BYTE* dstPtr = nullptr;
            sample->GetPointer(&dstPtr);
            const long bufCap = sample->GetSize();

            if (dstPtr && static_cast<size_t>(bufCap) >= dstBytes) {
                bool wroteLive = false;
                if (shm.ptr) {
                    const auto* hdr = reinterpret_cast<const PhoneCamVideoShmHeader*>(shm.ptr);
                    MemoryBarrier();
                    const uint32_t st = hdr->state;
                    const uint32_t srcW = hdr->width;
                    const uint32_t srcH = hdr->height;
                    const uint32_t capBytes = hdr->slotCapacityBytes;
                    const uint32_t slot = hdr->activeSlot % PHONECAM_VIDEO_SLOTS;
                    const uint32_t slotOffset = hdr->slotOffsets[slot];
                    const uint64_t lastTick = PhoneCamReadTickMs(&hdr->lastFrameTickMs);
                    const ULONGLONG nowMs = GetTickCount64();
                    const size_t frameBytes = static_cast<size_t>(srcW) * static_cast<size_t>(srcH) * 2ULL;

                    if (hdr->magic == PHONECAM_VIDEO_MAGIC &&
                        st == 1 &&
                        srcW >= 64 && srcW <= PHONECAM_VIDEO_MAX_W && (srcW & 1U) == 0 &&
                        srcH >= 64 && srcH <= PHONECAM_VIDEO_MAX_H && (srcH & 1U) == 0 &&
                        capBytes <= PHONECAM_VIDEO_SLOT_MAX_BYTES &&
                        frameBytes <= capBytes &&
                        slotOffset >= PHONECAM_VIDEO_HEADER_ALIGNED &&
                        static_cast<size_t>(slotOffset) + frameBytes <= PHONECAM_VIDEO_SHM_TOTAL_BYTES &&
                        nowMs >= lastTick && (nowMs - lastTick) < 4000) {
                        const uint8_t* srcPtr = shm.ptr + slotOffset;
                        ConvertAndScaleYuy2(srcPtr, static_cast<int>(srcW), static_cast<int>(srcH),
                                            dstPtr, dstW, dstH, dstFmt, topDownRgb24);
                        wroteLive = true;
                    } else if (st == 0) {
                        shm.close();
                    }
                }

                if (!wroteLive) {
                    FillStandbyFrame(dstPtr, dstW, dstH, dstFmt, frameNum, topDownRgb24);
                }

                // Compute clock-locked monotonic DirectShow stream timestamps so VMR/EVR/OBS/Chrome/Discord never drop frames
                REFERENCE_TIME rtStart = lastRtEnd;
                REFERENCE_TIME streamNow = 0;
                if (TryGetParentStreamTime(streamNow)) {
                    rtStart = std::max<REFERENCE_TIME>(0, streamNow);
                    if (frameNum > 0 && rtStart < lastRtEnd) {
                        rtStart = lastRtEnd;
                    }
                }
                REFERENCE_TIME rtEnd = rtStart + avgTime;
                lastRtEnd = rtEnd;

                sample->SetActualDataLength(static_cast<long>(dstBytes));
                sample->SetTime(&rtStart, &rtEnd);
                sample->SetMediaTime(nullptr, nullptr);
                sample->SetSyncPoint(TRUE);
                sample->SetPreroll(FALSE);
                sample->SetDiscontinuity(frameNum == 0 ? TRUE : FALSE);

                HRESULT rhr = m_memInput->Receive(sample);
                sample->Release();
                if (FAILED(rhr)) {
                    if (!m_streaming) break;
                    Sleep(10);
                }
            } else {
                sample->Release();
            }

            frameNum++;
            pacedFrames++;
            if (qpcFreq.QuadPart > 0) {
                LARGE_INTEGER nowQpc{};
                QueryPerformanceCounter(&nowQpc);
                const int64_t targetTick = runStartQpc.QuadPart + static_cast<int64_t>(pacedFrames * ticksPerFrame);
                const int64_t remTicks = targetTick - nowQpc.QuadPart;
                if (remTicks > 0) {
                    const DWORD waitMs = static_cast<DWORD>((remTicks * 1000LL) / qpcFreq.QuadPart);
                    if (waitMs > 0) Sleep(waitMs);
                } else if ((-remTicks * 1000LL) / qpcFreq.QuadPart > 250) {
                    // Resync pacing anchor after sleep/pause hiccup
                    runStartQpc = nowQpc;
                    pacedFrames = 0;
                }
            } else {
                Sleep(16);
            }
        }

        shm.close();
        timeEndPeriod(1);
    }

    PhoneCamVideoFilter* m_filter;
    std::recursive_mutex m_lock;
    AM_MEDIA_TYPE m_mt{};
    IPin* m_connected = nullptr;
    IMemInputPin* m_memInput = nullptr;
    IMemAllocator* m_allocator = nullptr;
    std::atomic<bool> m_streaming{false};
    std::thread m_thread;
};

class PhoneCamVideoFilter : public IBaseFilter, public IAMFilterMiscFlags {
public:
    PhoneCamVideoFilter() : m_pin(this) { g_dllRefCount++; }
    virtual ~PhoneCamVideoFilter() {
        m_pin.StopStreaming();
        if (m_clock) m_clock->Release();
        g_dllRefCount--;
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IPersist || riid == IID_IMediaFilter || riid == IID_IBaseFilter) {
            *ppv = static_cast<IBaseFilter*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAMFilterMiscFlags) {
            *ppv = static_cast<IAMFilterMiscFlags*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++m_ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = --m_ref;
        if (r == 0) delete this;
        return r;
    }

    // IPersist
    HRESULT STDMETHODCALLTYPE GetClassID(CLSID* pClassID) override {
        if (!pClassID) return E_POINTER;
        *pClassID = CLSID_PhoneCamCamera;
        return S_OK;
    }

    // IMediaFilter
    HRESULT STDMETHODCALLTYPE Stop() override {
        m_state.store(State_Stopped);
        m_pin.StopStreaming();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Pause() override {
        const FILTER_STATE prev = m_state.exchange(State_Paused);
        if (prev == State_Stopped) m_pin.StartStreaming();
        return VFW_S_CANT_CUE;
    }
    HRESULT STDMETHODCALLTYPE Run(REFERENCE_TIME tStart) override {
        m_tStart.store(tStart);
        m_state.store(State_Running);
        m_pin.StartStreaming();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetState(DWORD, FILTER_STATE* State) override {
        if (!State) return E_POINTER;
        const FILTER_STATE st = m_state.load();
        *State = st;
        return (st == State_Paused) ? VFW_S_CANT_CUE : S_OK;
    }
    HRESULT STDMETHODCALLTYPE SetSyncSource(IReferenceClock* pClock) override {
        std::lock_guard<std::mutex> lk(m_clockLock);
        if (m_clock) m_clock->Release();
        m_clock = pClock;
        if (m_clock) m_clock->AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetSyncSource(IReferenceClock** pClock) override {
        if (!pClock) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_clockLock);
        *pClock = m_clock;
        if (m_clock) m_clock->AddRef();
        return S_OK;
    }

    FILTER_STATE GetFilterState() const { return m_state.load(); }

    bool TryGetStreamTime(REFERENCE_TIME& outStreamTime) const {
        IReferenceClock* clk = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_clockLock);
            clk = m_clock;
            if (clk) clk->AddRef();
        }
        if (!clk) return false;
        REFERENCE_TIME now = 0;
        HRESULT hr = clk->GetTime(&now);
        clk->Release();
        if (FAILED(hr)) return false;
        outStreamTime = now - m_tStart.load();
        return true;
    }

    // IBaseFilter
    HRESULT STDMETHODCALLTYPE EnumPins(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new SinglePinEnum(&m_pin);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE FindPin(LPCWSTR Id, IPin** ppPin) override {
        if (!ppPin) return E_POINTER;
        if (Id && std::wcscmp(Id, L"Capture") == 0) {
            m_pin.AddRef();
            *ppPin = &m_pin;
            return S_OK;
        }
        *ppPin = nullptr;
        return VFW_E_NOT_FOUND;
    }
    HRESULT STDMETHODCALLTYPE QueryFilterInfo(FILTER_INFO* pInfo) override {
        if (!pInfo) return E_POINTER;
        std::wcsncpy(pInfo->achName, m_name, MAX_FILTER_NAME - 1);
        pInfo->achName[MAX_FILTER_NAME - 1] = L'\0';
        pInfo->pGraph = m_graph;
        if (m_graph) m_graph->AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE JoinFilterGraph(IFilterGraph* pGraph, LPCWSTR pName) override {
        m_graph = pGraph;
        if (pName) {
            std::wcsncpy(m_name, pName, MAX_FILTER_NAME - 1);
            m_name[MAX_FILTER_NAME - 1] = L'\0';
        } else {
            m_name[0] = L'\0';
        }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QueryVendorInfo(LPWSTR* pVendorInfo) override {
        if (!pVendorInfo) return E_POINTER;
        const wchar_t* v = L"PhoneCam Studio";
        *pVendorInfo = static_cast<LPWSTR>(CoTaskMemAlloc((std::wcslen(v) + 1) * sizeof(wchar_t)));
        if (!*pVendorInfo) return E_OUTOFMEMORY;
        std::wcscpy(*pVendorInfo, v);
        return S_OK;
    }

    // IAMFilterMiscFlags
    ULONG STDMETHODCALLTYPE GetMiscFlags() override {
        return AM_FILTER_MISC_FLAGS_IS_SOURCE;
    }

private:
    std::atomic<ULONG> m_ref{1};
    std::atomic<FILTER_STATE> m_state{State_Stopped};
    std::atomic<REFERENCE_TIME> m_tStart{0};
    mutable std::mutex m_clockLock;
    IReferenceClock* m_clock = nullptr;
    IFilterGraph* m_graph = nullptr;
    wchar_t m_name[MAX_FILTER_NAME]{L"PhoneCam Camera"};
    PhoneCamVideoPin m_pin;
};

FILTER_STATE PhoneCamVideoPin::GetParentState() const { return m_filter->GetFilterState(); }
bool PhoneCamVideoPin::TryGetParentStreamTime(REFERENCE_TIME& outStreamTime) const {
    return m_filter->TryGetStreamTime(outStreamTime);
}

HRESULT STDMETHODCALLTYPE PhoneCamVideoPin::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IPin) {
        *ppv = static_cast<IPin*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IAMStreamConfig) {
        *ppv = static_cast<IAMStreamConfig*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IKsPropertySet) {
        *ppv = static_cast<IKsPropertySet*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IQualityControl) {
        *ppv = static_cast<IQualityControl*>(this);
        AddRef();
        return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
}
ULONG STDMETHODCALLTYPE PhoneCamVideoPin::AddRef() { return m_filter->AddRef(); }
ULONG STDMETHODCALLTYPE PhoneCamVideoPin::Release() { return m_filter->Release(); }
HRESULT STDMETHODCALLTYPE PhoneCamVideoPin::QueryPinInfo(PIN_INFO* pInfo) {
    if (!pInfo) return E_POINTER;
    pInfo->pFilter = static_cast<IBaseFilter*>(m_filter);
    pInfo->pFilter->AddRef();
    pInfo->dir = PINDIR_OUTPUT;
    std::wcscpy(pInfo->achName, L"Capture");
    return S_OK;
}

#include "phonecam_mf_source.h"

// ============================================================================
// COM Class Factory & Registry Self-Registration
// ============================================================================
enum class PhoneCamComKind {
    DShowVideo = 0,
    MfVideo    = 1,
};

class SimpleFactory : public IClassFactory {
public:
    explicit SimpleFactory(PhoneCamComKind kind) : m_kind(kind) { g_dllRefCount++; }
    virtual ~SimpleFactory() { g_dllRefCount--; }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IClassFactory) {
            *ppv = static_cast<IClassFactory*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++m_ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = --m_ref;
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* pUnkOuter, REFIID riid, void** ppv) override {
        if (pUnkOuter) return CLASS_E_NOAGGREGATION;
#ifdef _WIN64
        if (m_kind == PhoneCamComKind::MfVideo) {
            auto* mfSrc = new PhoneCamMfMediaSource();
            HRESULT hr = mfSrc->Initialize();
            if (SUCCEEDED(hr)) {
                hr = mfSrc->QueryInterface(riid, ppv);
            }
            mfSrc->Release();
            return hr;
        }
#endif
        IUnknown* obj = static_cast<IBaseFilter*>(new PhoneCamVideoFilter());
        HRESULT hr = obj->QueryInterface(riid, ppv);
        obj->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE LockServer(BOOL fLock) override {
        if (fLock) g_dllRefCount++;
        else g_dllRefCount--;
        return S_OK;
    }

private:
    std::atomic<ULONG> m_ref{1};
    PhoneCamComKind m_kind;
};

static void WriteCategoryDevicePath(const GUID& catClsid, const GUID& filterClsid, const wchar_t* devicePath) {
    wchar_t catStr[64]{}, fltStr[64]{}, keyPath[256]{};
    StringFromGUID2(catClsid, catStr, 64);
    StringFromGUID2(filterClsid, fltStr, 64);
    wsprintfW(keyPath, L"CLSID\\%s\\Instance\\%s", catStr, fltStr);
    HKEY hKey = nullptr;
    if (RegOpenKeyExW(HKEY_CLASSES_ROOT, keyPath, 0, KEY_WRITE, &hKey) == ERROR_SUCCESS) {
        RegSetValueExW(
            hKey,
            L"DevicePath",
            0,
            REG_SZ,
            reinterpret_cast<const BYTE*>(devicePath),
            static_cast<DWORD>((std::wcslen(devicePath) + 1) * sizeof(wchar_t))
        );
        RegCloseKey(hKey);
    }
}

static HRESULT RegisterComClass(const GUID& clsid, const wchar_t* friendlyName, const wchar_t* dllPath) {
    wchar_t clsidStr[64]{};
    StringFromGUID2(clsid, clsidStr, 64);

    wchar_t keyPath[256]{};
    wsprintfW(keyPath, L"CLSID\\%s", clsidStr);

    HKEY hKey = nullptr;
    if (RegCreateKeyExW(HKEY_CLASSES_ROOT, keyPath, 0, nullptr, 0, KEY_WRITE, nullptr, &hKey, nullptr) != ERROR_SUCCESS) {
        return SELFREG_E_CLASS;
    }
    RegSetValueExW(hKey, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(friendlyName),
                   static_cast<DWORD>((std::wcslen(friendlyName) + 1) * sizeof(wchar_t)));

    HKEY hInproc = nullptr;
    if (RegCreateKeyExW(hKey, L"InprocServer32", 0, nullptr, 0, KEY_WRITE, nullptr, &hInproc, nullptr) == ERROR_SUCCESS) {
        RegSetValueExW(hInproc, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(dllPath),
                       static_cast<DWORD>((std::wcslen(dllPath) + 1) * sizeof(wchar_t)));
        const wchar_t* model = L"Both";
        RegSetValueExW(hInproc, L"ThreadingModel", 0, REG_SZ, reinterpret_cast<const BYTE*>(model),
                       static_cast<DWORD>((std::wcslen(model) + 1) * sizeof(wchar_t)));
        RegCloseKey(hInproc);
    }
    RegCloseKey(hKey);
    return S_OK;
}

static void UnregisterComClass(const GUID& clsid) {
    wchar_t clsidStr[64]{};
    StringFromGUID2(clsid, clsidStr, 64);
    wchar_t keyPath[256]{};
    wsprintfW(keyPath, L"CLSID\\%s", clsidStr);
    RegDeleteTreeW(HKEY_CLASSES_ROOT, keyPath);
}

extern "C" {

BOOL WINAPI DllMain(HINSTANCE hinstDLL, DWORD fdwReason, LPVOID) {
    if (fdwReason == DLL_PROCESS_ATTACH) {
        g_hModule = hinstDLL;
        DisableThreadLibraryCalls(hinstDLL);
    }
    return TRUE;
}

STDAPI DllCanUnloadNow() {
    return (g_dllRefCount == 0) ? S_OK : S_FALSE;
}

STDAPI DllGetClassObject(REFCLSID rclsid, REFIID riid, LPVOID* ppv) {
    if (rclsid == CLSID_PhoneCamCamera) {
        auto* f = new SimpleFactory(PhoneCamComKind::DShowVideo);
        HRESULT hr = f->QueryInterface(riid, ppv);
        f->Release();
        return hr;
    }
#ifdef _WIN64
    if (rclsid == CLSID_PhoneCamMfSource) {
        auto* f = new SimpleFactory(PhoneCamComKind::MfVideo);
        HRESULT hr = f->QueryInterface(riid, ppv);
        f->Release();
        return hr;
    }
#endif
    return CLASS_E_CLASSNOTAVAILABLE;
}

STDAPI DllRegisterServer() {
    wchar_t dllPath[MAX_PATH]{};
    if (!GetModuleFileNameW(g_hModule, dllPath, MAX_PATH)) return E_FAIL;

    // Clean up any legacy DirectShow audio filter registration from earlier versions
    UnregisterComClass(CLSID_LegacyPhoneCamAudio);

    HRESULT hr = RegisterComClass(CLSID_PhoneCamCamera, L"PhoneCam Camera", dllPath);
    if (FAILED(hr)) return hr;
#ifdef _WIN64
    hr = RegisterComClass(CLSID_PhoneCamMfSource, L"PhoneCam Camera MF Source", dllPath);
    if (FAILED(hr)) return hr;
#endif

    const HRESULT coHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IFilterMapper2* fm2 = nullptr;
    hr = CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER, IID_IFilterMapper2, reinterpret_cast<void**>(&fm2));
    if (SUCCEEDED(hr) && fm2) {
        fm2->UnregisterFilter(&CLSID_AudioInputDeviceCategory, nullptr, CLSID_LegacyPhoneCamAudio);

        // Register Video Capture Device: "PhoneCam Camera" (YUY2 + NV12 + RGB24)
        REGPINTYPES vidTypes[3] = {
            {&MEDIATYPE_Video, &MEDIASUBTYPE_YUY2},
            {&MEDIATYPE_Video, &MEDIASUBTYPE_NV12},
            {&MEDIATYPE_Video, &MEDIASUBTYPE_RGB24},
        };
        REGFILTERPINS2 vidPin{};
        vidPin.dwFlags = REG_PINFLAG_B_OUTPUT;
        vidPin.cInstances = 1;
        vidPin.nMediaTypes = 3;
        vidPin.lpMediaType = vidTypes;
        vidPin.clsPinCategory = &PIN_CATEGORY_CAPTURE;

        REGFILTER2 rfVid{};
        rfVid.dwVersion = 2;
        rfVid.dwMerit = MERIT_DO_NOT_USE;
        rfVid.cPins2 = 1;
        rfVid.rgPins2 = &vidPin;

        fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, nullptr, CLSID_PhoneCamCamera);
        hr = fm2->RegisterFilter(CLSID_PhoneCamCamera, L"PhoneCam Camera", nullptr, &CLSID_VideoInputDeviceCategory, nullptr, &rfVid);
        if (SUCCEEDED(hr)) {
            WriteCategoryDevicePath(CLSID_VideoInputDeviceCategory, CLSID_PhoneCamCamera, L"phonecam:video:0");
        }
        fm2->Release();
    }
    if (SUCCEEDED(coHr)) {
        CoUninitialize();
    }
    return hr;
}

STDAPI DllUnregisterServer() {
    const HRESULT coHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IFilterMapper2* fm2 = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER, IID_IFilterMapper2, reinterpret_cast<void**>(&fm2))) && fm2) {
        fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, nullptr, CLSID_PhoneCamCamera);
        fm2->UnregisterFilter(&CLSID_AudioInputDeviceCategory, nullptr, CLSID_LegacyPhoneCamAudio);
        fm2->Release();
    }
    if (SUCCEEDED(coHr)) {
        CoUninitialize();
    }

    UnregisterComClass(CLSID_PhoneCamCamera);
    UnregisterComClass(CLSID_LegacyPhoneCamAudio);
#ifdef _WIN64
    UnregisterComClass(CLSID_PhoneCamMfSource);
#endif
    return S_OK;
}

} // extern "C"
