#pragma once

#ifdef _WIN64

#include <mfapi.h>
#include <mfidl.h>
#include <mfobjects.h>
#include <mferror.h>
#include <ks.h>
#include <ksmedia.h>
#include <ksproxy.h>

#include <condition_variable>
#include <deque>

// {7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9003} -> Windows 11 Media Foundation Virtual Camera Source
static const GUID CLSID_PhoneCamMfSource = {
    0x7b4e2d91, 0x4a18, 0x4f3c, {0x9e, 0x62, 0x8c, 0x1d, 0x5f, 0x3a, 0x90, 0x03}
};

struct MfCapSpec {
    UINT32 width;
    UINT32 height;
    UINT32 fps;
    bool isNv12;
};

static const MfCapSpec kMfVideoCaps[] = {
    // NV12 preferred first by Windows 11 Camera FrameServer, UWP/Store apps (WhatsApp Desktop), Teams & WebRTC
    {1920, 1080, 30, true},
    {1920, 1080, 60, true},
    {3840, 2160, 30, true},
    {3840, 2160, 60, true},
    {2560, 1440, 30, true},
    {2560, 1440, 60, true},
    {1280,  720, 30, true},
    {1280,  720, 60, true},
    { 640,  480, 30, true},
    // YUY2 profiles
    {1920, 1080, 30, false},
    {1920, 1080, 60, false},
    {3840, 2160, 30, false},
    {3840, 2160, 60, false},
    {2560, 1440, 30, false},
    {2560, 1440, 60, false},
    {1280,  720, 30, false},
    {1280,  720, 60, false},
    { 640,  480, 30, false},
};
static constexpr DWORD kMfVideoCapCount = static_cast<DWORD>(sizeof(kMfVideoCaps) / sizeof(kMfVideoCaps[0]));

static HRESULT BuildMfVideoMediaType(const MfCapSpec& spec, IMFMediaType** ppType) {
    if (!ppType) return E_POINTER;
    *ppType = nullptr;

    IMFMediaType* mt = nullptr;
    HRESULT hr = MFCreateMediaType(&mt);
    if (FAILED(hr)) return hr;

    const UINT32 sampleSize = spec.isNv12
        ? (spec.width * spec.height * 3U / 2U)
        : (spec.width * spec.height * 2U);
    const UINT32 stride = spec.isNv12 ? spec.width : (spec.width * 2U);
    const uint64_t bitRate64 = static_cast<uint64_t>(sampleSize) * spec.fps * 8ULL;

    mt->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    mt->SetGUID(MF_MT_SUBTYPE, spec.isNv12 ? MFVideoFormat_NV12 : MFVideoFormat_YUY2);
    mt->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    mt->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
    mt->SetUINT32(MF_MT_FIXED_SIZE_SAMPLES, TRUE);
    mt->SetUINT32(MF_MT_SAMPLE_SIZE, sampleSize);
    mt->SetUINT32(MF_MT_DEFAULT_STRIDE, stride);
    mt->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(std::min<uint64_t>(bitRate64, 0xFFFFFFFFULL)));
    MFSetAttributeSize(mt, MF_MT_FRAME_SIZE, spec.width, spec.height);
    MFSetAttributeRatio(mt, MF_MT_FRAME_RATE, spec.fps, 1);
    MFSetAttributeRatio(mt, MF_MT_FRAME_RATE_RANGE_MAX, spec.fps, 1);
    MFSetAttributeRatio(mt, MF_MT_FRAME_RATE_RANGE_MIN, 15, 1);
    MFSetAttributeRatio(mt, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    mt->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);

    *ppType = mt;
    return S_OK;
}

class PhoneCamMfMediaSource;

// ============================================================================
// PhoneCamMfMediaStream (IMFMediaStream2 + IKsControl)
// ============================================================================
class PhoneCamMfMediaStream : public IMFMediaStream2, public IKsControl {
public:
    PhoneCamMfMediaStream(PhoneCamMfMediaSource* source, IMFStreamDescriptor* sd)
        : m_source(source), m_sd(sd) {
        if (m_sd) m_sd->AddRef();
        g_dllRefCount++;
    }

    virtual ~PhoneCamMfMediaStream() {
        Shutdown();
        if (m_sd) { m_sd->Release(); m_sd = nullptr; }
        g_dllRefCount--;
    }

    HRESULT Initialize() {
        HRESULT hr = MFCreateEventQueue(&m_eventQueue);
        if (FAILED(hr)) return hr;
        hr = MFCreateAttributes(&m_attrs, 8);
        if (FAILED(hr)) return hr;
        m_attrs->SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0);
        m_attrs->SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, PINNAME_VIDEO_CAPTURE);
        m_attrs->SetUINT32(MF_DEVICESTREAM_FRAMESERVER_SHARED, 1);
        m_attrs->SetUINT32(MF_DEVICESTREAM_MAX_FRAME_BUFFERS, 6);
        return S_OK;
    }

    void DetachSource() {
        std::lock_guard<std::mutex> lk(m_lock);
        m_source = nullptr;
    }

    HRESULT GetAttributesClone(IMFAttributes** ppAttrs) {
        if (!ppAttrs) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_attrs) return MF_E_SHUTDOWN;
        m_attrs->AddRef();
        *ppAttrs = m_attrs;
        return S_OK;
    }

    HRESULT SetAllocator(IUnknown* pAllocator) {
        std::thread toJoin;
        IMFVideoSampleAllocator* oldAlloc = nullptr;
        bool oldAllocInit = false;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return MF_E_SHUTDOWN;
            if (m_worker.joinable()) {
                m_workerRunning = false;
                toJoin = std::move(m_worker);
            }
            oldAlloc = m_allocator;
            oldAllocInit = m_allocatorInitialized;
            m_allocator = nullptr;
            m_allocatorInitialized = false;
        }
        if (toJoin.joinable()) {
            m_cv.notify_all();
            toJoin.join();
        }
        if (oldAlloc) {
            if (oldAllocInit) {
                oldAlloc->UninitializeSampleAllocator();
            }
            oldAlloc->Release();
        }
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown) return MF_E_SHUTDOWN;
        if (!pAllocator) return S_OK;
        return pAllocator->QueryInterface(IID_PPV_ARGS(&m_allocator));
    }

    // IUnknown
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown ||
            riid == __uuidof(IMFMediaEventGenerator) ||
            riid == __uuidof(IMFMediaStream) ||
            riid == __uuidof(IMFMediaStream2)) {
            *ppv = static_cast<IMFMediaStream2*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == __uuidof(IKsControl)) {
            *ppv = static_cast<IKsControl*>(this);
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

    // IMFMediaEventGenerator
    HRESULT STDMETHODCALLTYPE GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) override {
        IMFMediaEventQueue* q = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
            q = m_eventQueue;
            q->AddRef();
        }
        HRESULT hr = q->GetEvent(dwFlags, ppEvent);
        q->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->BeginGetEvent(pCallback, punkState);
    }
    HRESULT STDMETHODCALLTYPE EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->EndGetEvent(pResult, ppEvent);
    }
    HRESULT STDMETHODCALLTYPE QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->QueueEventParamVar(met, guidExtendedType, hrStatus, pvValue);
    }

    // IMFMediaStream
    HRESULT STDMETHODCALLTYPE GetMediaSource(IMFMediaSource** ppMediaSource) override;
    HRESULT STDMETHODCALLTYPE GetStreamDescriptor(IMFStreamDescriptor** ppStreamDescriptor) override {
        if (!ppStreamDescriptor) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_sd) return MF_E_SHUTDOWN;
        m_sd->AddRef();
        *ppStreamDescriptor = m_sd;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE RequestSample(IUnknown* pToken) override {
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return MF_E_SHUTDOWN;
            if (m_state == MF_STREAM_STATE_STOPPED) return MF_E_INVALIDREQUEST;
            if (pToken) pToken->AddRef();
            m_tokens.push_back(pToken);
        }
        m_cv.notify_one();
        return S_OK;
    }

    // IMFMediaStream2
    HRESULT STDMETHODCALLTYPE SetStreamState(MF_STREAM_STATE value) override {
        if (value == MF_STREAM_STATE_RUNNING) {
            {
                std::lock_guard<std::mutex> lk(m_lock);
                if (m_shutdown) return MF_E_SHUTDOWN;
                if (m_state == MF_STREAM_STATE_RUNNING) return S_OK;
            }
            return StartStream(nullptr, true);
        }
        if (value == MF_STREAM_STATE_PAUSED) {
            return PauseStream();
        }
        if (value == MF_STREAM_STATE_STOPPED) {
            return StopStream();
        }
        return MF_E_INVALIDREQUEST;
    }

    HRESULT STDMETHODCALLTYPE GetStreamState(MF_STREAM_STATE* value) override {
        if (!value) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown) return MF_E_SHUTDOWN;
        *value = m_state;
        return S_OK;
    }

    // IKsControl
    HRESULT STDMETHODCALLTYPE KsProperty(PKSPROPERTY, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }
    HRESULT STDMETHODCALLTYPE KsMethod(PKSMETHOD, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }
    HRESULT STDMETHODCALLTYPE KsEvent(PKSEVENT, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }

    HRESULT StartStream(const PROPVARIANT* pvarStart, bool emitEvent = true) {
        std::unique_lock<std::mutex> lk(m_lock);
        if (m_shutdown) return MF_E_SHUTDOWN;

        // Read active media type from stream descriptor
        UINT32 w = 1920, h = 1080, fpsN = 30, fpsD = 1;
        GUID sub = MFVideoFormat_NV12;
        IMFMediaType* curMt = nullptr;
        if (m_sd) {
            IMFMediaTypeHandler* handler = nullptr;
            if (SUCCEEDED(m_sd->GetMediaTypeHandler(&handler)) && handler) {
                if (SUCCEEDED(handler->GetCurrentMediaType(&curMt)) && curMt) {
                    MFGetAttributeSize(curMt, MF_MT_FRAME_SIZE, &w, &h);
                    if (FAILED(MFGetAttributeRatio(curMt, MF_MT_FRAME_RATE, &fpsN, &fpsD)) || fpsN == 0 || fpsD == 0) {
                        fpsN = 30;
                        fpsD = 1;
                    }
                    curMt->GetGUID(MF_MT_SUBTYPE, &sub);
                }
                handler->Release();
            }
        }

        const UINT32 newW = std::max<UINT32>(64, w & ~1U);
        const UINT32 newH = std::max<UINT32>(64, h & ~1U);
        const UINT32 newFps = std::max<UINT32>(15, std::min<UINT32>(60, fpsN / std::max<UINT32>(1, fpsD)));
        const VideoPixFmt newFmt = (sub == MFVideoFormat_YUY2) ? VideoPixFmt::Yuy2 : VideoPixFmt::Nv12;

        const bool formatChanged =
            (newW != m_width) || (newH != m_height) || (newFmt != m_pixFmt);

        // Stop & join worker BEFORE uninitializing/reinitializing the sample allocator
        // so WorkerLoop can never call AllocateSample() concurrently with UninitializeSampleAllocator()!
        std::thread toJoin;
        if (formatChanged && m_worker.joinable()) {
            m_workerRunning = false;
            toJoin = std::move(m_worker);
        }
        if (toJoin.joinable()) {
            lk.unlock();
            m_cv.notify_all();
            toJoin.join();
            lk.lock();
            if (m_shutdown) {
                if (curMt) curMt->Release();
                return MF_E_SHUTDOWN;
            }
        }

        m_width = newW;
        m_height = newH;
        m_fps = newFps;
        m_pixFmt = newFmt;

        if (m_allocator && curMt && (!m_allocatorInitialized || formatChanged)) {
            if (m_allocatorInitialized) {
                m_allocator->UninitializeSampleAllocator();
                m_allocatorInitialized = false;
            }
            if (SUCCEEDED(m_allocator->InitializeSampleAllocator(8, curMt))) {
                m_allocatorInitialized = true;
            }
        }
        if (curMt) curMt->Release();

        m_state = MF_STREAM_STATE_RUNNING;
        if (!m_workerRunning) {
            m_workerRunning = true;
            m_worker = std::thread(&PhoneCamMfMediaStream::WorkerLoop, this);
        }

        if (emitEvent && m_eventQueue) {
            PROPVARIANT pvEmpty;
            PropVariantInit(&pvEmpty);
            m_eventQueue->QueueEventParamVar(MEStreamStarted, GUID_NULL, S_OK, pvarStart ? pvarStart : &pvEmpty);
        }
        lk.unlock();
        m_cv.notify_all();
        return S_OK;
    }

    HRESULT PauseStream() {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown) return MF_E_SHUTDOWN;
        m_state = MF_STREAM_STATE_PAUSED;
        if (m_eventQueue) {
            m_eventQueue->QueueEventParamVar(MEStreamPaused, GUID_NULL, S_OK, nullptr);
        }
        return S_OK;
    }

    HRESULT StopStream() {
        std::thread toJoin;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return MF_E_SHUTDOWN;
            m_state = MF_STREAM_STATE_STOPPED;
            m_workerRunning = false;
            ClearTokensLocked();
            if (m_worker.joinable()) {
                toJoin = std::move(m_worker);
            }
            if (m_eventQueue) {
                m_eventQueue->QueueEventParamVar(MEStreamStopped, GUID_NULL, S_OK, nullptr);
            }
        }
        m_cv.notify_all();
        if (toJoin.joinable()) toJoin.join();
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_allocator && m_allocatorInitialized && m_state == MF_STREAM_STATE_STOPPED) {
                m_allocator->UninitializeSampleAllocator();
                m_allocatorInitialized = false;
            }
        }
        return S_OK;
    }

    void Shutdown() {
        std::thread toJoin;
        IMFVideoSampleAllocator* allocToRelease = nullptr;
        bool wasAllocInit = false;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return;
            m_shutdown = true;
            m_state = MF_STREAM_STATE_STOPPED;
            m_workerRunning = false;
            ClearTokensLocked();
            allocToRelease = m_allocator;
            wasAllocInit = m_allocatorInitialized;
            m_allocator = nullptr;
            m_allocatorInitialized = false;
            if (m_eventQueue) {
                m_eventQueue->Shutdown();
                m_eventQueue->Release();
                m_eventQueue = nullptr;
            }
            if (m_attrs) {
                m_attrs->Release();
                m_attrs = nullptr;
            }
            if (m_worker.joinable()) {
                toJoin = std::move(m_worker);
            }
        }
        m_cv.notify_all();
        if (toJoin.joinable()) toJoin.join();
        if (allocToRelease) {
            if (wasAllocInit) {
                allocToRelease->UninitializeSampleAllocator();
            }
            allocToRelease->Release();
        }
    }

private:
    void ClearTokensLocked() {
        while (!m_tokens.empty()) {
            IUnknown* tok = m_tokens.front();
            m_tokens.pop_front();
            if (tok) tok->Release();
        }
    }

    void FillVideoBuffer(uint8_t* dst, int dstW, int dstH, VideoPixFmt fmt, PhoneCamMappedShm& shm, uint32_t frameNum) {
        if (!shm.ptr) {
            PhoneCamOpenShmReader(PHONECAM_VIDEO_SHM_FILE_ENV, PHONECAM_VIDEO_SHM_NAME, PHONECAM_VIDEO_SHM_TOTAL_BYTES, PHONECAM_VIDEO_MAGIC, shm);
        }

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
                ConvertAndScaleYuy2(srcPtr, static_cast<int>(srcW), static_cast<int>(srcH), dst, dstW, dstH, fmt, false);
                wroteLive = true;
            } else if (st == 0) {
                shm.close();
            }
        }

        if (!wroteLive) {
            FillStandbyFrame(dst, dstW, dstH, fmt, frameNum, false);
        }
    }

    void WorkerLoop() {
        timeBeginPeriod(1);

        LARGE_INTEGER qpcFreq{};
        QueryPerformanceFrequency(&qpcFreq);
        LARGE_INTEGER nextFrameQpc{};
        QueryPerformanceCounter(&nextFrameQpc);

        PhoneCamMappedShm shm;
        std::vector<uint8_t> scratch;
        uint32_t frameNum = 0;
        LONGLONG lastSampleTs = 0;

        while (true) {
            IUnknown* token = nullptr;
            bool hasRequest = false;
            UINT32 dstW = 1920, dstH = 1080, fps = 30;
            VideoPixFmt fmt = VideoPixFmt::Nv12;
            IMFVideoSampleAllocator* alloc = nullptr;
            IMFMediaEventQueue* eq = nullptr;

            {
                std::unique_lock<std::mutex> lk(m_lock);
                m_cv.wait_for(lk, std::chrono::milliseconds(50), [this]() {
                    return !m_workerRunning || m_shutdown || (m_state == MF_STREAM_STATE_RUNNING && !m_tokens.empty());
                });

                if (!m_workerRunning || m_shutdown) break;
                if (m_state != MF_STREAM_STATE_RUNNING || m_tokens.empty()) {
                    QueryPerformanceCounter(&nextFrameQpc);
                    continue;
                }

                token = m_tokens.front();
                m_tokens.pop_front();
                hasRequest = true;

                dstW = m_width;
                dstH = m_height;
                fps  = std::max<UINT32>(15, m_fps);
                fmt  = m_pixFmt;
                if (m_allocator) { alloc = m_allocator; alloc->AddRef(); }
                if (m_eventQueue) { eq = m_eventQueue; eq->AddRef(); }
            }

            if (!hasRequest) continue;

            // Pace delivery to target frame rate
            const LONGLONG avgTime100ns = 10000000LL / fps;
            if (qpcFreq.QuadPart > 0) {
                LARGE_INTEGER nowQpc{};
                QueryPerformanceCounter(&nowQpc);
                if (nextFrameQpc.QuadPart > nowQpc.QuadPart) {
                    const LONGLONG waitMs = ((nextFrameQpc.QuadPart - nowQpc.QuadPart) * 1000LL) / qpcFreq.QuadPart;
                    if (waitMs > 0 && waitMs < 200) {
                        Sleep(static_cast<DWORD>(waitMs));
                    }
                }
                QueryPerformanceCounter(&nowQpc);
                const LONGLONG stepQpc = (qpcFreq.QuadPart * avgTime100ns) / 10000000LL;
                nextFrameQpc.QuadPart += stepQpc;
                if (nowQpc.QuadPart - nextFrameQpc.QuadPart > qpcFreq.QuadPart / 4) {
                    nextFrameQpc.QuadPart = nowQpc.QuadPart + stepQpc;
                }
            }

            const size_t sampleBytes = CalcVideoFrameBytes(static_cast<int>(dstW), static_cast<int>(dstH), fmt);
            IMFSample* sample = nullptr;
            bool allocatedFromProvider = false;

            if (alloc && SUCCEEDED(alloc->AllocateSample(&sample)) && sample) {
                allocatedFromProvider = true;
            } else if (SUCCEEDED(MFCreateSample(&sample)) && sample) {
                IMFMediaBuffer* memBuf = nullptr;
                if (SUCCEEDED(MFCreateMemoryBuffer(static_cast<DWORD>(sampleBytes), &memBuf)) && memBuf) {
                    sample->AddBuffer(memBuf);
                    memBuf->Release();
                } else {
                    sample->Release();
                    sample = nullptr;
                }
            }

            if (sample) {
                {
                    std::lock_guard<std::mutex> lk(m_lock);
                    if (!m_workerRunning || m_shutdown) {
                        sample->Release();
                        if (token) token->Release();
                        if (alloc) alloc->Release();
                        if (eq) eq->Release();
                        break;
                    }
                }
                IMFMediaBuffer* buf = nullptr;
                if (SUCCEEDED(sample->GetBufferByIndex(0, &buf)) && buf) {
                    IMF2DBuffer* buf2d = nullptr;
                    bool copied2d = false;
                    if (allocatedFromProvider && SUCCEEDED(buf->QueryInterface(IID_PPV_ARGS(&buf2d))) && buf2d) {
                        if (scratch.size() < sampleBytes) scratch.resize(sampleBytes);
                        FillVideoBuffer(scratch.data(), static_cast<int>(dstW), static_cast<int>(dstH), fmt, shm, frameNum);
                        if (SUCCEEDED(buf2d->ContiguousCopyFrom(scratch.data(), static_cast<DWORD>(sampleBytes)))) {
                            DWORD curLen = 0;
                            if (FAILED(buf->GetCurrentLength(&curLen)) || curLen == 0) {
                                buf->SetCurrentLength(static_cast<DWORD>(sampleBytes));
                            }
                            copied2d = true;
                        }
                        buf2d->Release();
                    }
                    if (!copied2d) {
                        BYTE* rawPtr = nullptr;
                        DWORD maxLen = 0;
                        if (SUCCEEDED(buf->Lock(&rawPtr, &maxLen, nullptr)) && rawPtr) {
                            if (maxLen >= sampleBytes) {
                                FillVideoBuffer(rawPtr, static_cast<int>(dstW), static_cast<int>(dstH), fmt, shm, frameNum);
                            }
                            buf->Unlock();
                            buf->SetCurrentLength(static_cast<DWORD>(std::min<size_t>(maxLen, sampleBytes)));
                        }
                    }
                    buf->Release();
                }

                const LONGLONG rawTs = MFGetSystemTime();
                const LONGLONG ts = (rawTs > lastSampleTs) ? rawTs : (lastSampleTs + 1);
                lastSampleTs = ts;
                sample->SetSampleTime(ts);
                sample->SetSampleDuration(avgTime100ns);
                sample->SetUINT64(MFSampleExtension_DeviceTimestamp, static_cast<UINT64>(ts));
                sample->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
                if (token) {
                    sample->SetUnknown(MFSampleExtension_Token, token);
                }

                if (eq) {
                    eq->QueueEventParamUnk(MEMediaSample, GUID_NULL, S_OK, sample);
                }
                sample->Release();
                frameNum++;
            }

            if (token) token->Release();
            if (alloc) alloc->Release();
            if (eq) eq->Release();
        }

        shm.close();
        timeEndPeriod(1);
    }

    std::atomic<ULONG> m_ref{1};
    std::mutex m_lock;
    std::condition_variable m_cv;
    PhoneCamMfMediaSource* m_source = nullptr;
    IMFStreamDescriptor* m_sd = nullptr;
    IMFMediaEventQueue* m_eventQueue = nullptr;
    IMFAttributes* m_attrs = nullptr;
    IMFVideoSampleAllocator* m_allocator = nullptr;
    MF_STREAM_STATE m_state = MF_STREAM_STATE_STOPPED;
    bool m_shutdown = false;
    bool m_workerRunning = false;
    bool m_allocatorInitialized = false;
    std::thread m_worker;
    std::deque<IUnknown*> m_tokens;
    UINT32 m_width = 1920;
    UINT32 m_height = 1080;
    UINT32 m_fps = 30;
    VideoPixFmt m_pixFmt = VideoPixFmt::Nv12;
};

// ============================================================================
// PhoneCamMfMediaSource (IMFMediaSourceEx + IMFGetService + IKsControl + IMFSampleAllocatorControl)
// ============================================================================
class PhoneCamMfMediaSource :
    public IMFMediaSourceEx,
    public IMFGetService,
    public IKsControl,
    public IMFSampleAllocatorControl {
public:
    PhoneCamMfMediaSource() {
        g_dllRefCount++;
        if (SUCCEEDED(MFStartup(MF_VERSION))) {
            m_mfStarted = true;
        }
    }

    virtual ~PhoneCamMfMediaSource() {
        Shutdown();
        if (m_stream) {
            m_stream->DetachSource();
            m_stream->Release();
            m_stream = nullptr;
        }
        if (m_pd) { m_pd->Release(); m_pd = nullptr; }
        if (m_attrs) { m_attrs->Release(); m_attrs = nullptr; }
        if (m_mfStarted) {
            MFShutdown();
            m_mfStarted = false;
        }
        g_dllRefCount--;
    }

    HRESULT Initialize() {
        HRESULT hr = MFCreateEventQueue(&m_eventQueue);
        if (FAILED(hr)) return hr;

        hr = MFCreateAttributes(&m_attrs, 8);
        if (FAILED(hr)) return hr;

        // Attach legacy camera sensor profile collection required by Windows 11 Camera FrameServer
        IMFSensorProfile* profile = nullptr;
        if (SUCCEEDED(MFCreateSensorProfile(KSCAMERAPROFILE_Legacy, 0, nullptr, &profile)) && profile) {
            profile->AddProfileFilter(0, L"((RES==;FRT==;SUT==))");
            IMFSensorProfileCollection* collection = nullptr;
            if (SUCCEEDED(MFCreateSensorProfileCollection(&collection)) && collection) {
                collection->AddProfile(profile);
                m_attrs->SetUnknown(MF_DEVICEMFT_SENSORPROFILE_COLLECTION, collection);
                collection->Release();
            }
            profile->Release();
        }

        // Build stream media types
        std::vector<IMFMediaType*> types;
        types.reserve(kMfVideoCapCount);
        for (DWORD i = 0; i < kMfVideoCapCount; ++i) {
            IMFMediaType* mt = nullptr;
            if (SUCCEEDED(BuildMfVideoMediaType(kMfVideoCaps[i], &mt)) && mt) {
                types.push_back(mt);
            }
        }
        if (types.empty()) return E_FAIL;

        IMFStreamDescriptor* sd = nullptr;
        hr = MFCreateStreamDescriptor(0, static_cast<DWORD>(types.size()), types.data(), &sd);
        if (SUCCEEDED(hr) && sd) {
            sd->SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0);
            sd->SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, PINNAME_VIDEO_CAPTURE);
            sd->SetUINT32(MF_DEVICESTREAM_FRAMESERVER_SHARED, 1);
            sd->SetUINT32(MF_DEVICESTREAM_MAX_FRAME_BUFFERS, 6);

            IMFMediaTypeHandler* handler = nullptr;
            if (SUCCEEDED(sd->GetMediaTypeHandler(&handler)) && handler) {
                handler->SetCurrentMediaType(types[0]);
                handler->Release();
            }
        }

        for (auto* mt : types) mt->Release();
        if (FAILED(hr) || !sd) return FAILED(hr) ? hr : E_FAIL;

        hr = MFCreatePresentationDescriptor(1, &sd, &m_pd);
        if (SUCCEEDED(hr) && m_pd) {
            m_pd->SelectStream(0);
            m_stream = new PhoneCamMfMediaStream(this, sd);
            hr = m_stream->Initialize();
        }
        sd->Release();
        return hr;
    }

    // IUnknown
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown ||
            riid == __uuidof(IMFMediaEventGenerator) ||
            riid == __uuidof(IMFMediaSource) ||
            riid == __uuidof(IMFMediaSourceEx)) {
            *ppv = static_cast<IMFMediaSourceEx*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == __uuidof(IMFGetService)) {
            *ppv = static_cast<IMFGetService*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == __uuidof(IKsControl)) {
            *ppv = static_cast<IKsControl*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == __uuidof(IMFSampleAllocatorControl)) {
            *ppv = static_cast<IMFSampleAllocatorControl*>(this);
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

    // IMFMediaEventGenerator
    HRESULT STDMETHODCALLTYPE GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) override {
        IMFMediaEventQueue* q = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
            q = m_eventQueue;
            q->AddRef();
        }
        HRESULT hr = q->GetEvent(dwFlags, ppEvent);
        q->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->BeginGetEvent(pCallback, punkState);
    }
    HRESULT STDMETHODCALLTYPE EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->EndGetEvent(pResult, ppEvent);
    }
    HRESULT STDMETHODCALLTYPE QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) override {
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_eventQueue) return MF_E_SHUTDOWN;
        return m_eventQueue->QueueEventParamVar(met, guidExtendedType, hrStatus, pvValue);
    }

    // IMFMediaSource
    HRESULT STDMETHODCALLTYPE GetCharacteristics(DWORD* pdwCharacteristics) override {
        if (!pdwCharacteristics) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown) return MF_E_SHUTDOWN;
        *pdwCharacteristics = MFMEDIASOURCE_IS_LIVE;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE CreatePresentationDescriptor(IMFPresentationDescriptor** ppPresentationDescriptor) override {
        if (!ppPresentationDescriptor) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_pd) return MF_E_SHUTDOWN;
        return m_pd->Clone(ppPresentationDescriptor);
    }

    HRESULT STDMETHODCALLTYPE Start(
        IMFPresentationDescriptor* pPresentationDescriptor,
        const GUID* pguidTimeFormat,
        const PROPVARIANT* pvarStartPosition
    ) override {
        if (!pPresentationDescriptor || !pvarStartPosition) return E_POINTER;
        if (pguidTimeFormat && *pguidTimeFormat != GUID_NULL) return MF_E_UNSUPPORTED_TIME_FORMAT;

        PhoneCamMfMediaStream* stream = nullptr;
        IMFMediaEventQueue* eq = nullptr;
        bool firstStart = false;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown || !m_stream || !m_eventQueue) return MF_E_SHUTDOWN;

            // Sync selected media type from caller's presentation descriptor if provided
            BOOL selected = FALSE;
            IMFStreamDescriptor* callerSd = nullptr;
            if (SUCCEEDED(pPresentationDescriptor->GetStreamDescriptorByIndex(0, &selected, &callerSd)) && callerSd) {
                IMFMediaTypeHandler* callerTh = nullptr;
                if (SUCCEEDED(callerSd->GetMediaTypeHandler(&callerTh)) && callerTh) {
                    IMFMediaType* callerMt = nullptr;
                    if (SUCCEEDED(callerTh->GetCurrentMediaType(&callerMt)) && callerMt) {
                        IMFStreamDescriptor* ourSd = nullptr;
                        if (SUCCEEDED(m_stream->GetStreamDescriptor(&ourSd)) && ourSd) {
                            IMFMediaTypeHandler* ourTh = nullptr;
                            if (SUCCEEDED(ourSd->GetMediaTypeHandler(&ourTh)) && ourTh) {
                                ourTh->SetCurrentMediaType(callerMt);
                                ourTh->Release();
                            }
                            ourSd->Release();
                        }
                        callerMt->Release();
                    }
                    callerTh->Release();
                }
                callerSd->Release();
            }

            firstStart = !m_hasStartedOnce;
            m_hasStartedOnce = true;
            stream = m_stream;
            stream->AddRef();
            eq = m_eventQueue;
            eq->AddRef();
        }

        eq->QueueEventParamUnk(
            firstStart ? MENewStream : MEUpdatedStream,
            GUID_NULL,
            S_OK,
            static_cast<IMFMediaStream2*>(stream)
        );

        PROPVARIANT pvStart;
        PropVariantInit(&pvStart);
        PropVariantCopy(&pvStart, pvarStartPosition);
        if (pvStart.vt == VT_EMPTY) {
            pvStart.vt = VT_I8;
            pvStart.hVal.QuadPart = MFGetSystemTime();
        }

        HRESULT hr = stream->StartStream(&pvStart, true);
        eq->QueueEventParamVar(MESourceStarted, GUID_NULL, hr, &pvStart);
        PropVariantClear(&pvStart);

        stream->Release();
        eq->Release();
        return hr;
    }

    HRESULT STDMETHODCALLTYPE Stop() override {
        PhoneCamMfMediaStream* stream = nullptr;
        IMFMediaEventQueue* eq = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return MF_E_SHUTDOWN;
            if (m_stream) { stream = m_stream; stream->AddRef(); }
            if (m_eventQueue) { eq = m_eventQueue; eq->AddRef(); }
        }
        if (stream) {
            stream->StopStream();
            stream->Release();
        }
        if (eq) {
            eq->QueueEventParamVar(MESourceStopped, GUID_NULL, S_OK, nullptr);
            eq->Release();
        }
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE Pause() override {
        PhoneCamMfMediaStream* stream = nullptr;
        IMFMediaEventQueue* eq = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return MF_E_SHUTDOWN;
            if (m_stream) { stream = m_stream; stream->AddRef(); }
            if (m_eventQueue) { eq = m_eventQueue; eq->AddRef(); }
        }
        if (stream) {
            stream->PauseStream();
            stream->Release();
        }
        if (eq) {
            eq->QueueEventParamVar(MESourcePaused, GUID_NULL, S_OK, nullptr);
            eq->Release();
        }
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE Shutdown() override {
        PhoneCamMfMediaStream* stream = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown) return S_OK;
            m_shutdown = true;
            if (m_eventQueue) {
                m_eventQueue->Shutdown();
                m_eventQueue->Release();
                m_eventQueue = nullptr;
            }
            if (m_stream) {
                stream = m_stream;
                stream->AddRef();
            }
        }
        if (stream) {
            stream->Shutdown();
            stream->Release();
        }
        return S_OK;
    }

    // IMFMediaSourceEx
    HRESULT STDMETHODCALLTYPE GetSourceAttributes(IMFAttributes** ppAttributes) override {
        if (!ppAttributes) return E_POINTER;
        std::lock_guard<std::mutex> lk(m_lock);
        if (m_shutdown || !m_attrs) return MF_E_SHUTDOWN;
        m_attrs->AddRef();
        *ppAttributes = m_attrs;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE GetStreamAttributes(DWORD dwStreamIdentifier, IMFAttributes** ppAttributes) override {
        if (!ppAttributes) return E_POINTER;
        if (dwStreamIdentifier != 0) return MF_E_INVALIDSTREAMNUMBER;
        PhoneCamMfMediaStream* stream = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown || !m_stream) return MF_E_SHUTDOWN;
            stream = m_stream;
            stream->AddRef();
        }
        HRESULT hr = stream->GetAttributesClone(ppAttributes);
        stream->Release();
        return hr;
    }

    HRESULT STDMETHODCALLTYPE SetD3DManager(IUnknown*) override {
        // Software/shared-memory virtual camera uses FrameServer's provided sample allocator
        return S_OK;
    }

    // IMFGetService
    HRESULT STDMETHODCALLTYPE GetService(REFGUID guidService, REFIID riid, LPVOID* ppvObject) override {
        if (!ppvObject) return E_POINTER;
        *ppvObject = nullptr;
        if (guidService == GUID_NULL) {
            return QueryInterface(riid, ppvObject);
        }
        return MF_E_UNSUPPORTED_SERVICE;
    }

    // IKsControl
    HRESULT STDMETHODCALLTYPE KsProperty(PKSPROPERTY, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }
    HRESULT STDMETHODCALLTYPE KsMethod(PKSMETHOD, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }
    HRESULT STDMETHODCALLTYPE KsEvent(PKSEVENT, ULONG, LPVOID, ULONG, ULONG* BytesReturned) override {
        if (BytesReturned) *BytesReturned = 0;
        return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
    }

    // IMFSampleAllocatorControl
    HRESULT STDMETHODCALLTYPE SetDefaultAllocator(DWORD dwOutputStreamID, IUnknown* pAllocator) override {
        if (dwOutputStreamID != 0) return MF_E_INVALIDSTREAMNUMBER;
        PhoneCamMfMediaStream* stream = nullptr;
        {
            std::lock_guard<std::mutex> lk(m_lock);
            if (m_shutdown || !m_stream) return MF_E_SHUTDOWN;
            stream = m_stream;
            stream->AddRef();
        }
        HRESULT hr = stream->SetAllocator(pAllocator);
        stream->Release();
        return hr;
    }

    HRESULT STDMETHODCALLTYPE GetAllocatorUsage(DWORD dwOutputStreamID, DWORD* pdwInputStreamID, MFSampleAllocatorUsage* peUsage) override {
        if (!pdwInputStreamID || !peUsage) return E_POINTER;
        if (dwOutputStreamID != 0) return MF_E_INVALIDSTREAMNUMBER;
        *pdwInputStreamID = 0;
        *peUsage = MFSampleAllocatorUsage_UsesProvidedAllocator;
        return S_OK;
    }

private:
    std::atomic<ULONG> m_ref{1};
    std::mutex m_lock;
    bool m_mfStarted = false;
    bool m_shutdown = false;
    bool m_hasStartedOnce = false;
    IMFMediaEventQueue* m_eventQueue = nullptr;
    IMFAttributes* m_attrs = nullptr;
    IMFPresentationDescriptor* m_pd = nullptr;
    PhoneCamMfMediaStream* m_stream = nullptr;
};

inline HRESULT STDMETHODCALLTYPE PhoneCamMfMediaStream::GetMediaSource(IMFMediaSource** ppMediaSource) {
    if (!ppMediaSource) return E_POINTER;
    std::lock_guard<std::mutex> lk(m_lock);
    if (m_shutdown || !m_source) return MF_E_SHUTDOWN;
    return m_source->QueryInterface(IID_PPV_ARGS(ppMediaSource));
}

#endif // _WIN64
