# PhoneCam Studio

[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8.svg)](LICENSE)
[![Android](https://img.shields.io/badge/Android-8.0%2B%20(API%2026%2B)-34D399.svg)](#2-android-app-apk)
[![Windows](https://img.shields.io/badge/Desktop-Windows%2010%2F11-0EA5E9.svg)](#3-windows-desktop-studio-app)

**PhoneCam** turns any Android phone (Android 8.0+) into a **standalone, studio-grade PC webcam & microphone** over **USB cable** or **Wi-Fi** — with **zero 3rd-party camera apps required**.

Unlike apps with fixed/hardcoded resolutions, PhoneCam dynamically queries every connected phone's true hardware intersection (**`Camera2 API ∩ MediaCodec`**) — unlocking whatever your specific phone genuinely supports (**4K 60fps / 1080p 60–120fps**, multi-lens switching, **0.5x–10x+ zoom**, manual ISO/shutter/focus/Kelvin, OIS/EIS, torch + API 35+ in-session brightness levels, and 48 kHz microphone streaming).

---

## Key Features

- **Standalone Windows DirectShow Driver (`PhoneCam Camera`)**: Built-in C++ DirectShow virtual device driver (`PhoneCamDevices64.dll`) with 1-click installation inside the app. Appears directly as **`PhoneCam Camera`** in Zoom, Discord, Microsoft Teams, Chrome/Edge, OBS Studio, and other apps — **no OBS or UnityCapture required** (OBS & UnityCapture remain available as optional backends).
- **Zero-Overhead Native Kernel Pipe Bridge**: `vcam-bridge.exe` spawns FFmpeg directly via an 8 MB Windows kernel pipe into fixed 3-slot 4K shared memory (`PhoneCamVideoShm_v1`), delivering rock-steady 60fps video without clogging Electron/Node.js.
- **100% Universal Android Compatibility (`Camera2 ∩ MediaCodec`)**: Works across `LEGACY`, `LIMITED`, `FULL`, and `LEVEL_3` Android devices (API 26–36). Combines 4 hardware sources (`CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES`, `highSpeedVideoSizes`, `CamcorderProfile/EncoderProfiles`, and hardware `MediaCodec` capabilities) with automatic high-speed capture sessions (`CameraConstrainedHighSpeedCaptureSession`) and API fallbacks (`CONTROL_ZOOM_RATIO` → `SCALER_CROP_REGION`).
- **Dual Transport + Reverse PC QR Pairing**:
  - **PC QR Code Scanning**: Scan the QR code displayed on the desktop app directly inside the Android PhoneCam app (multi-pass ZXing scanner with center AE/AF monitor exposure metering, automatic Wi-Fi adapter ranking, multi-IP failover, and 1-click Windows Firewall port rule).
  - **USB Cable (`adb forward`)**: Ultra-low latency (~20–40ms) and maximum bandwidth for 4K60 streaming while charging, with instant cable-unplug detection.
  - **Wi-Fi LAN (mDNS Auto-Discovery + Manual IP)**: Automatic `_phonecam._tcp.` discovery with optional 6-digit PIN protection and fast bidirectional disconnect detection (`BYE` + 1s heartbeat).
- **Independent Camera, Microphone & Preview Controls**:
  - Toggle **Camera Transmission** on/off independently to use your phone in **Audio-Only Microphone Mode**.
  - Toggle **Desktop Preview** off anytime for GPU/CPU savings while Virtual Camera, audio routing, and MP4 recording keep running seamlessly in the background.
- **48 kHz Microphone & Windows Audio Routing**:
  - Universal `AudioRecord` fallback chain (`CAMCORDER`/`UNPROCESSED`/stereo → `MIC`/mono), live VU meter, and gain control.
  - DirectShow **`PhoneCam Microphone`** for DirectShow apps (OBS custom audio, VLC, FFmpeg) + automatic **VB-Cable / Virtual Audio Cable** detection with 1-click system-wide WASAPI microphone routing for Discord, Zoom, Chrome, and Windows Sound Settings.
- **Hot-Reloadable Studio Controls**: Zoom, Tap-to-Focus (including high-speed sessions), Manual Focus, Manual ISO & Shutter, EV Compensation, AE/AF Lock, White Balance (Presets & Manual Kelvin), OIS/EIS, Torch (+ API 35+ `FLASH_TORCH_STRENGTH_MAX_LEVEL` brightness control where supported by HAL), Anti-Banding, live Bitrate (2–80 Mbps), Orientation/Mirror, and AMOLED Screen Dimming.
- **Zero-Copy MP4 Recording & Snapshots**: Direct H.264/HEVC remux (`-c:v copy`) to fragmented MP4 plus instant full-resolution PNG snapshots.
- **Studio UX**: GPU-accelerated WebCodecs preview, custom camera presets, and **Turkish / English (TR/EN)** interface.

---

## Architecture

```mermaid
flowchart LR
    subgraph Android["Android App (Kotlin · Camera2 · MediaCodec)"]
        CAP["CapabilityScanner (Camera2 ∩ MediaCodec)"]
        CAM["Camera2Controller (Live Hot-Reload + High-Speed)"]
        ENC["HW H.264 / HEVC Encoder + 48kHz Audio"]
        QR["Multi-Pass Camera2 QR Scanner"]
        SRV["TCP Server + Reverse QR Dial + NSD"]
        CAP -. "Capabilities JSON" .-> SRV
        CAM --> ENC --> SRV
        QR -. "pc://ip:port/token" .-> SRV
    end

    subgraph Link["Transport"]
        USB["USB (adb forward)"]
        WIFI["Wi-Fi LAN (TCP / QR / mDNS)"]
    end

    subgraph Desktop["Windows Studio App (Electron · React · Native C++)"]
        CORE["Transport, QR Server & Control Manager"]
        UI["WebCodecs GPU Preview + Dynamic Controls"]
        BR["vcam-bridge.exe (8MB Kernel Pipe + FFmpeg)"]
        DRV["PhoneCamDevices64.dll (DirectShow Virtual Camera & Mic)"]
        REC["Zero-Copy MP4 Recorder + Snapshots"]
        CORE --> UI
        CORE --> BR --> DRV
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
│   └── protocol.md            # Binary framing (VIDEO/AUDIO/CONTROL/PING/PONG/BYE) & JSON protocol
├── android/                   # Native Android app (Kotlin, minSdk 26, Camera2, Jetpack Compose)
├── native/
│   ├── common/                # Shared memory layouts (PhoneCamVideoShm_v1 & PhoneCamAudioShm_v1)
│   ├── phonecam-dshow/        # Standalone DirectShow virtual camera & mic driver (PhoneCamDevices64.dll)
│   └── vcam-bridge/           # Native C++ kernel-pipe FFmpeg + SHM bridge (vcam-bridge.exe)
└── desktop/                   # Windows Desktop Studio app (Electron, React, TypeScript, Tailwind)
```

---

## Build & Run

### 1. Native Driver & Virtual Camera Bridge
Requires MSYS2 / MinGW-w64 `g++`:
```bat
cd native\phonecam-dshow
build.bat

cd ..\vcam-bridge
build.bat
copy ..\phonecam-dshow\bin\PhoneCamDevices64.dll bin\PhoneCamDevices64.dll
```
Register the standalone DirectShow driver once via the 1-click **"Install Driver"** button inside PhoneCam Desktop (or elevated `regsvr32 native\vcam-bridge\bin\PhoneCamDevices64.dll`).

### 2. Android App (APK)
Requires JDK 17+ and Android SDK (API 35):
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
