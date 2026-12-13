#pragma once
#include <cstdint>

// Shared memory layout between PhoneCam Desktop (vcam-bridge.exe / audio-bridge)
// and the standalone DirectShow virtual devices (PhoneCamDevices64.dll).

static constexpr uint32_t PHONECAM_VIDEO_MAGIC = 0x50435631; // 'PCV1'
static constexpr uint32_t PHONECAM_VIDEO_SLOTS = 3;
static constexpr uint32_t PHONECAM_VIDEO_MAX_W = 3840;
static constexpr uint32_t PHONECAM_VIDEO_MAX_H = 2160;
// YUY2 is 2 bytes per pixel: 3840 * 2160 * 2 = 16,588,800 bytes per slot (~49.8 MB virtual total for 3 slots;
// Windows commits physical RAM pages lazily so 1080p only uses ~12 MB RAM and resolution changes never fail MapViewOfFile!)
static constexpr uint32_t PHONECAM_VIDEO_SLOT_MAX_BYTES = PHONECAM_VIDEO_MAX_W * PHONECAM_VIDEO_MAX_H * 2;
static constexpr size_t   PHONECAM_VIDEO_HEADER_ALIGNED = 256;
static constexpr size_t   PHONECAM_VIDEO_SHM_TOTAL_BYTES =
    PHONECAM_VIDEO_HEADER_ALIGNED + static_cast<size_t>(PHONECAM_VIDEO_SLOT_MAX_BYTES) * PHONECAM_VIDEO_SLOTS;

static constexpr const wchar_t* PHONECAM_VIDEO_SHM_NAME = L"PhoneCamVideoShm_v1";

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
static_assert(sizeof(PhoneCamVideoShmHeader) <= PHONECAM_VIDEO_HEADER_ALIGNED, "Header exceeds aligned size");

// Audio shared memory ring buffer (48 kHz, 16-bit signed LE PCM, Stereo or Mono)
static constexpr uint32_t PHONECAM_AUDIO_MAGIC = 0x50434131; // 'PCA1'
static constexpr uint32_t PHONECAM_AUDIO_RING_BYTES = 48000 * 2 * 2; // 1 second @ 48kHz stereo 16-bit (192 KB)
static constexpr const wchar_t* PHONECAM_AUDIO_SHM_NAME = L"PhoneCamAudioShm_v1";

struct PhoneCamAudioShmHeader {
    uint32_t magic;
    volatile uint32_t state;          // 0 = inactive, 1 = streaming
    volatile uint64_t writePosBytes;  // monotonic byte counter
    uint32_t sampleRate;              // 48000
    uint32_t channels;                // 1 or 2
    uint32_t ringCapacityBytes;       // PHONECAM_AUDIO_RING_BYTES
    uint32_t reserved;
    uint64_t lastPacketTickMs;        // GetTickCount64()
    uint8_t  ring[PHONECAM_AUDIO_RING_BYTES];
};
