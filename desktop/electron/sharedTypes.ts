export type ErrorCode =
  | 'ERR_PIN_REQUIRED'
  | 'ERR_PIN_INVALID'
  | 'ERR_TOO_MANY_PIN_ATTEMPTS'
  | 'ERR_USB_DISCONNECTED'
  | 'ERR_PHONE_APP_NOT_RUNNING'
  | 'ERR_CONNECTION_TIMEOUT'
  | 'ERR_CONNECTION_LOST'
  | 'ERR_PROTOCOL_FRAMING'
  | 'ERR_FFMPEG_MISSING'
  | 'ERR_ADB_MISSING'
  | 'ERR_DRIVER_NOT_INSTALLED'
  | 'ERR_DRIVER_INSTALL_FAILED'
  | 'ERR_DRIVER_DLL_MISSING'
  | 'ERR_VCAM_BRIDGE_MISSING'
  | 'ERR_VCAM_EXITED'
  | 'ERR_RECORD_NO_PHONE'
  | 'ERR_RECORD_CAMERA_OFF'
  | 'ERR_TLS_FINGERPRINT_MISMATCH'
  | 'ERR_QR_PAIRING_FAILED'
  | 'ERR_TOOL_DOWNLOAD_FAILED'
  | 'ERR_TOOL_CHECKSUM_MISMATCH';

export interface DeviceInfo {
  manufacturer: string;
  model: string;
  displayName: string;
  androidVersion: string;
  sdkInt: number;
}

export interface VideoProfile {
  width: number;
  height: number;
  fpsList: number[];
  codecs: string[];
  fpsByCodec?: Record<string, number[]>;
}

export interface ZoomCapability {
  supported: boolean;
  min: number;
  max: number;
  usesZoomRatio: boolean;
  presets: number[];
}

export interface FocusCapability {
  autoSupported: boolean;
  tapToFocusSupported: boolean;
  manualSupported: boolean;
  minFocusDistance: number;
}

export interface ExposureCapability {
  compensationSupported: boolean;
  evMin: number;
  evMax: number;
  evStep: number;
  aeLockSupported: boolean;
  manualSupported: boolean;
  isoMin: number;
  isoMax: number;
  exposureTimeNsMin: number;
  exposureTimeNsMax: number;
}

export interface WhiteBalanceCapability {
  modes: string[];
  manualKelvinSupported: boolean;
  kelvinMin: number;
  kelvinMax: number;
  awbLockSupported?: boolean;
}

export interface StabilizationCapability {
  oisSupported: boolean;
  eisSupported: boolean;
  previewEisSupported: boolean;
}

export interface FlashCapability {
  supported: boolean;
  strengthControlSupported: boolean;
  inSessionStrengthSupported?: boolean;
  maxStrength: number;
  defaultStrength?: number;
}

export interface CameraCapability {
  id: string;
  facing: string;
  label: string;
  isLogicalMultiCamera: boolean;
  isPhysicalSubCamera?: boolean;
  parentLogicalId?: string;
  hardwareLevel: string;
  sensorOrientation: number;
  focalLengths: number[];
  equivFocalMm?: number;
  apertures?: number[];
  sensorMp?: number;
  videoProfiles: VideoProfile[];
  zoom: ZoomCapability;
  focus: FocusCapability;
  exposure: ExposureCapability;
  whiteBalance: WhiteBalanceCapability;
  stabilization: StabilizationCapability;
  flash: FlashCapability;
}

export interface DeviceCapabilities {
  device: DeviceInfo;
  supportedCodecs: string[];
  audioSources: string[];
  cameras: CameraCapability[];
  currentState?: CameraSettings;
}

export interface CameraSettings {
  cameraId: string;
  videoEnabled: boolean;
  width: number;
  height: number;
  fps: number;
  codec: string;
  bitrateMbps: number;
  audioEnabled: boolean;
  audioSource: string;
  audioChannels: number;
  zoom: number;
  focusMode: 'auto' | 'manual';
  manualFocusDistance: number;
  afLock: boolean;
  exposureMode: 'auto' | 'manual';
  evCompensation: number;
  aeLock: boolean;
  iso: number;
  exposureTimeNs: number;
  awbMode: string;
  awbLock?: boolean;
  kelvin: number;
  aperture?: number;
  stabilizationEnabled: boolean;
  torchEnabled: boolean;
  torchStrength: number;
  rotation: number;
  mirrorH: boolean;
  screenDim: boolean;
}

export interface TelemetryData {
  actualFps: number;
  bitrateMbps: number;
  batteryPercent: number;
  batteryCharging: boolean;
  batteryTempC: number;
  activeIso: number;
  activeExposureTimeNs: number;
  afState: string;
  droppedFrames: number;
  latencyMs?: number;
}

export interface DiscoveredDevice {
  id: string;
  name: string;
  transport: 'usb' | 'wifi';
  serial?: string;
  usbStatus?: 'device' | 'unauthorized' | 'offline';
  host?: string;
  port?: number;
  pinRequired?: boolean;
  tlsSupported?: boolean;
  certFingerprint?: string;
}

export interface SavedDeviceInfo {
  transport: 'usb' | 'wifi';
  name: string;
  serial?: string;
  host?: string;
  port?: number;
  certFingerprint?: string;
}

export interface AppSettings {
  autoConnectLastDevice: boolean;
  autoReconnect: boolean;
  minimizeToTray: boolean;
  startWithWindows: boolean;
  recordAudio: boolean;
  vcamHardwareDecode: boolean;
  hotkeysEnabled: boolean;
  lastDevice: SavedDeviceInfo | null;
  trustedFingerprints: Record<string, string>;
}

export interface QrPairingInfo {
  ips: string[];
  selectedIp: string;
  port: number;
  token: string;
  certFingerprint: string;
  shortFingerprint: string;
  uri: string;
  qrDataUrl?: string;
}

export interface ToolItemStatus {
  name: 'adb' | 'ffmpeg';
  installed: boolean;
  managed: boolean;
  path: string | null;
  version?: string;
  hwAccels?: string[];
}

export interface ToolsStatus {
  adb: ToolItemStatus;
  ffmpeg: ToolItemStatus;
  downloading: 'adb' | 'ffmpeg' | null;
}

export interface ToolDownloadProgress {
  tool: 'adb' | 'ffmpeg';
  stage: 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';
  percent: number;
  downloadedBytes?: number;
  totalBytes?: number;
  errorCode?: ErrorCode;
  error?: string;
}

export interface DiagnosticsReport {
  timestamp: string;
  appVersion: string;
  osPlatform: string;
  osRelease: string;
  adb: ToolItemStatus;
  ffmpeg: ToolItemStatus;
  driver: VirtualCamStatus;
  frameServerRunning: boolean | null;
  firewallRulePresent: boolean | null;
  lanIps: string[];
  recentLogs: string[];
}

export interface CameraPreset {
  id: string;
  name: string;
  createdAt: number;
  settings: Partial<CameraSettings>;
}

export interface VirtualCamStatus {
  active: boolean;
  driverInstalled: boolean;
  cameraDriverInstalled: boolean;
  mfCameraInstalled?: boolean;
  driver32Installed?: boolean;
  driverNeedsUpdate?: boolean;
  hwAccelActive?: boolean;
  width: number;
  height: number;
  fps: number;
  errorCode?: ErrorCode;
  error?: string;
}

export interface RecordingStatus {
  recording: boolean;
  filePath?: string;
  durationSec: number;
  sizeBytes: number;
  hasAudio?: boolean;
  errorCode?: ErrorCode;
  error?: string;
}

export interface ConnectionStatus {
  state: 'disconnected' | 'connecting' | 'reconnecting' | 'auth_required' | 'connected' | 'streaming';
  transport?: 'usb' | 'wifi';
  targetLabel?: string;
  encrypted?: boolean;
  tlsFingerprint?: string;
  reconnectAttempt?: number;
  reconnectMaxAttempts?: number;
  errorCode?: ErrorCode;
  error?: string;
}
