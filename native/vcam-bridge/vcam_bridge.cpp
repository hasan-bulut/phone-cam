#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <atomic>

static std::atomic<bool> g_running{true};

static BOOL WINAPI ConsoleCtrlHandler(DWORD ctrlType) {
    if (ctrlType == CTRL_C_EVENT || ctrlType == CTRL_BREAK_EVENT || ctrlType == CTRL_CLOSE_EVENT) {
        g_running = false;
        return TRUE;
    }
    return FALSE;
}

static bool readExact(void* dst, size_t totalBytes) {
    uint8_t* ptr = static_cast<uint8_t*>(dst);
    size_t remaining = totalBytes;
    while (remaining > 0 && g_running) {
        size_t got = std::fread(ptr, 1, remaining, stdin);
        if (got == 0) {
            return false;
        }
        ptr += got;
        remaining -= got;
    }
    return remaining == 0;
}

// ============================================================================
// Backend 1: OBS Virtual Camera (OBSVirtualCamVideo shared memory queue, NV12)
// Exact binary layout matching obs-studio/plugins/win-dshow/shared-memory-queue.c
// ============================================================================
static constexpr uint32_t OBS_QUEUE_STATE_INVALID  = 0;
static constexpr uint32_t OBS_QUEUE_STATE_STARTING = 1;
static constexpr uint32_t OBS_QUEUE_STATE_READY    = 2;
static constexpr uint32_t OBS_QUEUE_STATE_STOPPING = 3;
static constexpr size_t   OBS_FRAME_HEADER_SIZE    = 32;

struct ObsQueueHeader {
    volatile uint32_t write_idx;
    volatile uint32_t read_idx;
    volatile uint32_t state;
    uint32_t offsets[3];
    uint32_t type;       // 0 = video
    uint32_t cx;
    uint32_t cy;
    uint64_t interval;   // 100ns units
    uint32_t reserved[8];
};

static size_t alignSize(size_t size, size_t align) {
    return (size + (align - 1)) & ~(align - 1);
}

static int runObsBackend(uint32_t width, uint32_t height, uint32_t fps) {
    const size_t frameBytes = static_cast<size_t>(width) * height * 3 / 2; // NV12
    const size_t headerSize = alignSize(sizeof(ObsQueueHeader), 32);
    const size_t slotSize   = alignSize(OBS_FRAME_HEADER_SIZE + frameBytes, 32);
    const size_t totalSize  = headerSize + slotSize * 3;

    HANDLE hMap = CreateFileMappingW(
        INVALID_HANDLE_VALUE,
        nullptr,
        PAGE_READWRITE,
        static_cast<DWORD>((totalSize >> 32) & 0xFFFFFFFFULL),
        static_cast<DWORD>(totalSize & 0xFFFFFFFFULL),
        L"OBSVirtualCamVideo"
    );
    if (!hMap) {
        std::fprintf(stderr, "Failed to create OBSVirtualCamVideo file mapping (err=%lu)\n", GetLastError());
        return 2;
    }

    uint8_t* base = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalSize));
    if (!base) {
        std::fprintf(stderr, "Failed to map OBSVirtualCamVideo view (err=%lu)\n", GetLastError());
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
    hdr->write_idx  = 0;
    hdr->read_idx   = 0;

    std::vector<uint8_t> frameBuf(frameBytes);

    LARGE_INTEGER freq, t0;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);

    while (g_running) {
        if (!readExact(frameBuf.data(), frameBytes)) {
            break;
        }

        LARGE_INTEGER now;
        QueryPerformanceCounter(&now);
        uint64_t ts100ns = static_cast<uint64_t>((now.QuadPart - t0.QuadPart) * 10000000ULL / freq.QuadPart);

        uint32_t nextIdx = hdr->write_idx + 1;
        uint32_t slot = nextIdx % 3;
        uint8_t* slotPtr = base + hdr->offsets[slot];

        // Write 64-bit timestamp in frame header, followed by NV12 pixels at +32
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
// Backend 2: UnityCapture DirectShow Virtual Camera (no OBS required, RGBA)
// ============================================================================
struct UnitySharedMemHeader {
    uint32_t maxSize;
    int32_t  width;
    int32_t  height;
    int32_t  stride;
    int32_t  format;      // 0 = UINT8 RGBA
    int32_t  resizeMode;  // 1 = Linear
    int32_t  mirrorMode;  // 0 = Disabled
    int32_t  timeout;
    uint8_t  data[1];
};

static int runUnityBackend(uint32_t width, uint32_t height) {
    const size_t frameBytes = static_cast<size_t>(width) * height * 4; // RGBA
    const size_t totalSize  = sizeof(UnitySharedMemHeader) + frameBytes;

    HANDLE hMutex = CreateMutexW(nullptr, FALSE, L"UnityCapture_Mutant_0");
    HANDLE hEvent = CreateEventW(nullptr, FALSE, FALSE, L"UnityCapture_Event_0");
    HANDLE hMap   = CreateFileMappingW(
        INVALID_HANDLE_VALUE,
        nullptr,
        PAGE_READWRITE,
        0,
        static_cast<DWORD>(totalSize),
        L"UnityCapture_SharedMemory_0"
    );

    if (!hMutex || !hEvent || !hMap) {
        std::fprintf(stderr, "Failed to initialize UnityCapture IPC objects (err=%lu)\n", GetLastError());
        if (hMap) CloseHandle(hMap);
        if (hEvent) CloseHandle(hEvent);
        if (hMutex) CloseHandle(hMutex);
        return 4;
    }

    auto* shm = static_cast<UnitySharedMemHeader*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalSize));
    if (!shm) {
        std::fprintf(stderr, "Failed to map UnityCapture shared memory (err=%lu)\n", GetLastError());
        CloseHandle(hMap);
        CloseHandle(hEvent);
        CloseHandle(hMutex);
        return 5;
    }

    std::vector<uint8_t> frameBuf(frameBytes);

    while (g_running) {
        if (!readExact(frameBuf.data(), frameBytes)) {
            break;
        }

        DWORD waitRes = WaitForSingleObject(hMutex, 50);
        if (waitRes == WAIT_OBJECT_0 || waitRes == WAIT_ABANDONED) {
            shm->maxSize    = static_cast<uint32_t>(frameBytes);
            shm->width      = static_cast<int32_t>(width);
            shm->height     = static_cast<int32_t>(height);
            shm->stride     = static_cast<int32_t>(width * 4);
            shm->format     = 0;
            shm->resizeMode = 1;
            shm->mirrorMode = 0;
            shm->timeout    = 1000;
            std::memcpy(shm->data, frameBuf.data(), frameBytes);
            ReleaseMutex(hMutex);
            SetEvent(hEvent);
        }
    }

    UnmapViewOfFile(shm);
    CloseHandle(hMap);
    CloseHandle(hEvent);
    CloseHandle(hMutex);
    return 0;
}

int main(int argc, char** argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);

    std::string backend = "obs";
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 30;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--backend" && i + 1 < argc) backend = argv[++i];
        else if (arg == "--width" && i + 1 < argc) width = static_cast<uint32_t>(std::atoi(argv[++i]));
        else if (arg == "--height" && i + 1 < argc) height = static_cast<uint32_t>(std::atoi(argv[++i]));
        else if (arg == "--fps" && i + 1 < argc) fps = static_cast<uint32_t>(std::atoi(argv[++i]));
    }

    if (width < 64 || height < 64 || width > 7680 || height > 4320) {
        std::fprintf(stderr, "Invalid dimensions: %ux%u\n", width, height);
        return 1;
    }

    if (backend == "unity") {
        return runUnityBackend(width, height);
    }
    return runObsBackend(width, height, fps);
}
