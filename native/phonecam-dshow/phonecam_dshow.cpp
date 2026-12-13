#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <olectl.h>
#include <dshow.h>
#include <dvdmedia.h>
#include <mmreg.h>
#include <mmsystem.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

#include "phonecam_shm.h"

// ============================================================================
// Standalone PhoneCam DirectShow Virtual Camera & DirectShow Audio Filter
// Zero external dependencies (no OBS, no UnityCapture, no Windows SDK BaseClasses)
// ============================================================================

// {7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9001} -> PhoneCam Camera
static const GUID CLSID_PhoneCamCamera = {
    0x7b4e2d91, 0x4a18, 0x4f3c, {0x9e, 0x62, 0x8c, 0x1d, 0x5f, 0x3a, 0x90, 0x01}
};

// {7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9002} -> PhoneCam Microphone (DirectShow)
static const GUID CLSID_PhoneCamAudio = {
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
// Video Format Table (YUY2 + RGB24 across 4K/1440p/1080p/720p/480p @ 60 & 30fps)
// ============================================================================
struct VideoCapSpec {
    int width;
    int height;
    int fps;
    bool isRgb24;
};

static const VideoCapSpec kVideoCaps[] = {
    {1920, 1080, 60, false},
    {1920, 1080, 30, false},
    {3840, 2160, 60, false},
    {3840, 2160, 30, false},
    {2560, 1440, 60, false},
    {1280,  720, 60, false},
    {1280,  720, 30, false},
    { 640,  480, 30, false},
    {1920, 1080, 30, true},
    {1280,  720, 30, true},
    { 640,  480, 30, true},
};
static constexpr int kVideoCapCount = static_cast<int>(sizeof(kVideoCaps) / sizeof(kVideoCaps[0]));

static HRESULT BuildVideoMediaType(const VideoCapSpec& spec, AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));

    auto* vih = static_cast<VIDEOINFOHEADER*>(CoTaskMemAlloc(sizeof(VIDEOINFOHEADER)));
    if (!vih) return E_OUTOFMEMORY;
    std::memset(vih, 0, sizeof(VIDEOINFOHEADER));

    const DWORD bpp = spec.isRgb24 ? 24 : 16;
    const DWORD sampleSize = static_cast<DWORD>(spec.width) * static_cast<DWORD>(spec.height) * (bpp / 8);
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
    vih->bmiHeader.biCompression = spec.isRgb24 ? BI_RGB : MAKEFOURCC('Y', 'U', 'Y', '2');
    vih->bmiHeader.biSizeImage = sampleSize;

    pmt->majortype = MEDIATYPE_Video;
    pmt->subtype = spec.isRgb24 ? MEDIASUBTYPE_RGB24 : MEDIASUBTYPE_YUY2;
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

// Convert/scale source YUY2 frame into destination YUY2 or RGB24 (bottom-up or top-down)
static void ConvertAndScaleYuy2(
    const uint8_t* src, int srcW, int srcH,
    uint8_t* dst, int dstW, int dstH, bool dstRgb24, bool topDownRgb24 = false
) {
    if (!dstRgb24 && srcW == dstW && srcH == dstH) {
        std::memcpy(dst, src, static_cast<size_t>(dstW) * dstH * 2);
        return;
    }

    // Aspect-preserving letterbox/pillarbox fit
    double scale = std::min(static_cast<double>(dstW) / srcW, static_cast<double>(dstH) / srcH);
    int fitW = std::max(2, static_cast<int>(srcW * scale) & ~1);
    int fitH = std::max(2, static_cast<int>(srcH * scale) & ~1);
    int offX = ((dstW - fitW) / 2) & ~1;
    int offY = (dstH - fitH) / 2;

    if (!dstRgb24) {
        // Fill YUY2 black (Y=16, U=128, V=128)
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
    } else {
        std::memset(dst, 0, static_cast<size_t>(dstW) * dstH * 3);
        for (int y = 0; y < fitH; ++y) {
            int sy = (y * srcH) / fitH;
            const uint8_t* sRow = src + static_cast<size_t>(sy) * srcW * 2;
            int dstRowIdx = topDownRgb24 ? (offY + y) : (dstH - 1 - (offY + y));
            uint8_t* dRow = dst + static_cast<size_t>(dstRowIdx) * dstW * 3 + offX * 3;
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

static void FillStandbyFrame(uint8_t* dst, int w, int h, bool rgb24, uint32_t frameNum, bool topDownRgb24 = false) {
    // Sleek dark studio slate with subtle animated scan bar so apps clearly see PhoneCam is ready
    const int barY = static_cast<int>((frameNum * 4) % static_cast<uint32_t>(std::max(1, h)));
    if (!rgb24) {
        for (int y = 0; y < h; ++y) {
            bool isBar = (y >= barY && y < barY + 4);
            uint32_t pair = isBar ? 0x48A8ACA8U : 0x7A188818U;
            auto* row32 = reinterpret_cast<uint32_t*>(dst + static_cast<size_t>(y) * w * 2);
            for (int x = 0; x < w / 2; ++x) row32[x] = pair;
        }
    } else {
        for (int y = 0; y < h; ++y) {
            int logicalY = topDownRgb24 ? y : (h - 1 - y);
            bool isBar = (logicalY >= barY && logicalY < barY + 4);
            uint8_t b = isBar ? 248 : 42;
            uint8_t g = isBar ? 189 : 23;
            uint8_t r = isBar ? 56 : 15;
            uint8_t* row = dst + static_cast<size_t>(y) * w * 3;
            for (int x = 0; x < w; ++x) {
                row[x * 3 + 0] = b;
                row[x * 3 + 1] = g;
                row[x * 3 + 2] = r;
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
        ULONG fetched = 0;
        while (fetched < cMediaTypes && m_idx < m_types.size()) {
            ppMediaTypes[fetched] = CreateMediaTypeCopy(&m_types[m_idx]);
            if (!ppMediaTypes[fetched]) return E_OUTOFMEMORY;
            fetched++;
            m_idx++;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cMediaTypes) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG cMediaTypes) override {
        m_idx = std::min(m_types.size(), m_idx + cMediaTypes);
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
        Disconnect();
        FreeMediaTypeData(m_mt);
    }

    // Delegate ref-counting to owning filter to avoid circular leaks
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override;
    ULONG STDMETHODCALLTYPE AddRef() override;
    ULONG STDMETHODCALLTYPE Release() override;

    // IPin
    HRESULT STDMETHODCALLTYPE Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override {
        if (!pReceivePin) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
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
                const GUID capSub = kVideoCaps[i].isRgb24 ? MEDIASUBTYPE_RGB24 : MEDIASUBTYPE_YUY2;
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
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_allocator) { m_allocator->Release(); m_allocator = nullptr; }
        if (m_memInput)  { m_memInput->Release();  m_memInput = nullptr; }
        if (m_connected) { m_connected->Release(); m_connected = nullptr; }
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE ConnectedTo(IPin** pPin) override {
        if (!pPin) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (!m_connected) { *pPin = nullptr; return VFW_E_NOT_CONNECTED; }
        m_connected->AddRef();
        *pPin = m_connected;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE ConnectionMediaType(AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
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
        if (pmt->subtype != MEDIASUBTYPE_YUY2 && pmt->subtype != MEDIASUBTYPE_RGB24) return S_FALSE;
        if (pmt->formattype != FORMAT_VideoInfo || !pmt->pbFormat || pmt->cbFormat < sizeof(VIDEOINFOHEADER)) return S_FALSE;
        auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(pmt->pbFormat);
        if (vih->bmiHeader.biWidth < 64 || vih->bmiHeader.biWidth > 3840) return S_FALSE;
        if (std::abs(vih->bmiHeader.biHeight) < 64 || std::abs(vih->bmiHeader.biHeight) > 2160) return S_FALSE;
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
        std::lock_guard<std::mutex> lk(m_lock);
        FreeMediaTypeData(m_mt);
        return CopyMediaTypeData(&m_mt, pmt);
    }

    HRESULT STDMETHODCALLTYPE GetFormat(AM_MEDIA_TYPE** ppmt) override {
        if (!ppmt) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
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
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_streaming || !m_connected || !m_memInput || !m_allocator) return;
        m_allocator->Commit();
        m_streaming = true;
        m_thread = std::thread(&PhoneCamVideoPin::StreamLoop, this);
    }

    void StopStreaming() {
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (!m_streaming) return;
            m_streaming = false;
            if (m_allocator) m_allocator->Decommit();
        }
        if (m_thread.joinable()) m_thread.join();
    }

private:
    FILTER_STATE GetParentState() const;
    bool TryGetParentStreamTime(REFERENCE_TIME& outStreamTime) const;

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
            const long w = std::max<long>(64, vih->bmiHeader.biWidth);
            const long h = std::max<long>(64, std::abs(vih->bmiHeader.biHeight));
            const long bpp = (chosen.subtype == MEDIASUBTYPE_RGB24) ? 3 : 2;
            exactBytes = w * h * bpp;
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
        bool dstRgb24 = false;
        bool topDownRgb24 = false;
        REFERENCE_TIME avgTime = 10000000LL / 30;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_mt.pbFormat && m_mt.cbFormat >= sizeof(VIDEOINFOHEADER)) {
                auto* vih = reinterpret_cast<VIDEOINFOHEADER*>(m_mt.pbFormat);
                dstW = vih->bmiHeader.biWidth;
                dstH = std::abs(vih->bmiHeader.biHeight);
                topDownRgb24 = (vih->bmiHeader.biHeight < 0);
                if (vih->AvgTimePerFrame > 0) avgTime = vih->AvgTimePerFrame;
            }
            dstRgb24 = (m_mt.subtype == MEDIASUBTYPE_RGB24);
        }

        const size_t dstBytes = static_cast<size_t>(dstW) * dstH * (dstRgb24 ? 3 : 2);

        LARGE_INTEGER qpcFreq{};
        QueryPerformanceFrequency(&qpcFreq);
        const double ticksPerFrame = (qpcFreq.QuadPart > 0)
            ? (static_cast<double>(qpcFreq.QuadPart) * static_cast<double>(avgTime) / 10000000.0)
            : 1.0;

        HANDLE hShm = nullptr;
        const uint8_t* shmBase = nullptr;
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

            // Lazily attach to PhoneCamVideoShm_v1 whenever desktop bridge is running
            if (!shmBase) {
                hShm = OpenFileMappingW(FILE_MAP_READ, FALSE, PHONECAM_VIDEO_SHM_NAME);
                if (hShm) {
                    shmBase = static_cast<const uint8_t*>(MapViewOfFile(hShm, FILE_MAP_READ, 0, 0, 0));
                    if (!shmBase) {
                        CloseHandle(hShm);
                        hShm = nullptr;
                    }
                }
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
                if (shmBase) {
                    const auto* hdr = reinterpret_cast<const PhoneCamVideoShmHeader*>(shmBase);
                    MemoryBarrier();
                    const uint32_t st = hdr->state;
                    const uint32_t srcW = hdr->width;
                    const uint32_t srcH = hdr->height;
                    const uint32_t capBytes = hdr->slotCapacityBytes;
                    const uint32_t slot = hdr->activeSlot % PHONECAM_VIDEO_SLOTS;
                    const uint64_t lastTick = hdr->lastFrameTickMs;
                    const ULONGLONG nowMs = GetTickCount64();

                    if (hdr->magic == PHONECAM_VIDEO_MAGIC &&
                        st == 1 &&
                        srcW >= 64 && srcW <= PHONECAM_VIDEO_MAX_W &&
                        srcH >= 64 && srcH <= PHONECAM_VIDEO_MAX_H &&
                        static_cast<size_t>(srcW) * srcH * 2 <= capBytes &&
                        (nowMs >= lastTick ? (nowMs - lastTick) < 4000 : true)) {
                        const uint8_t* srcPtr = shmBase + hdr->slotOffsets[slot];
                        ConvertAndScaleYuy2(srcPtr, static_cast<int>(srcW), static_cast<int>(srcH),
                                            dstPtr, dstW, dstH, dstRgb24, topDownRgb24);
                        wroteLive = true;
                    } else if (st == 0 && shmBase) {
                        UnmapViewOfFile(shmBase);
                        CloseHandle(hShm);
                        shmBase = nullptr;
                        hShm = nullptr;
                    }
                }

                if (!wroteLive) {
                    FillStandbyFrame(dstPtr, dstW, dstH, dstRgb24, frameNum, topDownRgb24);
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

        if (shmBase) UnmapViewOfFile(shmBase);
        if (hShm) CloseHandle(hShm);
        timeEndPeriod(1);
    }

    PhoneCamVideoFilter* m_filter;
    std::mutex m_lock;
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

// ============================================================================
// DirectShow Audio Source Filter ("PhoneCam Microphone (DirectShow)")
// Reads 48 kHz 16-bit PCM ring buffer from PhoneCamAudioShm_v1
// ============================================================================
static HRESULT BuildAudioMediaType(int channels, AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));
    auto* wf = static_cast<WAVEFORMATEX*>(CoTaskMemAlloc(sizeof(WAVEFORMATEX)));
    if (!wf) return E_OUTOFMEMORY;
    std::memset(wf, 0, sizeof(WAVEFORMATEX));
    wf->wFormatTag = WAVE_FORMAT_PCM;
    wf->nChannels = static_cast<WORD>(channels);
    wf->nSamplesPerSec = 48000;
    wf->wBitsPerSample = 16;
    wf->nBlockAlign = static_cast<WORD>(channels * 2);
    wf->nAvgBytesPerSec = 48000 * wf->nBlockAlign;

    pmt->majortype = MEDIATYPE_Audio;
    pmt->subtype = MEDIASUBTYPE_PCM;
    pmt->bFixedSizeSamples = TRUE;
    pmt->bTemporalCompression = FALSE;
    pmt->lSampleSize = wf->nBlockAlign;
    pmt->formattype = FORMAT_WaveFormatEx;
    pmt->cbFormat = sizeof(WAVEFORMATEX);
    pmt->pbFormat = reinterpret_cast<BYTE*>(wf);
    return S_OK;
}

class PhoneCamAudioFilter;

class PhoneCamAudioPin : public IPin, public IAMStreamConfig, public IKsPropertySet {
public:
    explicit PhoneCamAudioPin(PhoneCamAudioFilter* filter) : m_filter(filter) {
        BuildAudioMediaType(2, &m_mt);
    }
    ~PhoneCamAudioPin() {
        StopStreaming();
        Disconnect();
        FreeMediaTypeData(m_mt);
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override;
    ULONG STDMETHODCALLTYPE AddRef() override;
    ULONG STDMETHODCALLTYPE Release() override;

    HRESULT STDMETHODCALLTYPE Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override {
        if (!pReceivePin) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_connected) return VFW_E_ALREADY_CONNECTED;

        AM_MEDIA_TYPE chosen{};
        if (pmt) {
            if (QueryAccept(pmt) != S_OK) return VFW_E_TYPE_NOT_ACCEPTED;
            CopyMediaTypeData(&chosen, pmt);
            if (FAILED(pReceivePin->ReceiveConnection(this, &chosen))) {
                FreeMediaTypeData(chosen);
                return VFW_E_TYPE_NOT_ACCEPTED;
            }
            return CompleteConnection(pReceivePin, chosen);
        }
        const int chList[2] = {2, 1};
        for (int ch : chList) {
            if (SUCCEEDED(BuildAudioMediaType(ch, &chosen))) {
                if (SUCCEEDED(pReceivePin->ReceiveConnection(this, &chosen))) {
                    return CompleteConnection(pReceivePin, chosen);
                }
                FreeMediaTypeData(chosen);
            }
        }
        return VFW_E_NO_ACCEPTABLE_TYPES;
    }

    HRESULT STDMETHODCALLTYPE ReceiveConnection(IPin*, const AM_MEDIA_TYPE*) override { return E_UNEXPECTED; }
    HRESULT STDMETHODCALLTYPE Disconnect() override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_allocator) { m_allocator->Release(); m_allocator = nullptr; }
        if (m_memInput)  { m_memInput->Release();  m_memInput = nullptr; }
        if (m_connected) { m_connected->Release(); m_connected = nullptr; }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE ConnectedTo(IPin** pPin) override {
        if (!pPin) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (!m_connected) { *pPin = nullptr; return VFW_E_NOT_CONNECTED; }
        m_connected->AddRef();
        *pPin = m_connected;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE ConnectionMediaType(AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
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
        const wchar_t* name = L"AudioCapture";
        *Id = static_cast<LPWSTR>(CoTaskMemAlloc((std::wcslen(name) + 1) * sizeof(wchar_t)));
        if (!*Id) return E_OUTOFMEMORY;
        std::wcscpy(*Id, name);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QueryAccept(const AM_MEDIA_TYPE* pmt) override {
        if (!pmt) return E_POINTER;
        if (pmt->majortype != MEDIATYPE_Audio || pmt->subtype != MEDIASUBTYPE_PCM) return S_FALSE;
        if (pmt->formattype != FORMAT_WaveFormatEx || !pmt->pbFormat || pmt->cbFormat < sizeof(WAVEFORMATEX)) return S_FALSE;
        auto* wf = reinterpret_cast<const WAVEFORMATEX*>(pmt->pbFormat);
        if (wf->wFormatTag != WAVE_FORMAT_PCM || wf->nSamplesPerSec != 48000 || wf->wBitsPerSample != 16) return S_FALSE;
        if (wf->nChannels != 1 && wf->nChannels != 2) return S_FALSE;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumMediaTypes(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        std::vector<AM_MEDIA_TYPE> list;
        AM_MEDIA_TYPE mt2{}, mt1{};
        BuildAudioMediaType(2, &mt2);
        BuildAudioMediaType(1, &mt1);
        list.push_back(mt2);
        list.push_back(mt1);
        *ppEnum = new SimpleEnumMediaTypes(std::move(list));
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QueryInternalConnections(IPin**, ULONG*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE EndOfStream() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE BeginFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE EndFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE NewSegment(REFERENCE_TIME, REFERENCE_TIME, double) override { return S_OK; }

    HRESULT STDMETHODCALLTYPE SetFormat(AM_MEDIA_TYPE* pmt) override {
        if (!pmt || QueryAccept(pmt) != S_OK) return VFW_E_TYPE_NOT_ACCEPTED;
        std::lock_guard<std::mutex> lk(m_lock);
        FreeMediaTypeData(m_mt);
        return CopyMediaTypeData(&m_mt, pmt);
    }
    HRESULT STDMETHODCALLTYPE GetFormat(AM_MEDIA_TYPE** ppmt) override {
        if (!ppmt) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        *ppmt = CreateMediaTypeCopy(&m_mt);
        return *ppmt ? S_OK : E_OUTOFMEMORY;
    }
    HRESULT STDMETHODCALLTYPE GetNumberOfCapabilities(int* piCount, int* piSize) override {
        if (!piCount || !piSize) return E_POINTER;
        *piCount = 2;
        *piSize = sizeof(AUDIO_STREAM_CONFIG_CAPS);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) override {
        if (iIndex < 0 || iIndex >= 2) return S_FALSE;
        if (!ppmt || !pSCC) return E_POINTER;
        int ch = (iIndex == 0) ? 2 : 1;
        auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
        if (!mt) return E_OUTOFMEMORY;
        BuildAudioMediaType(ch, mt);
        *ppmt = mt;
        auto* caps = reinterpret_cast<AUDIO_STREAM_CONFIG_CAPS*>(pSCC);
        std::memset(caps, 0, sizeof(AUDIO_STREAM_CONFIG_CAPS));
        caps->guid = FORMAT_WaveFormatEx;
        caps->MinimumChannels = 1;
        caps->MaximumChannels = 2;
        caps->ChannelsGranularity = 1;
        caps->MinimumBitsPerSample = 16;
        caps->MaximumBitsPerSample = 16;
        caps->BitsPerSampleGranularity = 16;
        caps->MinimumSampleFrequency = 48000;
        caps->MaximumSampleFrequency = 48000;
        caps->SampleFrequencyGranularity = 48000;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE Set(REFGUID, DWORD, LPVOID, DWORD, LPVOID, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID, DWORD, LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) override {
        if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
        if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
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

    void StartStreaming() {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_streaming || !m_connected || !m_memInput || !m_allocator) return;
        m_allocator->Commit();
        m_streaming = true;
        m_thread = std::thread(&PhoneCamAudioPin::StreamLoop, this);
    }
    void StopStreaming() {
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (!m_streaming) return;
            m_streaming = false;
            if (m_allocator) m_allocator->Decommit();
        }
        if (m_thread.joinable()) m_thread.join();
    }

private:
    FILTER_STATE GetParentState() const;
    bool TryGetParentStreamTime(REFERENCE_TIME& outStreamTime) const;

    HRESULT CompleteConnection(IPin* pReceivePin, AM_MEDIA_TYPE& chosen) {
        IMemInputPin* memPin = nullptr;
        if (FAILED(pReceivePin->QueryInterface(IID_IMemInputPin, reinterpret_cast<void**>(&memPin))) || !memPin) {
            FreeMediaTypeData(chosen);
            return VFW_E_NO_TRANSPORT;
        }
        ALLOCATOR_PROPERTIES req{}, actual{};
        memPin->GetAllocatorRequirements(&req);
        req.cBuffers = std::max<long>(req.cBuffers, 4);
        req.cbBuffer = std::max<long>(req.cbBuffer, 48000 * 2 * 2 / 25); // >= 40ms
        req.cbAlign  = std::max<long>(req.cbAlign, 1);

        IMemAllocator* alloc = nullptr;
        bool allocReady = false;
        if (SUCCEEDED(memPin->GetAllocator(&alloc)) && alloc) {
            if (SUCCEEDED(alloc->SetProperties(&req, &actual)) && actual.cbBuffer >= 3840) {
                allocReady = true;
            } else {
                alloc->Release();
                alloc = nullptr;
            }
        }
        if (!allocReady) {
            if (FAILED(CoCreateInstance(CLSID_MemoryAllocator, nullptr, CLSCTX_INPROC_SERVER, IID_IMemAllocator, reinterpret_cast<void**>(&alloc))) || !alloc) {
                memPin->Release();
                FreeMediaTypeData(chosen);
                return E_FAIL;
            }
            if (FAILED(alloc->SetProperties(&req, &actual))) {
                alloc->Release();
                memPin->Release();
                FreeMediaTypeData(chosen);
                return E_FAIL;
            }
        }
        if (FAILED(memPin->NotifyAllocator(alloc, FALSE))) {
            alloc->Release();
            memPin->Release();
            FreeMediaTypeData(chosen);
            return E_FAIL;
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
        int outCh = 2;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_mt.pbFormat && m_mt.cbFormat >= sizeof(WAVEFORMATEX)) {
                outCh = reinterpret_cast<WAVEFORMATEX*>(m_mt.pbFormat)->nChannels;
            }
        }
        const int chunkFrames = 960; // 20ms @ 48kHz
        const size_t outBytes = static_cast<size_t>(chunkFrames) * outCh * 2;
        const REFERENCE_TIME chunkDur = 200000LL; // 20ms in 100ns

        HANDLE hShm = nullptr;
        const PhoneCamAudioShmHeader* shm = nullptr;
        uint64_t readPos = 0;
        uint32_t packetNum = 0;
        REFERENCE_TIME lastRtEnd = 0;
        ULONGLONG nextTick = GetTickCount64();

        while (m_streaming) {
            if (GetParentState() != State_Running) {
                nextTick = GetTickCount64();
                Sleep(5);
                continue;
            }

            if (!shm) {
                hShm = OpenFileMappingW(FILE_MAP_READ, FALSE, PHONECAM_AUDIO_SHM_NAME);
                if (hShm) {
                    shm = static_cast<const PhoneCamAudioShmHeader*>(MapViewOfFile(hShm, FILE_MAP_READ, 0, 0, sizeof(PhoneCamAudioShmHeader)));
                    if (shm && shm->magic == PHONECAM_AUDIO_MAGIC) {
                        readPos = shm->writePosBytes;
                    } else {
                        if (shm) UnmapViewOfFile(shm);
                        CloseHandle(hShm);
                        shm = nullptr;
                        hShm = nullptr;
                    }
                }
            }

            IMediaSample* sample = nullptr;
            if (FAILED(m_allocator->GetBuffer(&sample, nullptr, nullptr, 0)) || !sample) {
                if (!m_streaming) break;
                Sleep(5);
                continue;
            }

            BYTE* dstPtr = nullptr;
            sample->GetPointer(&dstPtr);
            if (dstPtr && static_cast<size_t>(sample->GetSize()) >= outBytes) {
                std::memset(dstPtr, 0, outBytes);
                const ULONGLONG nowMs = GetTickCount64();
                if (shm && shm->state == 0) {
                    UnmapViewOfFile(shm);
                    CloseHandle(hShm);
                    shm = nullptr;
                    hShm = nullptr;
                }
                const bool freshAudio = shm && shm->state == 1 &&
                    (nowMs >= shm->lastPacketTickMs ? (nowMs - shm->lastPacketTickMs) < 1500 : true);
                if (freshAudio) {
                    MemoryBarrier();
                    const uint64_t wPos = shm->writePosBytes;
                    const uint32_t cap = shm->ringCapacityBytes;
                    if (wPos > readPos && cap > 0) {
                        if (wPos - readPos > cap / 2) {
                            readPos = (wPos > outBytes) ? (wPos - outBytes) : 0;
                        }
                        const size_t avail = static_cast<size_t>(wPos - readPos);
                        const size_t srcNeed = static_cast<size_t>(chunkFrames) * 4;
                        if (avail >= srcNeed) {
                            if (outCh == 2) {
                                size_t pos = static_cast<size_t>(readPos % cap);
                                size_t first = std::min(srcNeed, static_cast<size_t>(cap) - pos);
                                std::memcpy(dstPtr, shm->ring + pos, first);
                                if (first < srcNeed) {
                                    std::memcpy(dstPtr + first, shm->ring, srcNeed - first);
                                }
                            } else {
                                auto* dst16 = reinterpret_cast<int16_t*>(dstPtr);
                                for (int f = 0; f < chunkFrames; ++f) {
                                    size_t pos = static_cast<size_t>((readPos + static_cast<uint64_t>(f) * 4) % cap);
                                    int16_t l = *reinterpret_cast<const int16_t*>(shm->ring + pos);
                                    int16_t r = *reinterpret_cast<const int16_t*>(shm->ring + ((pos + 2) % cap));
                                    dst16[f] = static_cast<int16_t>((static_cast<int32_t>(l) + r) / 2);
                                }
                            }
                            readPos += srcNeed;
                        }
                    }
                }
                REFERENCE_TIME rtStart = lastRtEnd;
                REFERENCE_TIME streamNow = 0;
                if (TryGetParentStreamTime(streamNow)) {
                    rtStart = std::max<REFERENCE_TIME>(0, streamNow);
                    if (packetNum > 0 && rtStart < lastRtEnd) rtStart = lastRtEnd;
                }
                REFERENCE_TIME rtEnd = rtStart + chunkDur;
                lastRtEnd = rtEnd;

                sample->SetActualDataLength(static_cast<long>(outBytes));
                sample->SetTime(&rtStart, &rtEnd);
                sample->SetMediaTime(nullptr, nullptr);
                sample->SetSyncPoint(TRUE);
                sample->SetPreroll(FALSE);
                sample->SetDiscontinuity(packetNum == 0 ? TRUE : FALSE);
                m_memInput->Receive(sample);
                packetNum++;
            }
            sample->Release();

            nextTick += 20;
            ULONGLONG now = GetTickCount64();
            if (nextTick > now) Sleep(static_cast<DWORD>(nextTick - now));
            else if (now - nextTick > 100) nextTick = now;
        }

        if (shm) UnmapViewOfFile(shm);
        if (hShm) CloseHandle(hShm);
        timeEndPeriod(1);
    }

    PhoneCamAudioFilter* m_filter;
    std::mutex m_lock;
    AM_MEDIA_TYPE m_mt{};
    IPin* m_connected = nullptr;
    IMemInputPin* m_memInput = nullptr;
    IMemAllocator* m_allocator = nullptr;
    std::atomic<bool> m_streaming{false};
    std::thread m_thread;
};

class PhoneCamAudioFilter : public IBaseFilter, public IAMFilterMiscFlags {
public:
    PhoneCamAudioFilter() : m_pin(this) { g_dllRefCount++; }
    virtual ~PhoneCamAudioFilter() {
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
    HRESULT STDMETHODCALLTYPE GetClassID(CLSID* pClassID) override {
        if (!pClassID) return E_POINTER;
        *pClassID = CLSID_PhoneCamAudio;
        return S_OK;
    }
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
    HRESULT STDMETHODCALLTYPE EnumPins(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new SinglePinEnum(&m_pin);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE FindPin(LPCWSTR Id, IPin** ppPin) override {
        if (!ppPin) return E_POINTER;
        if (Id && std::wcscmp(Id, L"AudioCapture") == 0) {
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
    ULONG STDMETHODCALLTYPE GetMiscFlags() override { return AM_FILTER_MISC_FLAGS_IS_SOURCE; }

private:
    std::atomic<ULONG> m_ref{1};
    std::atomic<FILTER_STATE> m_state{State_Stopped};
    std::atomic<REFERENCE_TIME> m_tStart{0};
    mutable std::mutex m_clockLock;
    IReferenceClock* m_clock = nullptr;
    IFilterGraph* m_graph = nullptr;
    wchar_t m_name[MAX_FILTER_NAME]{L"PhoneCam Microphone"};
    PhoneCamAudioPin m_pin;
};

FILTER_STATE PhoneCamAudioPin::GetParentState() const { return m_filter->GetFilterState(); }
bool PhoneCamAudioPin::TryGetParentStreamTime(REFERENCE_TIME& outStreamTime) const {
    return m_filter->TryGetStreamTime(outStreamTime);
}

HRESULT STDMETHODCALLTYPE PhoneCamAudioPin::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IPin) { *ppv = static_cast<IPin*>(this); AddRef(); return S_OK; }
    if (riid == IID_IAMStreamConfig) { *ppv = static_cast<IAMStreamConfig*>(this); AddRef(); return S_OK; }
    if (riid == IID_IKsPropertySet) { *ppv = static_cast<IKsPropertySet*>(this); AddRef(); return S_OK; }
    *ppv = nullptr;
    return E_NOINTERFACE;
}
ULONG STDMETHODCALLTYPE PhoneCamAudioPin::AddRef() { return m_filter->AddRef(); }
ULONG STDMETHODCALLTYPE PhoneCamAudioPin::Release() { return m_filter->Release(); }
HRESULT STDMETHODCALLTYPE PhoneCamAudioPin::QueryPinInfo(PIN_INFO* pInfo) {
    if (!pInfo) return E_POINTER;
    pInfo->pFilter = static_cast<IBaseFilter*>(m_filter);
    pInfo->pFilter->AddRef();
    pInfo->dir = PINDIR_OUTPUT;
    std::wcscpy(pInfo->achName, L"AudioCapture");
    return S_OK;
}

// ============================================================================
// COM Class Factory & Registry Self-Registration
// ============================================================================
class SimpleFactory : public IClassFactory {
public:
    explicit SimpleFactory(bool isAudio) : m_isAudio(isAudio) { g_dllRefCount++; }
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
        IUnknown* obj = m_isAudio
            ? static_cast<IBaseFilter*>(new PhoneCamAudioFilter())
            : static_cast<IBaseFilter*>(new PhoneCamVideoFilter());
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
    bool m_isAudio;
};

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
        auto* f = new SimpleFactory(false);
        HRESULT hr = f->QueryInterface(riid, ppv);
        f->Release();
        return hr;
    }
    if (rclsid == CLSID_PhoneCamAudio) {
        auto* f = new SimpleFactory(true);
        HRESULT hr = f->QueryInterface(riid, ppv);
        f->Release();
        return hr;
    }
    return CLASS_E_CLASSNOTAVAILABLE;
}

STDAPI DllRegisterServer() {
    wchar_t dllPath[MAX_PATH]{};
    if (!GetModuleFileNameW(g_hModule, dllPath, MAX_PATH)) return E_FAIL;

    HRESULT hr = RegisterComClass(CLSID_PhoneCamCamera, L"PhoneCam Camera", dllPath);
    if (FAILED(hr)) return hr;
    hr = RegisterComClass(CLSID_PhoneCamAudio, L"PhoneCam Microphone", dllPath);
    if (FAILED(hr)) return hr;

    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IFilterMapper2* fm2 = nullptr;
    hr = CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER, IID_IFilterMapper2, reinterpret_cast<void**>(&fm2));
    if (SUCCEEDED(hr) && fm2) {
        // Register Video Capture Device: "PhoneCam Camera"
        REGPINTYPES vidTypes[2] = {
            {&MEDIATYPE_Video, &MEDIASUBTYPE_YUY2},
            {&MEDIATYPE_Video, &MEDIASUBTYPE_RGB24},
        };
        REGFILTERPINS2 vidPin{};
        vidPin.dwFlags = REG_PINFLAG_B_OUTPUT;
        vidPin.cInstances = 1;
        vidPin.nMediaTypes = 2;
        vidPin.lpMediaType = vidTypes;
        vidPin.clsPinCategory = &PIN_CATEGORY_CAPTURE;

        REGFILTER2 rfVid{};
        rfVid.dwVersion = 2;
        rfVid.dwMerit = MERIT_DO_NOT_USE;
        rfVid.cPins2 = 1;
        rfVid.rgPins2 = &vidPin;

        fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, nullptr, CLSID_PhoneCamCamera);
        hr = fm2->RegisterFilter(CLSID_PhoneCamCamera, L"PhoneCam Camera", nullptr, &CLSID_VideoInputDeviceCategory, nullptr, &rfVid);

        // Register DirectShow Audio Capture Device: "PhoneCam Microphone"
        if (SUCCEEDED(hr)) {
            REGPINTYPES audTypes[1] = {
                {&MEDIATYPE_Audio, &MEDIASUBTYPE_PCM},
            };
            REGFILTERPINS2 audPin{};
            audPin.dwFlags = REG_PINFLAG_B_OUTPUT;
            audPin.cInstances = 1;
            audPin.nMediaTypes = 1;
            audPin.lpMediaType = audTypes;
            audPin.clsPinCategory = &PIN_CATEGORY_CAPTURE;

            REGFILTER2 rfAud{};
            rfAud.dwVersion = 2;
            rfAud.dwMerit = MERIT_DO_NOT_USE;
            rfAud.cPins2 = 1;
            rfAud.rgPins2 = &audPin;

            fm2->UnregisterFilter(&CLSID_AudioInputDeviceCategory, nullptr, CLSID_PhoneCamAudio);
            hr = fm2->RegisterFilter(CLSID_PhoneCamAudio, L"PhoneCam Microphone", nullptr, &CLSID_AudioInputDeviceCategory, nullptr, &rfAud);
        }
        fm2->Release();
    }
    CoUninitialize();
    return hr;
}

STDAPI DllUnregisterServer() {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IFilterMapper2* fm2 = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER, IID_IFilterMapper2, reinterpret_cast<void**>(&fm2))) && fm2) {
        fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, nullptr, CLSID_PhoneCamCamera);
        fm2->UnregisterFilter(&CLSID_AudioInputDeviceCategory, nullptr, CLSID_PhoneCamAudio);
        fm2->Release();
    }
    CoUninitialize();

    UnregisterComClass(CLSID_PhoneCamCamera);
    UnregisterComClass(CLSID_PhoneCamAudio);
    return S_OK;
}

} // extern "C"
