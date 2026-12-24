# PhoneCam

[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8.svg)](LICENSE)
[![Android](https://img.shields.io/badge/Android-8.0%2B%20(API%2026%2B)-34D399.svg)](#gereksinimler-ve-sorun-giderme)
[![Windows](https://img.shields.io/badge/Desktop-Windows%2010%2F11-0EA5E9.svg)](#requirements--troubleshooting)

**Dil / Language:** [Türkçe](#türkçe) · [English](#english)

---

## Türkçe

**PhoneCam**, Android telefonunuzu kablolu (**USB**) veya şifreli kablosuz (**Wi-Fi TLS**) bağlantı üzerinden **yüksek kaliteli bir Windows web kamerası ve canlı mikrofon** olarak kullanmanızı sağlar. Dahili **`PhoneCam Camera`** sürücüsü sayesinde OBS veya ek sanal kamera yazılımlarına ihtiyaç duymadan **WhatsApp Masaüstü, Microsoft Teams, Zoom, Discord, OBS Studio, Windows Kamera ve web tarayıcılarında** doğrudan çalışır.

### Öne Çıkan Özellikler

- **Sıfır Kurulum Sürtünmesi & Sistem Tanılama**:
  - `adb.exe` ve `ffmpeg.exe` sistemde yoksa masaüstü uygulaması içinden **tek tıkla, SHA-256 doğrulamalı** resmi kaynaklardan otomatik indirilir.
  - Üst çubuktaki **Sistem Tanılama** ekranı; ADB, FFmpeg, Sanal Kamera sürücüsü, Windows Güvenlik Duvarı ve ağ durumunu anlık denetler.
  - Windows kaldırıcısı (**NSIS**) kaldırılırken sanal kamera sürücülerini ve güvenlik duvarı kurallarını sistemden eksiksiz temizler.
- **Dahili Windows Kamera Sürücüsü (`PhoneCam Camera`) & GPU Hızlandırma**:
  - Masaüstü uygulaması içinden tek tıkla kurulur; hem **Windows 11 uygulamalarında** (WhatsApp Masaüstü, Windows Kamera, Mağaza uygulamaları) hem de **32/64-bit uygulamalarda** (Zoom, Discord, Teams, OBS, Chrome/Edge) doğal kamera olarak görünür.
  - Sanal kamera video çözme hattı **Direct3D 11 (`D3D11VA`) GPU donanım hızlandırması** kullanır ve desteklemeyen sistemlerde otomatik olarak CPU çözümlemeye geçer.
- **USB, QR Kod ve TLS 1.2/1.3 Şifreli Wi-Fi Bağlantısı**:
  - **USB Kablo**: Telefonunuzu şarj ederken en düşük gecikme ve yüksek bant genişliği ile akıcı 4K/8K görüntü aktarımı.
  - **Ters QR Kod Eşleştirme**: Masaüstü uygulamasındaki şifreli QR kodu telefon kamerasıyla okutarak IP veya PIN yazmadan anında bağlanın.
  - **Wi-Fi TLS 1.2/1.3 Şifreleme**: Tüm Wi-Fi akışları EC P-256 sertifika parmak izi doğrulaması (QR pinleme / TOFU) ile uçtan uca şifrelenir; isteğe bağlı **6 haneli PIN** koruması da desteklenir.
  - **Otomatik Yeniden Bağlanma & Son Cihazı Hatırlama**: Wi-Fi kopmalarında sanal kamerayı kapatmadan otomatik olarak yeniden bağlanır ve son bağlanan cihazı tek tıkla (veya açılışta otomatik) bağlar.
- **Tam Donanım Kamera Erişimi & Canlı Kontroller**:
  - Telefonunuzdaki tüm lensleri (**Ana, Ultra Geniş, Telefoto, Periskop, Ön Kamera**), cihazın desteklediği **8K**'ya kadar çözünürlükleri, **15–240 FPS** kare hızlarını ve donanımsal **H.264 / HEVC (H.265)** kodlamayı (**2–160 Mbps**) otomatik algılar.
  - Dahili OpenGL GPU zoom hattıyla tüm lenslerde renk bozulması olmadan akıcı yakınlaştırma, `0° / 90° / 180° / 270°` döndürme ve yatay aynalama sunar.
  - **Dokunmatik Odaklama (AF/AE)**, **Manuel Odak**, **Pozlama** (EV veya manuel ISO / Enstantane), **Beyaz Dengesi** (hazır modlar / Kelvin), **AE / AF / AWB kilitleri**, **Fiziksel Diyafram**, **OIS/EIS** ve **Fener parlaklık sürgüsü** kontrollerini canlı yönetin; ayarlarınızı **Profiller (*Ayarlarım*)** olarak kaydedin.
- **Sesli Kayıpsız MP4 Kayıt, Sistem Tepsisi ve Global Kısayollar**:
  - Video akışını yeniden kodlamadan (**zero-copy**) + telefon mikrofonunu **AAC 192 kbps** olarak birleştirip `.mp4` kaydedin veya tam çözünürlüklü `.png` fotoğraf çekin (`%USERPROFILE%\Videos\PhoneCam`).
  - **Sistem Tepsisi (System Tray)** arka plan modu, Windows başlangıcında açılma ve Türkçe-Q `AltGr` güvenli **Global Kısayollar** (`Ctrl+Shift+F9` Kamera, `Ctrl+Shift+F10` Mikrofon, `Ctrl+Shift+F11` Kayıt, `Ctrl+Shift+F12` Fotoğraf).
  - Hem Masaüstü hem Android uygulamasında tam **Türkçe / İngilizce (`TR` / `EN`)** dil desteği.

### Hızlı Başlangıç

1. **Android Uygulamasını Kurun**
   - **Android 8.0 ve üzeri** telefonunuza [Releases](../../releases) sayfasından `PhoneCam-Android-*.apk` dosyasını yükleyin.
   - Uygulamayı açıp **Kamera** ve **Mikrofon** izinlerini verin *(Android 13+ cihazlarda bildirim izni de önerilir)*.
2. **Masaüstü Uygulamasını Açın & Tek Tıkla Hazırlayın *(İlk Kurulum)***
   - Windows kurulum dosyasını (`PhoneCam Setup *.exe`) veya taşınabilir sürümü çalıştırın.
   - Eksik araç uyarısı görünürse **Eksik Araçları İndir** butonuna tıklayın (`adb.exe` ve `ffmpeg.exe` SHA-256 doğrulamasıyla otomatik kurulur).
   - **Sürücüyü Kur** butonuna tıklayıp Yönetici onayını verin; `PhoneCam Camera` sistem genelinde hazır olur.
3. **Telefonu Bilgisayara Bağlayın**
   - **QR Kod ile Wi-Fi *(En Hızlı Kablosuz)*:** Telefonda **PC QR Kodunu Tara** butonuna dokunup bilgisayar ekranındaki QR kodu okutun.
   - **Otomatik Wi-Fi / Manuel IP:** Aynı Wi-Fi ağındaki telefon otomatik listelenir veya telefon ekranındaki **IP:Port** adresiyle TLS şifreli olarak bağlanabilirsiniz.
   - **USB Kablo *(4K/8K ve en düşük gecikme)*:** Telefonda **USB Hata Ayıklama**'yı açın, kabloyu takıp telefonda çıkan onayı kabul edin ve bilgisayarda **Bağlan**'a tıklayın.
4. **Sanal Kamerayı Başlatın**
   - Üst çubuktaki **Sanal Kamera** butonuna tıklayın ve WhatsApp, Zoom, Discord, Teams, OBS veya tarayıcınızdan **`PhoneCam Camera`** aygıtını seçin.

### Kontroller Özeti

| Bölüm | Sunulan Kontroller |
| :--- | :--- |
| **Üst Çubuk** | Bağlantı türü, **TLS güvenlik rozeti** ve gecikme (`ms`), canlı çözünürlük / kodek / FPS / bit hızı, telefon pil ve sıcaklığı, **Kamera / Mikrofon / Önizleme**, **Sanal Kamera**, **Video Kaydet**, **Fotoğraf Çek**, **Ekranı Karart**, **Sistem Tanılama**, **Bağlantıyı Kes**, **`TR/EN`** |
| **Kamera Sekmesi** | Lens seçimi, Çözünürlük ve FPS, Kodek (`H.264` / `HEVC`) ve Bit Hızı (`2–160 Mbps`), Yakınlaştırma sürgüsü + hazır adımlar, Fener + parlaklık sürgüsü, Döndürme (`0°–270°`) ve Yatay Aynalama |
| **Görüntü Sekmesi** | Otomatik / Manuel Odaklama + AF Kilidi + Dokunmatik Odak, Fiziksel Diyafram, EV Telafisi / Manuel ISO & Enstantane + AE Kilidi, Beyaz Dengesi + Kelvin (`2000K–10000K`) + AWB Kilidi, Sarsıntı Önleme (`OIS` / `EIS`) |
| **Ses & Sürücü Sekmesi** | Sürücü kur/güncelle/kaldır, Sanal Kamera çıkış çözünürlüğü + **GPU (`D3D11VA`) hızlandırma**, **Sesli MP4 Kayıt (AAC)** anahtarı, Canlı VU metre, Ses Kazancı (`%0–%250`), Mikrofon Kaynağı ve Mono/Stereo, PC Ses Çıkış Aygıtı, Uygulama Tercihleri (Otomatik Yeniden Bağlan, Sistem Tepsisi, Başlangıçta Aç, Global Kısayollar) |
| **Ayarlarım Sekmesi** | Mevcut kamera ayarlarını özel isimle profil olarak kaydetme, tek tıkla uygulama veya silme |
| **Mobil Uygulama** | 2×2 canlı durum kartı, **PC QR Kodunu Tara** tarayıcısı (fener + odak), TLS parmak izi rozeti, tek dokunuşla kopyalanan Wi-Fi IP:Port, 6 haneli PIN anahtarı, **Karart** ve **Kapat** |

### Gereksinimler ve Sorun Giderme

- **Gereksinimler**: Android **8.0+** telefon, Windows **10 / 11 (64-bit)** bilgisayar. `adb.exe` ve `ffmpeg.exe` uygulama içinden tek tıkla otomatik indirilebilir (ayrıca sistem `PATH` üzerindeki kurulumlar da otomatik tanınır).

| Sorun | Çözüm |
| :--- | :--- |
| **USB kablo ile telefon görünmüyor** | Telefonda **USB Hata Ayıklama**'nın açık olduğundan emin olun, telefonda çıkan izin uyarısını onaylayın ve **Sistem Tanılama** penceresinden ADB durumunu kontrol edin. |
| **Wi-Fi listesinde telefon çıkmıyor veya QR bağlanmıyor** | İki cihazın da aynı yerel ağda olduğunu kontrol edin; QR eşleştirme için Masaüstünde **Sistem Tanılama** penceresinden veya **Sürücüyü Kur** adımından Windows Güvenlik Duvarı kuralının eklendiğini doğrulayın. |
| **`PhoneCam Camera` WhatsApp'ta görünmüyor** | **Ses & Sürücü** sekmesinde **Sürücüyü Güncelle** uyarısı varsa tıklayıp WhatsApp'ı yeniden başlatın. |
| **Kamera açıkken fener parlaklık sürgüsü değişmiyor** | Bazı cihazların kamera HAL sürücüsü video sensörü açıkken LED akımını sabitler; üst çubuktan kamerayı kapatarak feneri bağımsız şekilde kademeli ayarlayabilirsiniz. |

---

## English

**PhoneCam** turns your Android phone into a wired (**USB**) or encrypted wireless (**Wi-Fi TLS**) **Windows webcam and live microphone** — complete with its own built-in **`PhoneCam Camera`** driver that works natively in WhatsApp Desktop, Microsoft Teams, Zoom, Discord, OBS Studio, Windows Camera, and web browsers without third-party virtual camera software.

### Highlights

- **Zero-Friction Setup & Built-In Diagnostics**:
  - Missing `adb.exe` or `ffmpeg.exe`? Download and verify official binaries via **SHA-256** in **1 click** right inside the app — no manual `PATH` configuration required.
  - Built-in **System Diagnostics** modal checks ADB, FFmpeg, Virtual Camera driver status, Windows Firewall rules, and network interfaces at a glance.
  - Clean **NSIS Uninstaller** automatically unregisters the Virtual Camera driver and removes firewall rules when uninstalled.
- **Built-In Windows Camera Driver (`PhoneCam Camera`) & GPU Hardware Decode**:
  - One-click installation right inside the desktop app enables native camera support across both **Windows 11 apps** (WhatsApp Desktop, Windows Camera, Store apps) and **32/64-bit desktop apps** (Zoom, Discord, Teams, OBS, Chrome/Edge).
  - Virtual camera decoding uses **Direct3D 11 (`D3D11VA`) GPU hardware acceleration** with automatic fallback to CPU decoding if unsupported.
- **USB, Reverse QR Pairing & TLS 1.2/1.3 Encrypted Wi-Fi**:
  - **USB Cable**: Ultra-low latency and maximum bandwidth for smooth 4K/8K streaming while keeping your phone charged.
  - **Reverse QR Wi-Fi Pairing**: Point your phone at the encrypted QR code displayed in PhoneCam Desktop to connect instantly — no IP typing or PIN entry needed.
  - **Wi-Fi TLS 1.2/1.3 Encryption**: All Wi-Fi streams are encrypted end-to-end with EC P-256 SHA-256 certificate fingerprint pinning (QR & mDNS TOFU), plus optional **6-digit PIN** protection.
  - **Auto-Reconnect & Remember Last Device**: Seamlessly reconnects on Wi-Fi drops while keeping the Virtual Camera alive in standby, and reconnects your last device in 1 click (or automatically on launch).
- **Full Hardware Camera Access & Live Controls**:
  - Automatically detects every lens (**Main, Ultra-Wide, Telephoto, Periscope, Front**), supported resolutions up to **8K**, frame rates from **15 to 240 FPS**, and hardware **H.264 / HEVC (H.265)** encoding up to **160 Mbps**.
  - Built-in GPU zoom pipeline delivers color-accurate zoom across every physical lens, plus live `0° / 90° / 180° / 270°` rotation and horizontal mirror.
  - Adjust **Tap-to-Focus**, **Manual Focus**, **Exposure** (EV or manual ISO & Shutter), **White Balance** presets or **Kelvin slider**, **AE / AF / AWB locks**, physical **Aperture**, **OIS/EIS stabilization**, **Flashlight brightness**, and saved **Presets**.
- **Audio-Enabled Zero-Copy MP4 Recording, System Tray & Global Hotkeys**:
  - Remux H.264/HEVC video (**zero-copy**) together with **48 kHz phone microphone audio (AAC 192 kbps)** directly into `.mp4`, or snap full-resolution `.png` photos (`%USERPROFILE%\Videos\PhoneCam`).
  - **System Tray** background mode, launch on Windows startup, and `AltGr`-safe **Global Hotkeys** (`Ctrl+Shift+F9` Camera, `Ctrl+Shift+F10` Mic, `Ctrl+Shift+F11` Record, `Ctrl+Shift+F12` Snapshot).
  - Full **English / Turkish (`EN` / `TR`)** localization across both Desktop and Android.

### Quick Start

1. **Install on Android**
   - Install `PhoneCam-Android-*.apk` from [Releases](../../releases) on any phone running **Android 8.0 or newer**.
   - Open **PhoneCam** and grant **Camera** and **Microphone** permissions *(notifications permission recommended on Android 13+)*.
2. **Launch Desktop & 1-Click Setup *(First Time Only)***
   - Run `PhoneCam Setup *.exe` (or the portable `.exe`) on Windows.
   - If prompted for missing tools, click **Download Missing Tools** (`adb.exe` & `ffmpeg.exe` are downloaded and verified by SHA-256 automatically).
   - Click **Install Driver** and approve the Administrator prompt so **`PhoneCam Camera`** registers system-wide.
3. **Connect Phone to PC**
   - **Option A — QR Code Wi-Fi *(Fastest Wireless)*:** Tap **Scan PC QR Code** on Android and point it at the QR code shown in PhoneCam Desktop.
   - **Option B — Auto Wi-Fi / Manual IP:** Your phone appears automatically on the same subnet (TLS encrypted), or connect using the **IP:Port** displayed on the phone screen.
   - **Option C — USB Cable *(Recommended for 4K/8K & lowest latency)*:** Enable **USB Debugging** on Android, plug in USB, accept the phone's RSA authorization prompt, and click **Connect**.
4. **Start the Virtual Camera**
   - Click **Virtual Camera** in the desktop top toolbar and select **`PhoneCam Camera`** in WhatsApp Desktop, Zoom, Discord, Microsoft Teams, OBS Studio, Windows Camera, or your browser.

### Requirements & Troubleshooting

- **Requirements**: Android **8.0+** phone, Windows **10 / 11 (64-bit)** PC. `adb.exe` and `ffmpeg.exe` can be installed in 1 click directly inside the desktop app (or detected automatically from `PATH`).

| Issue | Solution |
| :--- | :--- |
| **USB phone not detected** | Ensure **USB Debugging** is enabled, accept the RSA prompt on your phone, and check ADB status inside **System Diagnostics**. |
| **Phone doesn't appear on Wi-Fi or QR fails** | Confirm both devices are on the same local network (guest networks block peer-to-peer traffic) and verify Windows Firewall allows PhoneCam QR pairing in **System Diagnostics**. |
| **`PhoneCam Camera` missing in WhatsApp / Store apps** | Open **Audio & Driver**; if **Update Driver** is shown, click it once and restart WhatsApp or your browser. |
| **Torch brightness slider doesn't dim during video** | Some device camera HALs lock LED current while the video sensor is active. Turn off **Camera** from the top bar for standalone multi-level torch control. |

---

## Geliştiriciler İçin / For Developers

<details>
<summary>Mimari, Proje Yapısı, Testler ve Kaynak Koddan Derleme / Architecture, Project Structure, Tests & Build from Source</summary>

### Architecture

```mermaid
flowchart LR
    subgraph Android["Android App (Kotlin · Camera2 · OpenGL ES · MediaCodec · ZXing)"]
        CAP["CapabilityScanner (Camera2 ∩ MediaCodec)"]
        CAM["Camera2Controller + GlVideoSurfaceBridge"]
        ENC["HW H.264 / HEVC Encoder + 48 kHz Audio"]
        SRV["TLS 1.2/1.3 Stream Server + mDNS + QR Scanner"]
        CAP -. "Capabilities JSON" .-> SRV
        CAM --> ENC --> SRV
    end

    subgraph Link["Transport"]
        USB["USB (ADB Forward · Plain Loopback)"]
        WIFI["Wi-Fi LAN (TLS 1.2/1.3 · Cert Pinned / QR)"]
    end

    subgraph Desktop["Windows Desktop (Electron · React · Native C++)"]
        CORE["PhoneClient + QrPairingServer + Auto-Reconnect + Tray/Hotkeys"]
        TOOLS["SHA-256 ToolManager (ADB/FFmpeg) + Diagnostics"]
        UI["WebCodecs Preview + PC Audio Routing + TR/EN i18n"]
        BR["vcam-bridge.exe (Kernel Pipe + FFmpeg D3D11VA/CPU)"]
        DRV["PhoneCamDevices64/32.dll (Win11 MF + DirectShow)"]
        REC["Zero-Copy Video + Named Pipe AAC MP4 Recorder"]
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
├── .github/workflows/         # CI (MSVC + Desktop + Android) & tag-based Release workflow
├── shared/
│   └── protocol.md            # Binary packet framing, TLS & QR pairing protocol (v1.1)
├── android/                   # Android app (Kotlin, minSdk 26, Camera2, Compose, R8, JUnit)
├── native/
│   ├── common/                # Shared memory layout (PhoneCamVideoShm_v1)
│   ├── phonecam-dshow/        # Windows 11 MF Virtual Camera & 32/64-bit DirectShow driver
│   └── vcam-bridge/           # Native C++ kernel-pipe FFmpeg bridge (D3D11VA + CPU) & MF tool
└── desktop/                   # Windows Desktop app (Electron, React, TS, Tailwind, Node tests)
```

### Build & Test Commands

1. **Native Driver & Virtual Camera Bridge** *(Visual Studio MSVC x64/x86 + Windows 11 SDK)*:
```bat
cd native\phonecam-dshow
build.bat

cd ..\vcam-bridge
build.bat
copy ..\phonecam-dshow\bin\PhoneCamDevices64.dll bin\PhoneCamDevices64.dll
copy ..\phonecam-dshow\bin\PhoneCamDevices32.dll bin\PhoneCamDevices32.dll
```

2. **Android App (Tests, Debug & R8 Release APK)** *(JDK 17+ & Android SDK API 35)*:
```bat
cd android
gradlew.bat testDebugUnitTest assembleDebug assembleRelease
```
Optional Release Signing: provide `android/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`) or environment variables `PHONECAM_KEYSTORE_PATH`, `PHONECAM_KEYSTORE_PASSWORD`, `PHONECAM_KEY_ALIAS`, `PHONECAM_KEY_PASSWORD`.

3. **Windows Desktop App (Tests, Dev & Installer)** *(Node.js 20+)*:
```bat
cd desktop
npm ci
npm run typecheck
npm test
npm start
```
To package Windows NSIS installer & Portable `.exe`:
```bat
cd desktop
npm run dist:win
```

</details>

---

## License

Licensed under the [MIT License](LICENSE).
