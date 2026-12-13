#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "phonecam_shm.h"

static std::atomic<bool> g_running{true};

static BOOL WINAPI ConsoleCtrlHandler(DWORD ctrlType) {
    if (ctrlType == CTRL_C_EVENT || ctrlType == CTRL_BREAK_EVENT || ctrlType == CTRL_CLOSE_EVENT) {
        g_running = false;
        return TRUE;
    }
    return FALSE;
}

static bool readExactHandle(HANDLE hIn, void* dst, size_t totalBytes) {
    uint8_t* ptr = static_cast<uint8_t*>(dst);
    size_t remaining = totalBytes;
    while (remaining > 0 && g_running) {
        DWORD toRead = static_cast<DWORD>(std::min<size_t>(remaining, 1024 * 1024));
        DWORD got = 0;
        if (!ReadFile(hIn, ptr, toRead, &got, nullptr) || got == 0) {
            return false;
        }
        ptr += got;
        remaining -= got;
    }
    return remaining == 0;
}

static size_t alignSize(size_t size, size_t align) {
    return (size + (align - 1)) & ~(align - 1);
}

static uint64_t elapsed100ns(LONGLONG deltaTicks, LONGLONG freq) {
    if (deltaTicks <= 0 || freq <= 0) return 0;
    const uint64_t d = static_cast<uint64_t>(deltaTicks);
    const uint64_t f = static_cast<uint64_t>(freq);
    return (d / f) * 10000000ULL + ((d % f) * 10000000ULL) / f;
}

static std::string quoteWinArg(const std::string& s) {
    if (s.empty()) return "\"\"";
    bool needQuotes = false;
    for (char c : s) {
        if (c == ' ' || c == '\t' || c == '"') {
            needQuotes = true;
            break;
        }
    }
    if (!needQuotes) return s;
    std::string out = "\"";
    for (char c : s) {
        if (c == '"') out += "\\\"";
        else out += c;
    }
    out += "\"";
    return out;
}

struct FfmpegChild {
    HANDLE hPipeRead = nullptr;
    HANDLE hProc = nullptr;
    HANDLE hJob = nullptr;

    void close() {
        if (hPipeRead) { CloseHandle(hPipeRead); hPipeRead = nullptr; }
        if (hProc) {
            if (WaitForSingleObject(hProc, 300) != WAIT_OBJECT_0) {
                TerminateProcess(hProc, 0);
            }
            CloseHandle(hProc);
            hProc = nullptr;
        }
        if (hJob) { CloseHandle(hJob); hJob = nullptr; }
    }

    ~FfmpegChild() { close(); }
};

// Spawns FFmpeg directly with a native 8 MB Windows kernel pipe so uncompressed
// raw video (248–995 MB/s at 1080p60/4K60) NEVER touches Node.js/Electron JS streams!
static bool spawnFfmpegDecoder(
    const std::string& ffmpegPath,
    const std::string& codec,
    const std::string& vf,
    const std::string& pixFmt,
    FfmpegChild& out
) {
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    sa.lpSecurityDescriptor = nullptr;

    HANDLE hPipeRead = nullptr;
    HANDLE hPipeWrite = nullptr;
    // 8 MB kernel pipe buffer prevents any frame stall between FFmpeg decode and SHM copy
    if (!CreatePipe(&hPipeRead, &hPipeWrite, &sa, 8 * 1024 * 1024)) {
        std::fprintf(stderr, "Failed to create FFmpeg stdout pipe (err=%lu)\n", GetLastError());
        return false;
    }
    // Only the write end is inherited by FFmpeg; read end stays private to vcam-bridge
    SetHandleInformation(hPipeRead, HANDLE_FLAG_INHERIT, 0);

    // Ensure stdin and stderr handles are inheritable for FFmpeg
    HANDLE hStdIn = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE hStdErr = GetStdHandle(STD_ERROR_HANDLE);
    if (hStdIn && hStdIn != INVALID_HANDLE_VALUE) {
        SetHandleInformation(hStdIn, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }
    if (hStdErr && hStdErr != INVALID_HANDLE_VALUE) {
        SetHandleInformation(hStdErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }

    // Create a Job Object so FFmpeg is guaranteed to die if vcam-bridge exits or crashes
    HANDLE hJob = CreateJobObjectW(nullptr, nullptr);
    if (hJob) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    std::vector<std::string> args = {
        ffmpegPath,
        "-hide_banner",
        "-loglevel", "error",
        "-flags", "low_delay",
        "-probesize", "32768",
        "-analyzeduration", "0",
        "-fpsprobesize", "0",
        "-thread_type", "slice",
        "-threads", "4",
        "-f", (codec == "hevc" ? "hevc" : "h264"),
        "-i", "pipe:0",
    };
    if (!vf.empty()) {
        args.push_back("-vf");
        args.push_back(vf);
    }
    args.push_back("-fps_mode");
    args.push_back("passthrough");
    args.push_back("-flush_packets");
    args.push_back("1");
    args.push_back("-f");
    args.push_back("rawvideo");
    args.push_back("-pix_fmt");
    args.push_back(pixFmt);
    args.push_back("pipe:1");

    std::string cmdLine;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i > 0) cmdLine += ' ';
        cmdLine += quoteWinArg(args[i]);
    }
    std::vector<char> cmdBuf(cmdLine.begin(), cmdLine.end());
    cmdBuf.push_back('\0');

    STARTUPINFOA si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = hStdIn;
    si.hStdOutput = hPipeWrite;
    si.hStdError = hStdErr;

    PROCESS_INFORMATION pi{};
    BOOL ok = CreateProcessA(
        nullptr,
        cmdBuf.data(),
        nullptr,
        nullptr,
        TRUE, // inherit stdin, pipe write, stderr
        CREATE_NO_WINDOW,
        nullptr,
        nullptr,
        &si,
        &pi
    );

    // Close our copy of write end immediately so ReadFile sees EOF if FFmpeg exits!
    CloseHandle(hPipeWrite);

    if (!ok) {
        std::fprintf(stderr, "Failed to launch FFmpeg (%s), err=%lu\n", ffmpegPath.c_str(), GetLastError());
        CloseHandle(hPipeRead);
        if (hJob) CloseHandle(hJob);
        return false;
    }

    if (hJob) {
        AssignProcessToJobObject(hJob, pi.hProcess);
    }
    CloseHandle(pi.hThread);

    out.hPipeRead = hPipeRead;
    out.hProc = pi.hProcess;
    out.hJob = hJob;
    return true;
}

// ============================================================================
// Backend 0 (Default / Standalone): Native PhoneCam Camera (PhoneCamVideoShm_v1, YUY2)
// Fixed-capacity 3-slot 4K mapping so resolution changes NEVER fail MapViewOfFile!
// ============================================================================
static int runPhoneCamVideoBackend(HANDLE hIn, uint32_t width, uint32_t height, uint32_t fps) {
    width  &= ~1U;
    height &= ~1U;
    if (width < 64 || height < 64 || width > PHONECAM_VIDEO_MAX_W || height > PHONECAM_VIDEO_MAX_H) {
        std::fprintf(stderr, "Invalid YUY2 dimensions: %ux%u\n", width, height);
        return 1;
    }

    const size_t frameBytes = static_cast<size_t>(width) * height * 2; // YUY2
    const size_t totalSize  = PHONECAM_VIDEO_SHM_TOTAL_BYTES;

    HANDLE hMap = CreateFileMappingW(
        INVALID_HANDLE_VALUE,
        nullptr,
        PAGE_READWRITE,
        static_cast<DWORD>((totalSize >> 32) & 0xFFFFFFFFULL),
        static_cast<DWORD>(totalSize & 0xFFFFFFFFULL),
        PHONECAM_VIDEO_SHM_NAME
    );
    if (!hMap) {
        std::fprintf(stderr, "Failed to create PhoneCamVideoShm mapping (err=%lu)\n", GetLastError());
        return 2;
    }

    uint8_t* base = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalSize));
    if (!base) {
        std::fprintf(stderr, "Failed to map PhoneCamVideoShm view (err=%lu)\n", GetLastError());
        CloseHandle(hMap);
        return 3;
    }

    auto* hdr = reinterpret_cast<PhoneCamVideoShmHeader*>(base);
    hdr->state = 0;
    MemoryBarrier();

    hdr->magic             = PHONECAM_VIDEO_MAGIC;
    hdr->writeSeq          = 0;
    hdr->activeSlot        = 0;
    hdr->width             = width;
    hdr->height            = height;
    hdr->fps               = fps > 0 ? fps : 30;
    hdr->strideBytes       = width * 2;
    hdr->slotCapacityBytes = PHONECAM_VIDEO_SLOT_MAX_BYTES;
    for (uint32_t i = 0; i < PHONECAM_VIDEO_SLOTS; ++i) {
        hdr->slotOffsets[i] = static_cast<uint32_t>(
            PHONECAM_VIDEO_HEADER_ALIGNED + static_cast<size_t>(PHONECAM_VIDEO_SLOT_MAX_BYTES) * i
        );
    }
    MemoryBarrier();

    std::vector<uint8_t> frameBuf(frameBytes);

    while (g_running) {
        if (!readExactHandle(hIn, frameBuf.data(), frameBytes)) {
            break;
        }
        const uint32_t nextSeq  = hdr->writeSeq + 1;
        const uint32_t nextSlot = nextSeq % PHONECAM_VIDEO_SLOTS;
        std::memcpy(base + hdr->slotOffsets[nextSlot], frameBuf.data(), frameBytes);

        MemoryBarrier();
        hdr->width           = width;
        hdr->height          = height;
        hdr->fps             = fps > 0 ? fps : 30;
        hdr->strideBytes     = width * 2;
        hdr->lastFrameTickMs = GetTickCount64();
        hdr->activeSlot      = nextSlot;
        hdr->writeSeq        = nextSeq;
        hdr->state           = 1;
        MemoryBarrier();
    }

    hdr->state = 0;
    MemoryBarrier();
    UnmapViewOfFile(base);
    CloseHandle(hMap);
    return 0;
}

// ============================================================================
// Standalone Audio Shared Memory Writer (PhoneCamAudioShm_v1)
// Reads framed audio chunks from stdin: [uint8 channels (1|2)] [uint32 byteLen] [s16le PCM]
// Stores normalized 48 kHz Stereo s16le in ring buffer for PhoneCamDevices64.dll
// ============================================================================
static int runPhoneCamAudioMode(HANDLE hIn) {
    HANDLE hMap = CreateFileMappingW(
        INVALID_HANDLE_VALUE,
        nullptr,
        PAGE_READWRITE,
        0,
        static_cast<DWORD>(sizeof(PhoneCamAudioShmHeader)),
        PHONECAM_AUDIO_SHM_NAME
    );
    if (!hMap) {
        std::fprintf(stderr, "Failed to create PhoneCamAudioShm mapping (err=%lu)\n", GetLastError());
        return 7;
    }

    auto* shm = static_cast<PhoneCamAudioShmHeader*>(
        MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(PhoneCamAudioShmHeader))
    );
    if (!shm) {
        CloseHandle(hMap);
        return 8;
    }

    std::memset(shm, 0, sizeof(PhoneCamAudioShmHeader));
    shm->magic             = PHONECAM_AUDIO_MAGIC;
    shm->state             = 1;
    shm->sampleRate        = 48000;
    shm->channels          = 2;
    shm->ringCapacityBytes = PHONECAM_AUDIO_RING_BYTES;
    shm->writePosBytes     = 0;

    std::vector<uint8_t> inBuf;
    std::vector<uint8_t> stereoBuf;
    uint8_t hdrBytes[5];

    while (g_running) {
        if (!readExactHandle(hIn, hdrBytes, 5)) break;
        const uint8_t ch = hdrBytes[0];
        uint32_t len = 0;
        std::memcpy(&len, hdrBytes + 1, 4);
        if (len == 0 || len > 512 * 1024) continue;

        inBuf.resize(len);
        if (!readExactHandle(hIn, inBuf.data(), len)) break;

        const uint8_t* writePtr = inBuf.data();
        size_t writeLen = len;

        if (ch == 1) {
            const size_t samples = len / 2;
            stereoBuf.resize(samples * 4);
            const auto* src16 = reinterpret_cast<const int16_t*>(inBuf.data());
            auto* dst16 = reinterpret_cast<int16_t*>(stereoBuf.data());
            for (size_t i = 0; i < samples; ++i) {
                dst16[i * 2]     = src16[i];
                dst16[i * 2 + 1] = src16[i];
            }
            writePtr = stereoBuf.data();
            writeLen = samples * 4;
        }

        const uint32_t cap = shm->ringCapacityBytes;
        size_t pos = static_cast<size_t>(shm->writePosBytes % cap);
        size_t remaining = writeLen;
        size_t srcOff = 0;
        while (remaining > 0) {
            size_t chunk = std::min(remaining, static_cast<size_t>(cap) - pos);
            std::memcpy(shm->ring + pos, writePtr + srcOff, chunk);
            srcOff += chunk;
            remaining -= chunk;
            pos = (pos + chunk) % cap;
        }

        MemoryBarrier();
        shm->lastPacketTickMs = GetTickCount64();
        shm->writePosBytes   += writeLen;
        shm->state            = 1;
        MemoryBarrier();
    }

    shm->state = 0;
    MemoryBarrier();
    UnmapViewOfFile(shm);
    CloseHandle(hMap);
    return 0;
}

// ============================================================================
// Backend 1 (Optional): OBS Virtual Camera (OBSVirtualCamVideo, NV12)
// ============================================================================
static constexpr uint32_t OBS_QUEUE_STATE_STARTING = 1;
static constexpr uint32_t OBS_QUEUE_STATE_READY    = 2;
static constexpr uint32_t OBS_QUEUE_STATE_STOPPING = 3;
static constexpr size_t   OBS_FRAME_HEADER_SIZE    = 32;

struct ObsQueueHeader {
    volatile uint32_t write_idx;
    volatile uint32_t read_idx;
    volatile uint32_t state;
    uint32_t offsets[3];
    uint32_t type;
    uint32_t cx;
    uint32_t cy;
    uint64_t interval;
    uint32_t reserved[8];
};

static int runObsBackend(HANDLE hIn, uint32_t width, uint32_t height, uint32_t fps) {
    width  &= ~1U;
    height &= ~1U;
    if (width < 64 || height < 64) {
        std::fprintf(stderr, "Invalid NV12 dimensions: %ux%u\n", width, height);
        return 1;
    }

    HANDLE hExisting = OpenFileMappingW(FILE_MAP_READ, FALSE, L"OBSVirtualCamVideo");
    if (hExisting) {
        CloseHandle(hExisting);
        std::fprintf(stderr, "OBS Virtual Camera is already in use by OBS Studio or another application.\n");
        return 6;
    }

    const size_t frameBytes = static_cast<size_t>(width) * height * 3 / 2;
    const size_t headerSize = alignSize(sizeof(ObsQueueHeader), 32);
    const size_t slotSize   = alignSize(OBS_FRAME_HEADER_SIZE + frameBytes, 32);
    const size_t totalSize  = headerSize + slotSize * 3;

    HANDLE hMap = CreateFileMappingW(
        INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE,
        static_cast<DWORD>((totalSize >> 32) & 0xFFFFFFFFULL),
        static_cast<DWORD>(totalSize & 0xFFFFFFFFULL),
        L"OBSVirtualCamVideo"
    );
    if (!hMap) {
        std::fprintf(stderr, "Failed to create OBSVirtualCamVideo mapping (err=%lu)\n", GetLastError());
        return 2;
    }

    uint8_t* base = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalSize));
    if (!base) {
        CloseHandle(hMap);
        return 3;
    }

    auto* hdr = reinterpret_cast<ObsQueueHeader*>(base);
    std::memset(hdr, 0, sizeof(ObsQueueHeader));
    hdr->state      = OBS_QUEUE_STATE_STARTING;
    hdr->type       = 0;
    hdr->cx         = width;
    hdr->cy         = height;
    hdr->interval   = 10000000ULL / (fps > 0 ? fps : 30);
    hdr->offsets[0] = static_cast<uint32_t>(headerSize);
    hdr->offsets[1] = static_cast<uint32_t>(headerSize + slotSize);
    hdr->offsets[2] = static_cast<uint32_t>(headerSize + slotSize * 2);

    std::vector<uint8_t> frameBuf(frameBytes);
    LARGE_INTEGER freq, t0;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);

    while (g_running) {
        if (!readExactHandle(hIn, frameBuf.data(), frameBytes)) break;
        LARGE_INTEGER now;
        QueryPerformanceCounter(&now);
        const uint64_t ts100ns = elapsed100ns(now.QuadPart - t0.QuadPart, freq.QuadPart);

        const uint32_t nextIdx = hdr->write_idx + 1;
        const uint32_t slot    = nextIdx % 3;
        uint8_t* slotPtr       = base + hdr->offsets[slot];

        *reinterpret_cast<uint64_t*>(slotPtr) = ts100ns;
        std::memcpy(slotPtr + OBS_FRAME_HEADER_SIZE, frameBuf.data(), frameBytes);

        MemoryBarrier();
        hdr->write_idx = nextIdx;
        hdr->read_idx  = nextIdx;
        hdr->state     = OBS_QUEUE_STATE_READY;
        MemoryBarrier();
    }

    hdr->state = OBS_QUEUE_STATE_STOPPING;
    MemoryBarrier();
    UnmapViewOfFile(base);
    CloseHandle(hMap);
    return 0;
}

// ============================================================================
// Backend 2 (Optional): UnityCapture DirectShow Virtual Camera (RGBA)
// ============================================================================
struct UnitySharedMemHeader {
    DWORD    maxSize;
    int32_t  width;
    int32_t  height;
    int32_t  stride;
    int32_t  format;
    int32_t  resizemode;
    int32_t  mirrormode;
    int32_t  timeout;
    uint8_t  data[1];
};

class UnitySender {
public:
    ~UnitySender() { close(); }

    bool ensureOpen() {
        if (m_shm) return true;
        if (!m_mutex) {
            m_mutex = OpenMutexA(SYNCHRONIZE, FALSE, "UnityCapture_Mutx");
            if (!m_mutex) return false;
        }
        DWORD waitRes = WaitForSingleObject(m_mutex, 50);
        if (waitRes != WAIT_OBJECT_0 && waitRes != WAIT_ABANDONED) return false;
        if (!m_wantEvent) m_wantEvent = CreateEventA(nullptr, FALSE, FALSE, "UnityCapture_Want");
        if (!m_sentEvent) m_sentEvent = OpenEventA(EVENT_MODIFY_STATE, FALSE, "UnityCapture_Sent");
        if (!m_map)       m_map       = OpenFileMappingA(FILE_MAP_WRITE, FALSE, "UnityCapture_Data");
        if (m_wantEvent && m_sentEvent && m_map) {
            m_shm = static_cast<UnitySharedMemHeader*>(MapViewOfFile(m_map, FILE_MAP_WRITE, 0, 0, 0));
        }
        ReleaseMutex(m_mutex);
        return m_shm != nullptr;
    }

    void sendFrameTopDownRgba(uint32_t width, uint32_t height, const uint8_t* rgbaTopDown) {
        if (!ensureOpen()) return;
        const size_t rowBytes   = static_cast<size_t>(width) * 4;
        const size_t frameBytes = rowBytes * height;
        if (m_shm->maxSize < frameBytes) return;

        DWORD waitRes = WaitForSingleObject(m_mutex, 50);
        if (waitRes == WAIT_OBJECT_0 || waitRes == WAIT_ABANDONED) {
            m_shm->width      = static_cast<int32_t>(width);
            m_shm->height     = static_cast<int32_t>(height);
            m_shm->stride     = static_cast<int32_t>(width);
            m_shm->format     = 0;
            m_shm->resizemode = 1;
            m_shm->mirrormode = 0;
            m_shm->timeout    = 1000;
            for (uint32_t y = 0; y < height; ++y) {
                const uint8_t* srcRow = rgbaTopDown + static_cast<size_t>(height - 1 - y) * rowBytes;
                uint8_t* dstRow       = m_shm->data + static_cast<size_t>(y) * rowBytes;
                std::memcpy(dstRow, srcRow, rowBytes);
            }
            ReleaseMutex(m_mutex);
            SetEvent(m_sentEvent);
        }
    }

    void close() {
        if (m_shm)       { UnmapViewOfFile(m_shm);    m_shm = nullptr; }
        if (m_map)       { CloseHandle(m_map);        m_map = nullptr; }
        if (m_sentEvent) { CloseHandle(m_sentEvent);  m_sentEvent = nullptr; }
        if (m_wantEvent) { CloseHandle(m_wantEvent);  m_wantEvent = nullptr; }
        if (m_mutex)     { CloseHandle(m_mutex);      m_mutex = nullptr; }
    }

private:
    HANDLE m_mutex = nullptr;
    HANDLE m_wantEvent = nullptr;
    HANDLE m_sentEvent = nullptr;
    HANDLE m_map = nullptr;
    UnitySharedMemHeader* m_shm = nullptr;
};

static int runUnityBackend(HANDLE hIn, uint32_t width, uint32_t height) {
    const size_t frameBytes = static_cast<size_t>(width) * height * 4;
    std::vector<uint8_t> frameBuf(frameBytes);
    UnitySender sender;
    while (g_running) {
        if (!readExactHandle(hIn, frameBuf.data(), frameBytes)) break;
        sender.sendFrameTopDownRgba(width, height, frameBuf.data());
    }
    return 0;
}

int main(int argc, char** argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);

    std::string mode = "video";
    std::string backend = "phonecam";
    std::string ffmpegPath;
    std::string codec = "h264";
    std::string vf;
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 30;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--mode" && i + 1 < argc) mode = argv[++i];
        else if (arg == "--backend" && i + 1 < argc) backend = argv[++i];
        else if (arg == "--ffmpeg" && i + 1 < argc) ffmpegPath = argv[++i];
        else if (arg == "--codec" && i + 1 < argc) codec = argv[++i];
        else if (arg == "--vf" && i + 1 < argc) vf = argv[++i];
        else if (arg == "--width" && i + 1 < argc) width = static_cast<uint32_t>(std::atoi(argv[++i]));
        else if (arg == "--height" && i + 1 < argc) height = static_cast<uint32_t>(std::atoi(argv[++i]));
        else if (arg == "--fps" && i + 1 < argc) fps = static_cast<uint32_t>(std::atoi(argv[++i]));
    }

    HANDLE hStdIn = GetStdHandle(STD_INPUT_HANDLE);
    if (mode == "audio") {
        return runPhoneCamAudioMode(hStdIn);
    }

    if (width < 64 || height < 64 || width > 7680 || height > 4320) {
        std::fprintf(stderr, "Invalid dimensions: %ux%u\n", width, height);
        return 1;
    }

    const std::string pixFmt = (backend == "obs") ? "nv12" : (backend == "unity") ? "rgba" : "yuyv422";

    FfmpegChild ffChild;
    HANDLE hFrameIn = hStdIn;
    if (!ffmpegPath.empty()) {
        if (!spawnFfmpegDecoder(ffmpegPath, codec, vf, pixFmt, ffChild)) {
            return 9;
        }
        hFrameIn = ffChild.hPipeRead;
    }

    int rc = 0;
    if (backend == "obs") {
        rc = runObsBackend(hFrameIn, width, height, fps);
    } else if (backend == "unity") {
        rc = runUnityBackend(hFrameIn, width, height);
    } else {
        rc = runPhoneCamVideoBackend(hFrameIn, width, height, fps);
    }
    ffChild.close();
    return rc;
}
