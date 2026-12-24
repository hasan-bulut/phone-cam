#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfvirtualcamera.h>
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

static std::wstring quoteWinArgW(const std::wstring& s) {
    if (s.empty()) return L"\"\"";
    bool needQuotes = false;
    for (wchar_t c : s) {
        if (c == L' ' || c == L'\t' || c == L'"') {
            needQuotes = true;
            break;
        }
    }
    if (!needQuotes) return s;
    std::wstring out = L"\"";
    size_t backslashes = 0;
    for (wchar_t c : s) {
        if (c == L'\\') {
            ++backslashes;
        } else if (c == L'"') {
            out.append(backslashes * 2 + 1, L'\\');
            out += L'"';
            backslashes = 0;
        } else {
            out.append(backslashes, L'\\');
            out += c;
            backslashes = 0;
        }
    }
    out.append(backslashes * 2, L'\\');
    out += L"\"";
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
// YUY2 video (248–995 MB/s at 1080p60/4K60) never touches Node.js/Electron streams.
static bool spawnFfmpegDecoder(
    const std::wstring& ffmpegPath,
    const std::wstring& codec,
    const std::wstring& vf,
    const std::wstring& hwaccel,
    FfmpegChild& out
) {
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    sa.lpSecurityDescriptor = nullptr;

    HANDLE hPipeRead = nullptr;
    HANDLE hPipeWrite = nullptr;
    if (!CreatePipe(&hPipeRead, &hPipeWrite, &sa, 8 * 1024 * 1024)) {
        std::fprintf(stderr, "Failed to create FFmpeg stdout pipe (err=%lu)\n", GetLastError());
        return false;
    }
    SetHandleInformation(hPipeRead, HANDLE_FLAG_INHERIT, 0);

    HANDLE hStdIn = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE hStdErr = GetStdHandle(STD_ERROR_HANDLE);
    if (hStdIn && hStdIn != INVALID_HANDLE_VALUE) {
        SetHandleInformation(hStdIn, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }
    if (hStdErr && hStdErr != INVALID_HANDLE_VALUE) {
        SetHandleInformation(hStdErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }

    HANDLE hJob = CreateJobObjectW(nullptr, nullptr);
    if (hJob) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    const bool useHwAccel = !hwaccel.empty() && hwaccel != L"none";

    std::vector<std::wstring> args = {
        ffmpegPath,
        L"-hide_banner",
        L"-loglevel", L"error",
        L"-flags", L"low_delay",
        L"-probesize", L"262144",
        L"-analyzeduration", L"0",
        L"-fpsprobesize", L"0",
    };
    if (useHwAccel) {
        args.push_back(L"-hwaccel");
        args.push_back(hwaccel);
    } else {
        args.push_back(L"-thread_type");
        args.push_back(L"slice");
        args.push_back(L"-threads");
        args.push_back(L"4");
    }
    args.push_back(L"-f");
    args.push_back(codec == L"hevc" ? L"hevc" : L"h264");
    args.push_back(L"-i");
    args.push_back(L"pipe:0");
    if (!vf.empty()) {
        args.push_back(L"-vf");
        args.push_back(vf);
    }
    args.push_back(L"-fps_mode");
    args.push_back(L"passthrough");
    args.push_back(L"-flush_packets");
    args.push_back(L"1");
    args.push_back(L"-f");
    args.push_back(L"rawvideo");
    args.push_back(L"-pix_fmt");
    args.push_back(L"yuyv422");
    args.push_back(L"pipe:1");

    std::wstring cmdLine;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i > 0) cmdLine += L' ';
        cmdLine += quoteWinArgW(args[i]);
    }
    std::vector<wchar_t> cmdBuf(cmdLine.begin(), cmdLine.end());
    cmdBuf.push_back(L'\0');

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = hStdIn;
    si.hStdOutput = hPipeWrite;
    si.hStdError = hStdErr;

    PROCESS_INFORMATION pi{};
    BOOL ok = CreateProcessW(
        nullptr,
        cmdBuf.data(),
        nullptr,
        nullptr,
        TRUE,
        CREATE_NO_WINDOW,
        nullptr,
        nullptr,
        &si,
        &pi
    );

    CloseHandle(hPipeWrite);

    if (!ok) {
        std::fwprintf(stderr, L"Failed to launch FFmpeg (%ls), err=%lu\n", ffmpegPath.c_str(), GetLastError());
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
// Native PhoneCam Camera Driver Writer (PhoneCamVideoShm_v1, YUY2)
// Fixed-capacity 3-slot 4K mapping so live resolution changes never fail MapViewOfFile.
// ============================================================================
static constexpr int EXIT_CODE_HWACCEL_FAILED = 12;

static int runPhoneCamVideoMode(HANDLE hIn, uint32_t width, uint32_t height, uint32_t fps, bool usedHwAccel) {
    width  &= ~1U;
    height &= ~1U;
    if (width < 64 || height < 64 || width > PHONECAM_VIDEO_MAX_W || height > PHONECAM_VIDEO_MAX_H) {
        std::fprintf(stderr, "Invalid YUY2 dimensions: %ux%u\n", width, height);
        return 1;
    }

    const size_t frameBytes = static_cast<size_t>(width) * height * 2;
    const size_t totalSize  = PHONECAM_VIDEO_SHM_TOTAL_BYTES;

    PhoneCamMappedShm videoShm;
    if (!PhoneCamOpenShmWriter(PHONECAM_VIDEO_SHM_FILE_ENV, PHONECAM_VIDEO_SHM_NAME, totalSize, videoShm)) {
        std::fprintf(stderr, "Failed to create PhoneCamVideoShm mapping (err=%lu)\n", GetLastError());
        return 2;
    }

    uint8_t* base = videoShm.ptr;
    auto* hdr = reinterpret_cast<PhoneCamVideoShmHeader*>(base);
    const bool alreadyInit = (hdr->magic == PHONECAM_VIDEO_MAGIC);
    const uint32_t myPid = GetCurrentProcessId();

    // Claim ownership atomically before touching frame metadata so any exiting predecessor stops writing
    hdr->reserved[0] = myPid;
    hdr->state = 0;
    MemoryBarrier();

    hdr->magic             = PHONECAM_VIDEO_MAGIC;
    if (!alreadyInit) {
        hdr->writeSeq      = 0;
        hdr->activeSlot    = 0;
    }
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
    uint64_t framesWritten = 0;

    while (g_running) {
        if (!readExactHandle(hIn, frameBuf.data(), frameBytes)) {
            break;
        }
        // Exit immediately without touching SHM if a newer vcam-bridge instance has taken ownership
        MemoryBarrier();
        if (hdr->reserved[0] != myPid) {
            break;
        }
        const uint32_t nextSeq  = hdr->writeSeq + 1;
        const uint32_t nextSlot = nextSeq % PHONECAM_VIDEO_SLOTS;
        std::memcpy(base + hdr->slotOffsets[nextSlot], frameBuf.data(), frameBytes);

        MemoryBarrier();
        if (hdr->reserved[0] != myPid) {
            break;
        }
        hdr->width           = width;
        hdr->height          = height;
        hdr->fps             = fps > 0 ? fps : 30;
        hdr->strideBytes     = width * 2;
        hdr->lastFrameTickMs = GetTickCount64();
        hdr->activeSlot      = nextSlot;
        hdr->writeSeq        = nextSeq;
        hdr->state           = 1;
        MemoryBarrier();
        framesWritten++;
    }

    // Only clear state if a newer vcam-bridge instance has not already taken over SHM
    MemoryBarrier();
    if (hdr->reserved[0] == myPid) {
        hdr->state = 0;
        MemoryBarrier();
    }
    videoShm.close();
    if (usedHwAccel && framesWritten == 0 && g_running) {
        return EXIT_CODE_HWACCEL_FAILED;
    }
    return 0;
}

// ============================================================================
// Windows 11 Media Foundation Virtual Camera Registration (WhatsApp / UWP / FrameServer)
// Dynamically loads mfsensorgroup.dll so Windows 10 hosts also run cleanly.
// ============================================================================
using PFN_MFIsVirtualCameraTypeSupported = HRESULT(STDAPICALLTYPE*)(MFVirtualCameraType, BOOL*);
using PFN_MFCreateVirtualCamera = HRESULT(STDAPICALLTYPE*)(
    MFVirtualCameraType,
    MFVirtualCameraLifetime,
    MFVirtualCameraAccess,
    LPCWSTR,
    LPCWSTR,
    const GUID*,
    ULONG,
    IMFVirtualCamera**
);

static constexpr const wchar_t* PHONECAM_MF_SOURCE_CLSID = L"{7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9003}";

static int manageMfVirtualCamera(bool removeCamera) {
    HMODULE hSensorGroup = LoadLibraryW(L"mfsensorgroup.dll");
    if (!hSensorGroup) {
        // Older Windows 10 host without MFVirtualCamera API; DirectShow remains active
        return 0;
    }

    auto pfnIsSupported = reinterpret_cast<PFN_MFIsVirtualCameraTypeSupported>(
        GetProcAddress(hSensorGroup, "MFIsVirtualCameraTypeSupported")
    );
    auto pfnCreate = reinterpret_cast<PFN_MFCreateVirtualCamera>(
        GetProcAddress(hSensorGroup, "MFCreateVirtualCamera")
    );
    if (!pfnIsSupported || !pfnCreate) {
        FreeLibrary(hSensorGroup);
        return 0;
    }

    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool mfStarted = SUCCEEDED(MFStartup(MF_VERSION));

    BOOL supported = FALSE;
    HRESULT hr = pfnIsSupported(MFVirtualCameraType_SoftwareCameraSource, &supported);
    if (FAILED(hr) || !supported) {
        if (mfStarted) MFShutdown();
        CoUninitialize();
        FreeLibrary(hSensorGroup);
        return 0;
    }

    int rc = 0;
    if (removeCamera) {
        const MFVirtualCameraAccess scopes[2] = {
            MFVirtualCameraAccess_AllUsers,
            MFVirtualCameraAccess_CurrentUser,
        };
        for (auto scope : scopes) {
            IMFVirtualCamera* vcam = nullptr;
            if (SUCCEEDED(pfnCreate(
                    MFVirtualCameraType_SoftwareCameraSource,
                    MFVirtualCameraLifetime_System,
                    scope,
                    L"PhoneCam Camera",
                    PHONECAM_MF_SOURCE_CLSID,
                    nullptr,
                    0,
                    &vcam)) && vcam) {
                vcam->Remove();
                vcam->Shutdown();
                vcam->Release();
            }
        }
    } else {
        IMFVirtualCamera* vcam = nullptr;
        hr = pfnCreate(
            MFVirtualCameraType_SoftwareCameraSource,
            MFVirtualCameraLifetime_System,
            MFVirtualCameraAccess_AllUsers,
            L"PhoneCam Camera",
            PHONECAM_MF_SOURCE_CLSID,
            nullptr,
            0,
            &vcam
        );
        if (FAILED(hr) || !vcam) {
            hr = pfnCreate(
                MFVirtualCameraType_SoftwareCameraSource,
                MFVirtualCameraLifetime_System,
                MFVirtualCameraAccess_CurrentUser,
                L"PhoneCam Camera",
                PHONECAM_MF_SOURCE_CLSID,
                nullptr,
                0,
                &vcam
            );
        }
        if (SUCCEEDED(hr) && vcam) {
            hr = vcam->Start(nullptr);
            if (FAILED(hr)) {
                std::fprintf(stderr, "IMFVirtualCamera::Start failed: 0x%08lX\n", static_cast<unsigned long>(hr));
                rc = 11;
            }
            vcam->Shutdown();
            vcam->Release();
        } else {
            std::fprintf(stderr, "MFCreateVirtualCamera failed: 0x%08lX\n", static_cast<unsigned long>(hr));
            rc = 10;
        }
    }

    if (mfStarted) MFShutdown();
    CoUninitialize();
    FreeLibrary(hSensorGroup);
    return rc;
}

int wmain(int argc, wchar_t** argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);

    std::wstring mode = L"video";
    std::wstring ffmpegPath;
    std::wstring codec = L"h264";
    std::wstring vf;
    std::wstring hwaccel = L"none";
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 30;

    for (int i = 1; i < argc; ++i) {
        std::wstring arg = argv[i];
        if (arg == L"--mode" && i + 1 < argc) mode = argv[++i];
        else if (arg == L"--register-mf-vcam") mode = L"register-mf-vcam";
        else if (arg == L"--unregister-mf-vcam") mode = L"unregister-mf-vcam";
        else if (arg == L"--ffmpeg" && i + 1 < argc) ffmpegPath = argv[++i];
        else if (arg == L"--codec" && i + 1 < argc) codec = argv[++i];
        else if (arg == L"--vf" && i + 1 < argc) vf = argv[++i];
        else if (arg == L"--hwaccel" && i + 1 < argc) hwaccel = argv[++i];
        else if (arg == L"--width" && i + 1 < argc) width = static_cast<uint32_t>(_wtoi(argv[++i]));
        else if (arg == L"--height" && i + 1 < argc) height = static_cast<uint32_t>(_wtoi(argv[++i]));
        else if (arg == L"--fps" && i + 1 < argc) fps = static_cast<uint32_t>(_wtoi(argv[++i]));
    }

    if (mode == L"register-mf-vcam") {
        return manageMfVirtualCamera(false);
    }
    if (mode == L"unregister-mf-vcam") {
        return manageMfVirtualCamera(true);
    }
    if (mode != L"video") {
        std::fwprintf(stderr, L"Unsupported mode: %ls\n", mode.c_str());
        return 2;
    }

    HANDLE hStdIn = GetStdHandle(STD_INPUT_HANDLE);
    if (width < 64 || height < 64 || width > PHONECAM_VIDEO_MAX_W || height > PHONECAM_VIDEO_MAX_H) {
        std::fprintf(stderr, "Invalid dimensions: %ux%u\n", width, height);
        return 1;
    }

    FfmpegChild ffChild;
    HANDLE hFrameIn = hStdIn;
    const bool usedHwAccel = !ffmpegPath.empty() && !hwaccel.empty() && hwaccel != L"none";
    if (!ffmpegPath.empty()) {
        if (!spawnFfmpegDecoder(ffmpegPath, codec, vf, hwaccel, ffChild)) {
            return 9;
        }
        hFrameIn = ffChild.hPipeRead;
    }

    const int rc = runPhoneCamVideoMode(hFrameIn, width, height, fps, usedHwAccel);
    ffChild.close();
    return rc;
}
