# PhoneCam Studio

[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8.svg)](LICENSE)
[![Android](https://img.shields.io/badge/Android-8.0%2B%20(API%2026%2B)-34D399.svg)](#android-app)
[![Windows](https://img.shields.io/badge/Desktop-Windows%2010%2F11-0EA5E9.svg)](#windows-desktop-app)

**PhoneCam** turns any Android phone (Android 8.0+) into a **pro-grade, fully controllable PC studio camera and Virtual Webcam** over **USB cable** or **Wi-Fi**.

Unlike apps with fixed/hardcoded resolutions, PhoneCam dynamically queries every connected phone's real hardware intersection (**`Camera2 API ∩ MediaCodec`**) — unlocking whatever your specific phone genuinely supports (**4K 60fps**, multi-lens switching, **0.5x–10x+ zoom**, manual ISO/shutter/focus/Kelvin, OIS/EIS, torch strength, and live microphone streaming).

---

## Key Features

- **100% Dynamic Device Compatibility (`Camera2 ∩ MediaCodec`)**: Works across `LEGACY`, `LIMITED`, `FULL`, and `LEVEL_3` Android devices. Only resolutions, frame rates, codecs, lenses, and sensor controls genuinely supported by the connected phone are shown — with automatic API fallbacks (`CONTROL_ZOOM_RATIO` → `SCALER_CROP_REGION`, etc.).
- **Dual Transport (USB & Wi-Fi)**:
  - **USB Cable (`adb forward`)**: Ultra-low latency (~20–40ms) and high bandwidth for rock-steady 4K 60fps streaming while charging your phone.
  - **Wi-Fi LAN (mDNS Auto-Discovery + QR / IP)**: Automatically discovers devices on the local network (`_phonecam._tcp.`) with optional 6-digit PIN protection.
- **Hot-Reloadable Live Controls**: Adjust Zoom, Tap-to-Focus, Manual Focus, Manual ISO & Shutter, EV Compensation, AE/AF Lock, White Balance (Presets & Manual Kelvin), OIS/EIS, Torch (+ brightness level on Android 15+), Anti-Banding, Bitrate (2–80 Mbps), Orientation/Mirror, and AMOLED Screen Dimming without dropping the stream.
- **Zero-Dependency Virtual Camera**: Built-in native C++ bridge (`vcam-bridge.exe`, no Python required) supporting both **OBS Virtual Camera** and **UnityCapture** (no OBS needed) for Zoom, Discord, Microsoft Teams, OBS Studio, and browsers.
- **Audio Streaming & Virtual Mic Routing**: 48kHz live microphone streaming with VU meter, gain control, and selectable output device (route to **VB-Audio Virtual Cable** for a system-wide Virtual Microphone).
- **Zero-Copy MP4 Recording & Snapshots**: Remuxes the phone's original H.264/HEVC stream directly to MP4 (`-c:v copy`) with zero re-encoding overhead, plus instant full-resolution PNG snapshots.
- **Studio UX**: GPU-accelerated WebCodecs 4K60 preview, custom camera presets, and **Turkish / English (TR/EN)** interface.

---

## Architecture

```mermaid
flowchart LR
    subgraph Android["Android App (Kotlin · Camera2 · MediaCodec)"]
        CAP["CapabilityScanner (Camera2 ∩ MediaCodec)"]
        CAM["Camera2Controller (Live Hot-Reload)"]
        ENC["HW H.264 / HEVC Encoder + 48kHz Audio"]
        SRV["TCP Server + NSD (mDNS)"]
        CAP -. "Capabilities JSON" .-> SRV
        CAM --> ENC --> SRV
    end

    subgraph Link["Transport"]
        USB["USB (adb forward)"]
        WIFI["Wi-Fi LAN (TCP)"]
    end

    subgraph Desktop["Windows Studio App (Electron · React · Native C++)"]
        CORE["Transport & Control Manager"]
        UI["WebCodecs GPU Preview + Dynamic Controls"]
        VCAM["Native C++ vcam-bridge (OBS / UnityCapture)"]
        REC["Zero-Copy MP4 Recorder + Snapshots"]
        CORE --> UI
        CORE --> VCAM
        CORE --> REC
    end

    SRV --> USB --> CORE
    SRV --> WIFI --> CORE
```

---

## Project Structure

```text
phone-cam/
├── shared/
│   └── protocol.md           # Binary framing & JSON control protocol specification
├── android/                  # Native Android app (Kotlin, minSdk 26, Camera2, Jetpack Compose)
├── native/
│   └── vcam-bridge/          # Standalone C++ Virtual Camera bridge (OBS VirtualCam + UnityCapture)
└── desktop/                  # Windows Desktop Studio app (Electron, React, TypeScript, Tailwind)
```

---

## Build & Run

### 1. Native Virtual Camera Bridge (`vcam-bridge.exe`)
Requires MinGW/MSYS2 `g++`:
```bat
cd native\vcam-bridge
build.bat
```

### 2. Android App (APK)
Requires JDK 17+ and Android SDK:
```bat
cd android
gradlew.bat assembleDebug
```
Install on a connected phone:
```bat
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
```

### 3. Windows Desktop Studio App
Requires Node.js 20+ and FFmpeg in `PATH` (or bundled in `bin/`):
```bat
cd desktop
npm install
npm start
```
Package Windows installer (`.exe` / Portable):
```bat
cd desktop
npm run dist:win
```

---

## License

Licensed under the [MIT License](LICENSE).
