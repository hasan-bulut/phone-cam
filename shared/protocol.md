# PhoneCam Wire Protocol Specification (v1.1)

PhoneCam uses a single unified TCP/TLS stream for both **USB (`adb forward tcp:9876 tcp:9876`)** and **Wi-Fi LAN (`<phone-ip>:9876` or reverse QR pairing on PC port `9877..9890`)** with a lightweight binary packet header carrying Video NAL units, Audio PCM frames, JSON control messages, and Ping/Pong latency probes.

---

## 1. Transport, Encryption & Discovery

- **Default Android Listener Port**: `9876`
- **USB Mode (Loopback Plain TCP)**:
  - Desktop runs `adb forward tcp:<localPort> tcp:9876` (one local port per connected Android serial).
  - Desktop connects plain TCP to `127.0.0.1:<localPort>` (USB cable is physically point-to-point; loopback skips TLS overhead for maximum 4K/8K throughput).
- **Wi-Fi Mode (TLS 1.2/1.3 Encrypted)**:
  - On first launch, Android generates a persistent self-signed **EC P-256 X.509 v3** certificate (`PKCS12`) and computes its 64-char uppercase hex **SHA-256 fingerprint**.
  - Android upgrades all non-loopback incoming connections on port `9876` to **TLS 1.2 / 1.3** (`useClientMode = false`).
  - Android advertises mDNS/NSD service `_phonecam._tcp.` on port `9876` with TXT records:
    - `name`: Device marketing name (e.g. `Galaxy S24 Ultra`)
    - `model`: `Build.MODEL`
    - `ver`: `1`
    - `pin`: `1` if PIN required, `0` otherwise
    - `tls`: `1` when TLS is active
    - `fp`: First 16 hex chars of the device's SHA-256 certificate fingerprint (used by Desktop for certificate pinning / TOFU verification)
  - Desktop connects via TLS (`minVersion: TLSv1.2`) and verifies the peer certificate's SHA-256 fingerprint prefix when provided via mDNS or saved device history (aborting with `ERR_TLS_FINGERPRINT_MISMATCH` on mismatch). When connecting unpinned to a legacy v1.0 phone without TLS, Desktop gracefully falls back to plain TCP.
  - Android displays its LAN IPv4 address for manual IP fallback when multicast discovery is blocked on the router.
- **Reverse QR Wi-Fi Pairing (PC -> Phone QR, TLS Pinned)**:
  - Desktop starts a local TLS server (`QrPairingServer`) on port `9877` (auto-falling back up to `9890` if busy) using its own persistent EC P-256 self-signed certificate and a 12-hex-char one-time `token`.
  - Desktop renders a QR code containing the compact URI:
    - `pc://<ip1>[,<ip2>]:<port>/<token>/<fp16>` (where `<fp16>` is the first 16 uppercase hex chars of Desktop's SHA-256 cert fingerprint; legacy `phonecam-pc://...` URIs are also accepted by Android).
  - Android scans the QR code with Camera2 + ZXing, opens a pinned TLS 1.2/1.3 client socket to the PC host(s), aborts immediately if Desktop's cert fingerprint does not match `<fp16>`, and sends a `PAIR_HELLO` control packet (`0x03`):
    ```json
    {
      "op": "PAIR_HELLO",
      "token": "<one-time-token>",
      "name": "Galaxy S24 Ultra"
    }
    ```
  - Desktop verifies `token` in constant time (`crypto.timingSafeEqual`), rotates the one-time token, adopts the live TLS socket into `PhoneClient`, and proceeds straight to `HELLO` (pre-authenticated — no PIN prompt needed since scanning the physical QR code proves proximity).

---

## 2. Binary Packet Framing

Every packet on the TCP stream starts with a **14-byte big-endian header**:

| Offset | Size | Type | Field | Description |
| :--- | :--- | :--- | :--- | :--- |
| `0` | 1 | `uint8` | `type` | Packet type (`0x01` Video, `0x02` Audio, `0x03` Control JSON, `0x04` Ping, `0x05` Pong, `0x06` Bye) |
| `1` | 1 | `uint8` | `flags` | Bitmask flags (see below) |
| `2` | 8 | `int64` | `timestampUs` | Presentation timestamp in microseconds (big-endian) |
| `10` | 4 | `uint32` | `payloadLen` | Payload length in bytes (max 16 MB) |
| `14` | `N` | `bytes` | `payload` | Packet payload of `payloadLen` bytes |

### Packet Types & Flags

- **`0x01` VIDEO**:
  - `flags & 0x01`: **Codec Config** (H.264 SPS/PPS or HEVC VPS/SPS/PPS Annex-B NAL units)
  - `flags & 0x02`: **Keyframe (IDR)**
  - `flags & 0x04`: **Codec is HEVC (H.265)** (when unset, codec is H.264/AVC)
  - `payload`: Annex-B byte stream (`00 00 00 01 ...`).
- **`0x02` AUDIO**:
  - `flags & 0x01`: Stereo (`2` channels); when unset, Mono (`1` channel).
  - `payload`: Raw signed 16-bit little-endian PCM (`s16le`) at `48000 Hz`.
- **`0x03` CONTROL**:
  - `flags`: `0`
  - `payload`: UTF-8 encoded JSON object with `{ "op": "<OPERATION>", ... }`.
- **`0x04` PING** (Desktop -> Android):
  - `timestampUs`: Desktop monotonic send time in microseconds.
  - `payloadLen`: `0`
- **`0x05` PONG** (Android -> Desktop):
  - Echoes back the exact `timestampUs` from the received `PING` so Desktop computes exact RTT latency.
- **`0x06` BYE** (Bidirectional):
  - Graceful disconnect notification sent before closing the TCP socket so the peer clears connected state in < 20ms.

---

## 3. Control JSON Messages (`0x03`)

### 3.1. Handshake & Authentication

**Desktop -> Android: `HELLO`**
```json
{
  "op": "HELLO",
  "clientName": "PhoneCam Desktop",
  "protocolVersion": 1,
  "pin": ""
}
```

**Android -> Desktop: `AUTH_REQUIRED` (only if PIN enabled and missing/wrong)**
```json
{
  "op": "AUTH_REQUIRED",
  "reason": "PIN_REQUIRED"
}
```

**Android -> Desktop: `CAPABILITIES`**
Sent immediately after successful `HELLO`. Describes every accessible camera and its true hardware intersection (`Camera2 ∩ MediaCodec`).

```json
{
  "op": "CAPABILITIES",
  "device": {
    "manufacturer": "Samsung",
    "model": "SM-S928B",
    "displayName": "Samsung SM-S928B",
    "androidVersion": "15",
    "sdkInt": 35
  },
  "supportedCodecs": ["h264", "hevc"],
  "audioSources": ["camcorder", "mic", "voice_communication", "unprocessed"],
  "cameras": [
    {
      "id": "0",
      "facing": "back",
      "label": "Back Wide (1x)",
      "isLogicalMultiCamera": true,
      "hardwareLevel": "FULL",
      "sensorOrientation": 90,
      "focalLengths": [6.3],
      "equivFocalMm": 23,
      "apertures": [1.7],
      "sensorMp": 200.0,
      "videoProfiles": [
        { "width": 7680, "height": 4320, "fpsList": [24, 30], "codecs": ["hevc"] },
        { "width": 3840, "height": 2160, "fpsList": [24, 30, 60], "codecs": ["h264", "hevc"] },
        { "width": 1920, "height": 1080, "fpsList": [24, 30, 60, 120], "codecs": ["h264", "hevc"] },
        { "width": 1280, "height": 720, "fpsList": [24, 30, 60], "codecs": ["h264", "hevc"] }
      ],
      "zoom": {
        "supported": true,
        "min": 0.6,
        "max": 10.0,
        "usesZoomRatio": true,
        "presets": [0.6, 1.0, 2.0, 3.0, 5.0, 10.0]
      },
      "focus": {
        "autoSupported": true,
        "tapToFocusSupported": true,
        "manualSupported": true,
        "minFocusDistance": 10.0
      },
      "exposure": {
        "compensationSupported": true,
        "evMin": -20,
        "evMax": 20,
        "evStep": 0.1,
        "aeLockSupported": true,
        "manualSupported": true,
        "isoMin": 50,
        "isoMax": 3200,
        "exposureTimeNsMin": 125000,
        "exposureTimeNsMax": 500000000
      },
      "whiteBalance": {
        "modes": ["auto", "daylight", "cloudy", "incandescent", "fluorescent", "manual"],
        "manualKelvinSupported": true,
        "kelvinMin": 2000,
        "kelvinMax": 10000,
        "awbLockSupported": true
      },
      "stabilization": {
        "oisSupported": true,
        "eisSupported": true,
        "previewEisSupported": true
      },
      "flash": {
        "supported": true,
        "strengthControlSupported": true,
        "inSessionStrengthSupported": true,
        "maxStrength": 5
      }
    }
  ],
  "currentState": { "...": "CameraSettings object" }
}
```

### 3.2. Stream & Live Parameter Control

**Desktop -> Android: `START_STREAM`**
```json
{
  "op": "START_STREAM",
  "settings": {
    "cameraId": "0",
    "videoEnabled": true,
    "width": 1920,
    "height": 1080,
    "fps": 60,
    "codec": "h264",
    "bitrateMbps": 20,
    "audioEnabled": true,
    "audioSource": "camcorder",
    "audioChannels": 1,
    "zoom": 1.0,
    "focusMode": "auto",
    "manualFocusDistance": 0.0,
    "afLock": false,
    "exposureMode": "auto",
    "evCompensation": 0,
    "aeLock": false,
    "iso": 200,
    "exposureTimeNs": 16666666,
    "awbMode": "auto",
    "awbLock": false,
    "kelvin": 5500,
    "stabilizationEnabled": true,
    "torchEnabled": false,
    "torchStrength": 1,
    "rotation": 0,
    "mirrorH": false,
    "screenDim": false
  }
}
```

**Desktop -> Android: `SET_PARAMS`** (Hot-reload without restarting stream for live controls; automatically triggers seamless reconfigure if `cameraId`, `width`, `height`, `fps`, `codec`, `audioEnabled`, `audioSource`, or `audioChannels` changed)
```json
{
  "op": "SET_PARAMS",
  "params": {
    "zoom": 5.0,
    "torchEnabled": true,
    "bitrateMbps": 35
  }
}
```

**Desktop -> Android: `TAP_FOCUS`**
Normalized coordinates `(0.0..1.0)` relative to the currently displayed video frame orientation.
```json
{
  "op": "TAP_FOCUS",
  "x": 0.5,
  "y": 0.5
}
```

**Desktop -> Android: `REQUEST_KEYFRAME`**
Forces immediate IDR frame from MediaCodec (useful when recording or virtual camera starts).
```json
{
  "op": "REQUEST_KEYFRAME"
}
```

**Desktop -> Android: `STOP_STREAM`**
```json
{
  "op": "STOP_STREAM"
}
```

### 3.3. State Sync & Telemetry (Android -> Desktop)

**`STATE_SYNC`**: Broadcast whenever settings change (from Desktop or Phone UI).
```json
{
  "op": "STATE_SYNC",
  "streaming": true,
  "settings": { "...": "CameraSettings" }
}
```

**`TELEMETRY`** (sent every 1000ms while streaming):
```json
{
  "op": "TELEMETRY",
  "actualFps": 59.8,
  "bitrateMbps": 24.3,
  "batteryPercent": 84,
  "batteryCharging": true,
  "batteryTempC": 34.2,
  "activeIso": 160,
  "activeExposureTimeNs": 16666666,
  "afState": "FOCUSED_LOCKED",
  "droppedFrames": 0
}
```

**`ERROR`**:
```json
{
  "op": "ERROR",
  "code": "CAMERA_IN_USE",
  "message": "Camera device is currently in use by another application."
}
```
