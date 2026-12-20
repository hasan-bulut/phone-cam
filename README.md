# PhoneCam

[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8.svg)](LICENSE)
[![Android](https://img.shields.io/badge/Android-8.0%2B%20(API%2026%2B)-34D399.svg)](#gereksinimler-ve-sorun-giderme)
[![Windows](https://img.shields.io/badge/Desktop-Windows%2010%2F11-0EA5E9.svg)](#requirements--troubleshooting)

**Dil / Language:** [Türkçe](#türkçe) · [English](#english)

---

## Türkçe

**PhoneCam**, Android telefonunuzu kablolu (**USB**) veya kablosuz (**Wi-Fi**) bağlantı üzerinden **yüksek kaliteli bir Windows web kamerası ve canlı mikrofon** olarak kullanmanızı sağlar. Dahili **`PhoneCam Camera`** sürücüsü sayesinde OBS veya ek sanal kamera yazılımlarına ihtiyaç duymadan **WhatsApp Masaüstü, Microsoft Teams, Zoom, Discord, OBS Studio, Windows Kamera ve web tarayıcılarında** doğrudan çalışır.

### Öne Çıkan Özellikler

- **Dahili Windows Kamera Sürücüsü (`PhoneCam Camera`)**: Masaüstü uygulaması içinden tek tıkla kurulur. Hem **Windows 11 uygulamalarında** (WhatsApp Masaüstü, Windows Kamera, Mağaza uygulamaları) hem de **32/64-bit uygulamalarda** (Zoom, Discord, Teams, OBS, Chrome/Edge) doğal kamera olarak görünür.
- **USB ve Wi-Fi Bağlantısı**:
  - **USB Kablo**: Telefonunuzu şarj ederken en düşük gecikme ve yüksek bant genişliği ile akıcı 4K/8K görüntü aktarımı.
  - **Wi-Fi (Otomatik Algılama + Manuel IP)**: Aynı ağdaki telefonu otomatik bulur veya telefon ekranındaki **IP:Port** adresiyle bağlanır; isteğe bağlı **6 haneli PIN şifresi** destekler.
- **Tam Donanım Kamera Erişimi**: Telefonunuzdaki tüm lensleri (**Ana, Ultra Geniş, Telefoto, Periskop, Ön Kamera**), cihazın desteklediği **8K**'ya kadar çözünürlükleri, **15–240 FPS** kare hızlarını ve donanımsal **H.264 / HEVC (H.265)** kodlamayı (**2–160 Mbps**) otomatik algılar.
- **Tüm Lenslerde Doğal Renkli Zoom**: Dahili OpenGL GPU zoom hattı sayesinde ana kamera ve tüm alt fiziksel lenslerde renk bozulması (pembeleşme) olmadan akıcı yakınlaştırma, `0° / 90° / 180° / 270°` döndürme ve yatay aynalama sunar.
- **Canlı Kamera Kontrolleri ve Hazır Profiller**:
  - Önizlemeye tıklayarak **Dokunmatik Odaklama (AF/AE)** yapın veya **Manuel Odak** kullanın.
  - **Pozlama** (EV veya manuel ISO / Enstantane), **Beyaz Dengesi** (hazır modlar veya Kelvin sürgüsü), **AE / AF / AWB kilitleri**, **Fiziksel Diyafram** *(destekleyen cihazlarda)*, **OIS/EIS sarsıntı önleme** ve **Fener parlaklık sürgüsü** *(HAL destekli cihazlarda)* kontrollerini canlı değiştirin.
  - Ayarlarınızı özel **Profiller (*Ayarlarım*)** olarak kaydedip tek tıkla geri yükleyin.
- **Mikrofon Yönlendirme ve Sadece Ses Modu**: **48 kHz Mono/Stereo** mikrofon sesini (`Camcorder`, `Ana Mikrofon`, `Görüşme / DSP`, `RAW / İşlenmemiş`) canlı kazanç ayarı ve VU metre ile istediğiniz bilgisayar ses çıkışına yönlendirin. Üst çubuktan kamerayı kapatarak telefonu yalnızca mikrofon veya kademeli fener modunda kullanın.
- **Kayıpsız MP4 Kayıt, Fotoğraf Çekimi ve Güç Tasarrufu**:
  - Akışı yeniden kodlamadan `.mp4` video kaydı ve tam çözünürlüklü `.png` fotoğraf çekimi (`%USERPROFILE%\Videos\PhoneCam`).
  - Sanal kamera ve kayıt arka planda tam hızda çalışırken **Önizlemeyi Gizle** ile PC kaynaklarından tasarruf edin; **Ekranı Karart** ile telefon ekranını karartın.
  - Masaüstü uygulamasında anlık **Türkçe / İngilizce (`TR` / `EN`)** dil değişimi.

### Hızlı Başlangıç

1. **Android Uygulamasını Kurun**
   - **Android 8.0 ve üzeri** telefonunuza `app-debug.apk` dosyasını yükleyin.
   - Uygulamayı açıp **Kamera** ve **Mikrofon** izinlerini verin *(Android 13+ cihazlarda bildirim izni de önerilir)*.
2. **Windows Kamera Sürücüsünü Kurun *(İlk Kurulumda Tek Seferlik)***
   - Bilgisayarda **PhoneCam** uygulamasını açın ve üstteki sürücü kartından (veya **Ses & Sürücü** sekmesinden) **Sürücüyü Kur** butonuna tıklayın.
   - Yönetici onayını verin; `PhoneCam Camera` sistem genelinde kullanılabilir hale gelecektir.
3. **Telefonu Bilgisayara Bağlayın**
   - **USB Kablo ile *(4K/8K ve en düşük gecikme için önerilir)*:** Telefonda **Geliştirici Seçenekleri → USB Hata Ayıklama**'yı açın, kabloyu takıp telefonda çıkan onayı kabul edin ve bilgisayarda **Bağlan**'a tıklayın.
   - **Wi-Fi ile:** Telefon ve bilgisayarı aynı Wi-Fi ağına bağlayın. Telefon otomatik listelenir; görünmezse telefon ekranındaki **IP:Port** bilgisini *(tek dokunuşla kopyalanabilir)* girin. İsterseniz telefondan 6 haneli **PIN Şifresi** açabilirsiniz.
4. **Sanal Kamerayı Başlatın**
   - Masaüstü uygulamasının **üst çubuğundaki Sanal Kamera** butonuna *(veya **Ses & Sürücü** sekmesine)* tıklayın.
   - WhatsApp, Zoom, Discord, Teams, OBS veya tarayıcınızdan kamera olarak **`PhoneCam Camera`** aygıtını seçin.

### Kontroller Özeti

| Bölüm | Sunulan Kontroller |
| :--- | :--- |
| **Üst Çubuk** | Bağlantı türü ve gecikme (`ms`), canlı çözünürlük / kodek / FPS / bit hızı, telefon pil ve sıcaklığı, **Kamera Aç/Kapat**, **Mikrofon Aç/Kapat**, **Önizleme Aç/Kapat**, **Sanal Kamera**, **Video Kaydet**, **Fotoğraf Çek**, **Telefon Ekranını Karart**, **Bağlantıyı Kes**, **`TR/EN`** |
| **Kamera Sekmesi** | Lens seçimi (ana + fiziksel lensler), Çözünürlük ve FPS seçimi, Kodek (`H.264` / `HEVC`) ve Bit Hızı (`2–160 Mbps`), Yakınlaştırma sürgüsü + hazır adımlar, Fener ve parlaklık sürgüsü, Döndürme (`0°–270°`) ve Yatay Aynalama |
| **Görüntü Sekmesi** | Otomatik / Manuel Odaklama + AF Kilidi + Dokunmatik Odak, Fiziksel Diyafram *(destekleyen telefonlarda)*, EV Telafisi / Manuel ISO & Enstantane + AE Kilidi, Beyaz Dengesi + Kelvin (`2000K–10000K`) + AWB Kilidi, Sarsıntı Önleme (`OIS` / `EIS`) |
| **Ses & Sürücü Sekmesi** | Sürücü kur/güncelle/kaldır durumu, Sanal Kamera çıkış çözünürlüğü (`Otomatik / 4K / 1080p / 720p`) ve başlat/durdur, Canlı VU metre, Ses Kazancı (`%0–%250`), Mikrofon Kaynağı ve Mono/Stereo seçimi, PC Ses Çıkış Aygıtı seçimi, Kayıt Klasörünü Aç |
| **Ayarlarım Sekmesi** | Mevcut kamera ayarlarını özel isimle profil olarak kaydetme, tek tıkla uygulama veya silme |
| **Mobil Uygulama** | 2×2 canlı durum kartı (Çözünürlük, FPS, Bit Hızı, Pil/Sıcaklık), Bağlı Bilgisayar ve Kes butonu, tek dokunuşla kopyalanan Wi-Fi IP:Port, 6 haneli PIN anahtarı ve yenileme, USB ipucu, **Karart** ve **Kapat** butonları |

### Gereksinimler ve Sorun Giderme

- **Gereksinimler**: Android **8.0+** telefon, Windows **10 / 11 (64-bit)** bilgisayar, sanal kamera ve MP4 kayıt için **`ffmpeg.exe`** (`PATH` veya `bin/` içinde), USB bağlantısı için **`adb.exe`** (Android SDK `platform-tools`, `bin/` veya `PATH`).

| Sorun | Çözüm |
| :--- | :--- |
| **USB kablo ile telefon görünmüyor** | Telefonda **USB Hata Ayıklama**'nın açık olduğundan emin olun, telefonda çıkan izin uyarısını onaylayın ve `adb.exe` aracının `PATH` veya Android SDK içinde bulunduğunu doğrulayın. |
| **Wi-Fi listesinde telefon çıkmıyor** | İki cihazın da aynı yerel ağda olduğunu kontrol edin (misafir ağlar mDNS keşfini engelleyebilir) veya telefondaki **IP:Port** adresini elle yazın. |
| **`PhoneCam Camera` WhatsApp'ta görünmüyor** | Masaüstünde **Ses & Sürücü** sekmesinde **Sürücüyü Güncelle** uyarısı varsa tıklayıp ardından WhatsApp'ı yeniden başlatın. |
| **Kamera açıkken fener parlaklık sürgüsü değişmiyor** | Bazı cihazların kamera HAL sürücüsü video sensörü açıkken LED akımını sabitler; üst çubuktan kamerayı kapatarak feneri bağımsız şekilde kademeli ayarlayabilirsiniz. |
| **Sanal kamera veya kayıt başlamıyor** | `ffmpeg.exe` dosyasının `PATH` üzerinde veya uygulamanın `bin/` klasöründe erişilebilir olduğunu kontrol edin. |

---

## English

**PhoneCam** turns your Android phone into a wired (**USB**) or wireless (**Wi-Fi**) **Windows webcam and live microphone** — complete with its own built-in **`PhoneCam Camera`** driver that works natively in WhatsApp Desktop, Microsoft Teams, Zoom, Discord, OBS Studio, Windows Camera, and web browsers without third-party virtual camera software.

### Highlights

- **Built-In Windows Camera Driver (`PhoneCam Camera`)**: One-click installation right inside the desktop app enables native camera support across both **Windows 11 apps** (WhatsApp Desktop, Windows Camera, Store apps) and **32/64-bit desktop apps** (Zoom, Discord, Teams, OBS, Chrome/Edge).
- **USB & Wi-Fi Connections**:
  - **USB Cable**: Ultra-low latency and maximum bandwidth for smooth 4K/8K streaming while keeping your phone charged.
  - **Wi-Fi (Auto-Discovery + Manual IP)**: Finds your phone automatically on the local network or connects directly via **IP:Port**, with optional **6-digit PIN** protection.
- **Full Hardware Camera Access**: Automatically detects every lens on your phone (**Main, Ultra-Wide, Telephoto, Periscope, Front**), all supported resolutions up to **8K** *(device dependent)*, frame rates from **15 to 240 FPS**, and hardware **H.264 / HEVC (H.265)** encoding up to **160 Mbps**.
- **Color-Accurate Zoom Across Every Lens**: Built-in GPU zoom pipeline delivers smooth magnification on all main and physical sub-lenses without color tint artifacts, alongside live `0° / 90° / 180° / 270°` rotation and horizontal mirror.
- **Live Camera Controls & Presets**:
  - Click anywhere on the preview for **Tap-to-Focus (AF/AE)** or switch to **Manual Focus**.
  - Adjust **Exposure** (EV compensation or manual ISO & Shutter Speed), **White Balance** presets or **Kelvin slider**, **AE / AF / AWB locks**, physical **Aperture** *(where supported)*, **OIS/EIS stabilization**, and **Flashlight** with brightness slider *(on HAL-supported devices)*.
  - Save custom **Presets** and apply them in one click.
- **Microphone Routing & Audio-Only Mode**: Stream **48 kHz Mono/Stereo** phone audio (`Camcorder`, `Main Mic`, `Call/DSP`, or `RAW/Unprocessed`) with live gain control, VU meter, and selectable PC audio output routing. Pause video anytime to run in **Audio-Only** or standalone flashlight mode.
- **Zero-Copy Recording, Snapshots & Power Savers**:
  - Save lossless-remuxed **MP4** recordings and full-resolution **PNG** snapshots directly to `%USERPROFILE%\Videos\PhoneCam`.
  - Hide **Desktop Preview** to save PC GPU/CPU resources while keeping Virtual Camera and recording active, or **Dim / Blackout** the Android screen while streaming.
  - Instant **Turkish / English (`TR` / `EN`)** interface toggle in the desktop top bar.

### Quick Start

1. **Install on Android**
   - Install `app-debug.apk` on any phone running **Android 8.0 or newer**.
   - Open **PhoneCam** and grant **Camera** and **Microphone** permissions *(notifications permission recommended on Android 13+)*.
2. **Install the Windows Camera Driver *(First Time Only)***
   - Launch **PhoneCam** on Windows and click **Install Driver** on the welcome banner *(or inside the **Audio & Driver** tab)*.
   - Approve the Windows Administrator prompt so **`PhoneCam Camera`** registers system-wide.
3. **Connect Phone to PC**
   - **Option A — USB Cable *(Recommended for 4K/8K & lowest latency)*:** Enable **Developer Options → USB Debugging** on your phone, plug in the USB cable, accept the RSA prompt on the phone screen, and click **Connect**.
   - **Option B — Wi-Fi (Wireless):** Connect both devices to the same Wi-Fi network. Your phone appears automatically, or enter the **IP:Port** shown on the phone screen *(one-tap copy supported)*. Optionally enable the 6-digit **PIN** on the phone.
4. **Start the Virtual Camera**
   - Click the **Virtual Camera** button in the desktop **top toolbar** *(or in **Audio & Driver**)*.
   - Select **`PhoneCam Camera`** in WhatsApp Desktop, Zoom, Discord, Microsoft Teams, OBS Studio, Windows Camera, or your browser.

### Controls & Modes Overview

| Area | Available Controls |
| :--- | :--- |
| **Top Toolbar** | Connection status & latency (`ms`), live resolution / codec / FPS / bitrate, phone battery & temperature, **Camera On/Off**, **Mic On/Off**, **Preview On/Off**, **Virtual Camera**, **Record MP4**, **Snapshot**, **Dim Phone Screen**, **Disconnect**, **`TR/EN`** switcher |
| **Camera Tab** | Lens switcher (main & physical lenses), Resolution & FPS picker, Codec (`H.264` / `HEVC`) & Bitrate (`2–160 Mbps`), Smooth Zoom slider + presets, Flashlight toggle + brightness slider, Rotation (`0°–270°`) & Horizontal Mirror |
| **Image Tab** | Auto / Manual Focus + AF Lock & Tap-to-Focus, Physical Aperture *(multi-aperture phones)*, Auto EV / Manual ISO & Shutter + AE Lock, White Balance presets / Kelvin (`2000K–10000K`) + AWB Lock, Anti-Shake (`OIS` / `EIS`) |
| **Audio & Driver Tab** | Built-in Driver install/update/uninstall status, Virtual Camera output preset (`Auto / 4K / 1080p / 720p`) & start/stop, Live VU meter, Mic Gain (`0%–250%`), Mic Source & Mono/Stereo toggle, PC Audio Output routing, Open Recordings Folder |
| **Presets Tab** | Save current camera profile under a custom name, apply saved profiles with one click, or delete unused presets |
| **Android App** | Clean 2×2 live stats card (Resolution, FPS, Bitrate, Battery/Temp), Connected PC & Disconnect button, Wi-Fi IP:Port with 1-tap copy, 6-digit PIN toggle & refresh, USB hint card, **Dim Screen (Blackout)** & **Stop** controls |

### Requirements & Troubleshooting

- **Requirements**: Android **8.0+** phone, Windows **10 / 11 (64-bit)** PC, **`ffmpeg.exe`** in `PATH` or `bin/` (for Virtual Camera & MP4 recording), and **`adb.exe`** in `PATH`, Android SDK `platform-tools`, or `bin/` (for USB connections).

| Issue | Solution |
| :--- | :--- |
| **USB phone not detected** | Ensure **USB Debugging** is enabled in Developer Options, accept the phone's RSA authorization popup, and verify `adb.exe` is in `PATH` or Android SDK `platform-tools`. |
| **Phone doesn't appear on Wi-Fi** | Confirm both devices are on the same subnet (guest networks block mDNS) or type the **IP:Port** shown on the phone app manually. |
| **`PhoneCam Camera` missing in WhatsApp / Store apps** | Open **Audio & Driver**; if **Update Driver** is shown, click it once and restart WhatsApp or your browser. |
| **Torch brightness slider doesn't dim during video** | Some device camera drivers lock LED current while the video sensor is active. Turn off **Camera** from the top bar to use multi-level standalone torch dimming. |
| **Virtual Camera or Recording fails to start** | Verify `ffmpeg.exe` is installed and accessible in `PATH` or placed in the desktop app's `bin/` directory. |

---

## Geliştiriciler İçin / For Developers

<details>
<summary>Mimari, Proje Yapısı ve Kaynak Koddan Derleme / Architecture, Project Structure & Build from Source</summary>

### Architecture

```mermaid
flowchart LR
    subgraph Android["Android App (Kotlin · Camera2 · OpenGL ES · MediaCodec)"]
        CAP["CapabilityScanner (Camera2 ∩ MediaCodec)"]
        CAM["Camera2Controller + GlVideoSurfaceBridge"]
        ENC["HW H.264 / HEVC Encoder + 48 kHz Audio"]
        SRV["TCP Stream Server + mDNS"]
        CAP -. "Capabilities JSON" .-> SRV
        CAM --> ENC --> SRV
    end

    subgraph Link["Transport"]
        USB["USB (ADB Forward)"]
        WIFI["Wi-Fi LAN (TCP / mDNS)"]
    end

    subgraph Desktop["Windows Desktop (Electron · React · Native C++)"]
        CORE["Transport & Control Manager"]
        UI["WebCodecs Preview + PC Audio Routing"]
        BR["vcam-bridge.exe (Kernel Pipe + FFmpeg)"]
        DRV["PhoneCamDevices64/32.dll (Win11 MF + DirectShow)"]
        REC["Zero-Copy MP4 Recorder + PNG Snapshots"]
        CORE --> UI
        CORE --> BR --> DRV
        CORE --> REC
    end

    SRV --> USB --> CORE
    SRV --> WIFI --> CORE
```

### Project Structure

```text
phone_cam/
├── shared/
│   └── protocol.md            # Binary packet framing & JSON control protocol
├── android/                   # Android app (Kotlin, minSdk 26, Camera2, Jetpack Compose)
├── native/
│   ├── common/                # Shared memory layout (PhoneCamVideoShm_v1)
│   ├── phonecam-dshow/        # Windows 11 MF Virtual Camera & 32/64-bit DirectShow driver
│   └── vcam-bridge/           # Native C++ kernel-pipe FFmpeg bridge & MF registration tool
└── desktop/                   # Windows Desktop app (Electron, React, TypeScript, Tailwind)
```

### Build Commands

1. **Native Driver & Virtual Camera Bridge** *(Visual Studio MSVC x64/x86 + Windows 11 SDK)*:
```bat
cd native\phonecam-dshow
build.bat

cd ..\vcam-bridge
build.bat
copy ..\phonecam-dshow\bin\PhoneCamDevices64.dll bin\PhoneCamDevices64.dll
copy ..\phonecam-dshow\bin\PhoneCamDevices32.dll bin\PhoneCamDevices32.dll
```

2. **Android App (APK)** *(JDK 17+ & Android SDK API 35)*:
```bat
cd android
gradlew.bat assembleDebug
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

3. **Windows Desktop App** *(Node.js 20+)*:
```bat
cd desktop
npm install
npm start
```
To package Windows `.exe` / portable builds:
```bat
cd desktop
npm run dist:win
```

</details>

---

## License

Licensed under the [MIT License](LICENSE).
