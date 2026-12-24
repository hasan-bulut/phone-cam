#pragma once
#include <cstdint>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <sddl.h>
#endif

// Shared memory layout between PhoneCam Desktop (vcam-bridge.exe)
// and standalone Windows drivers (PhoneCamDevices64.dll / PhoneCamDevices32.dll,
// including Windows 11 Camera FrameServer svchost.exe in Session 0).

static constexpr uint32_t PHONECAM_VIDEO_MAGIC = 0x50435631; // 'PCV1'
static constexpr uint32_t PHONECAM_VIDEO_SLOTS = 3;
static constexpr uint32_t PHONECAM_VIDEO_MAX_W = 3840;
static constexpr uint32_t PHONECAM_VIDEO_MAX_H = 2160;
// YUY2 is 2 bytes per pixel: 3840 * 2160 * 2 = 16,588,800 bytes per slot (~49.8 MB total for 3 slots)
static constexpr uint32_t PHONECAM_VIDEO_SLOT_MAX_BYTES = PHONECAM_VIDEO_MAX_W * PHONECAM_VIDEO_MAX_H * 2;
static constexpr size_t   PHONECAM_VIDEO_HEADER_ALIGNED = 256;
static constexpr size_t   PHONECAM_VIDEO_SHM_TOTAL_BYTES =
    PHONECAM_VIDEO_HEADER_ALIGNED + static_cast<size_t>(PHONECAM_VIDEO_SLOT_MAX_BYTES) * PHONECAM_VIDEO_SLOTS;

static constexpr const wchar_t* PHONECAM_VIDEO_SHM_NAME = L"PhoneCamVideoShm_v1";
static constexpr const wchar_t* PHONECAM_VIDEO_SHM_FILE_ENV = L"%ProgramData%\\PhoneCam\\PhoneCamVideoShm_v1.bin";

#pragma pack(push, 8)
struct PhoneCamVideoShmHeader {
    uint32_t magic;
    volatile uint32_t state;          // 0 = inactive/standby, 1 = streaming
    volatile uint32_t writeSeq;       // increments every frame
    volatile uint32_t activeSlot;     // 0..2 index of latest complete slot
    uint32_t width;                   // active frame width (even)
    uint32_t height;                  // active frame height (even)
    uint32_t fps;                     // target fps (e.g. 30 or 60)
    uint32_t strideBytes;             // width * 2 (YUY2)
    uint64_t lastFrameTickMs;         // GetTickCount64() of last written frame
    uint32_t slotOffsets[PHONECAM_VIDEO_SLOTS];
    uint32_t slotCapacityBytes;
    uint32_t reserved[4];
};
#pragma pack(pop)

static_assert(sizeof(PhoneCamVideoShmHeader) == 72, "PhoneCamVideoShmHeader x86/x64 ABI mismatch");
static_assert(sizeof(PhoneCamVideoShmHeader) <= PHONECAM_VIDEO_HEADER_ALIGNED, "Header exceeds aligned size");

// Tear-free 64-bit tick reader safe on PAGE_READONLY mappings in both 32-bit and 64-bit DLLs
inline uint64_t PhoneCamReadTickMs(const volatile uint64_t* tickPtr) {
#if defined(_M_X64) || defined(__x86_64__) || defined(_M_ARM64)
    return *tickPtr;
#else
    const volatile uint32_t* words = reinterpret_cast<const volatile uint32_t*>(tickPtr);
    for (int attempt = 0; attempt < 4; ++attempt) {
        const uint32_t hi1 = words[1];
        MemoryBarrier();
        const uint32_t lo = words[0];
        MemoryBarrier();
        const uint32_t hi2 = words[1];
        if (hi1 == hi2) {
            return (static_cast<uint64_t>(hi1) << 32) | static_cast<uint64_t>(lo);
        }
    }
    const uint32_t lo = words[0];
    const uint32_t hi = words[1];
    return (static_cast<uint64_t>(hi) << 32) | static_cast<uint64_t>(lo);
#endif
}

#ifdef _WIN32
struct PhoneCamMappedShm {
    HANDLE hFile = INVALID_HANDLE_VALUE;
    HANDLE hMap  = nullptr;
    uint8_t* ptr = nullptr;

    void close() {
        if (ptr) {
            UnmapViewOfFile(ptr);
            ptr = nullptr;
        }
        if (hMap) {
            CloseHandle(hMap);
            hMap = nullptr;
        }
        if (hFile != INVALID_HANDLE_VALUE) {
            CloseHandle(hFile);
            hFile = INVALID_HANDLE_VALUE;
        }
    }
};

// Opens cross-session RAM-cached shared memory backed by %ProgramData%\PhoneCam\*.bin
// so Windows 11 Camera FrameServer (LOCAL SERVICE in Session 0) and UWP AppContainers
// (WhatsApp Desktop) can read frames written by non-elevated vcam-bridge.exe in Session 1,
// with automatic fallback to Local\ named file mapping when %ProgramData%\PhoneCam is absent.
inline bool PhoneCamOpenShmWriter(const wchar_t* fileEnvPath, const wchar_t* fallbackName, size_t totalBytes, PhoneCamMappedShm& out) {
    out.close();

    wchar_t filePath[MAX_PATH]{};
    DWORD expLen = ExpandEnvironmentStringsW(fileEnvPath, filePath, MAX_PATH);
    if (expLen > 0 && expLen < MAX_PATH) {
        // Ensure directory exists if writable
        wchar_t dirPath[MAX_PATH]{};
        lstrcpynW(dirPath, filePath, MAX_PATH);
        for (int i = lstrlenW(dirPath) - 1; i >= 0; --i) {
            if (dirPath[i] == L'\\' || dirPath[i] == L'/') {
                dirPath[i] = L'\0';
                break;
            }
        }
        CreateDirectoryW(dirPath, nullptr);

        // Permissive DACL: SYSTEM/Admins full, Authenticated Users RW, LOCAL SERVICE & ALL APPLICATION PACKAGES Read
        PSECURITY_DESCRIPTOR pSD = nullptr;
        SECURITY_ATTRIBUTES sa{};
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = FALSE;
        if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;AU)(A;;GR;;;LS)(A;;GR;;;AC)",
                SDDL_REVISION_1, &pSD, nullptr)) {
            sa.lpSecurityDescriptor = pSD;
        }

        HANDLE hFile = CreateFileW(
            filePath,
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            pSD ? &sa : nullptr,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_TEMPORARY,
            nullptr
        );
        if (pSD) LocalFree(pSD);

        if (hFile != INVALID_HANDLE_VALUE) {
            LARGE_INTEGER curSize{};
            if (!GetFileSizeEx(hFile, &curSize) || static_cast<uint64_t>(curSize.QuadPart) < totalBytes) {
                LARGE_INTEGER reqSize{};
                reqSize.QuadPart = static_cast<LONGLONG>(totalBytes);
                if (SetFilePointerEx(hFile, reqSize, nullptr, FILE_BEGIN)) {
                    SetEndOfFile(hFile);
                }
            }
            HANDLE hMap = CreateFileMappingW(
                hFile,
                nullptr,
                PAGE_READWRITE,
                static_cast<DWORD>((static_cast<uint64_t>(totalBytes) >> 32) & 0xFFFFFFFFULL),
                static_cast<DWORD>(static_cast<uint64_t>(totalBytes) & 0xFFFFFFFFULL),
                fallbackName
            );
            if (!hMap) {
                hMap = CreateFileMappingW(
                    hFile,
                    nullptr,
                    PAGE_READWRITE,
                    static_cast<DWORD>((static_cast<uint64_t>(totalBytes) >> 32) & 0xFFFFFFFFULL),
                    static_cast<DWORD>(static_cast<uint64_t>(totalBytes) & 0xFFFFFFFFULL),
                    nullptr
                );
            }
            if (hMap) {
                uint8_t* ptr = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalBytes));
                if (ptr) {
                    out.hFile = hFile;
                    out.hMap  = hMap;
                    out.ptr   = ptr;
                    return true;
                }
                CloseHandle(hMap);
            }
            CloseHandle(hFile);
        }
    }

    // Fallback: session-local named mapping
    HANDLE hMap = CreateFileMappingW(
        INVALID_HANDLE_VALUE,
        nullptr,
        PAGE_READWRITE,
        static_cast<DWORD>((static_cast<uint64_t>(totalBytes) >> 32) & 0xFFFFFFFFULL),
        static_cast<DWORD>(static_cast<uint64_t>(totalBytes) & 0xFFFFFFFFULL),
        fallbackName
    );
    if (!hMap) return false;
    uint8_t* ptr = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalBytes));
    if (!ptr) {
        CloseHandle(hMap);
        return false;
    }
    out.hMap = hMap;
    out.ptr  = ptr;
    return true;
}

inline bool PhoneCamOpenShmReader(const wchar_t* fileEnvPath, const wchar_t* fallbackName, size_t minBytes, uint32_t expectedMagic, PhoneCamMappedShm& out) {
    out.close();

    wchar_t filePath[MAX_PATH]{};
    DWORD expLen = ExpandEnvironmentStringsW(fileEnvPath, filePath, MAX_PATH);
    if (expLen > 0 && expLen < MAX_PATH) {
        HANDLE hFile = CreateFileW(
            filePath,
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_TEMPORARY,
            nullptr
        );
        if (hFile != INVALID_HANDLE_VALUE) {
            LARGE_INTEGER curSize{};
            if (GetFileSizeEx(hFile, &curSize) && static_cast<uint64_t>(curSize.QuadPart) >= minBytes) {
                HANDLE hMap = CreateFileMappingW(hFile, nullptr, PAGE_READONLY, 0, 0, nullptr);
                if (hMap) {
                    uint8_t* ptr = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, 0));
                    if (ptr) {
                        const uint32_t magic = *reinterpret_cast<const uint32_t*>(ptr);
                        const uint32_t state = *(reinterpret_cast<const volatile uint32_t*>(ptr) + 1);
                        if (magic == expectedMagic && state == 1) {
                            out.hFile = hFile;
                            out.hMap  = hMap;
                            out.ptr   = ptr;
                            return true;
                        }
                        UnmapViewOfFile(ptr);
                    }
                    CloseHandle(hMap);
                }
            }
            CloseHandle(hFile);
        }
    }

    // Fallback: session-local named mapping
    HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, fallbackName);
    if (!hMap) return false;
    uint8_t* ptr = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, 0));
    if (!ptr) {
        CloseHandle(hMap);
        return false;
    }
    const uint32_t magic = *reinterpret_cast<const uint32_t*>(ptr);
    const uint32_t state = *(reinterpret_cast<const volatile uint32_t*>(ptr) + 1);
    if (magic != expectedMagic || state != 1) {
        UnmapViewOfFile(ptr);
        CloseHandle(hMap);
        return false;
    }
    out.hMap = hMap;
    out.ptr  = ptr;
    return true;
}
#endif
