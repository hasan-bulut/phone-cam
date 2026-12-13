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
}

export interface StabilizationCapability {
  oisSupported: boolean;
  eisSupported: boolean;
  previewEisSupported: boolean;
}

export interface FlashCapability {
  supported: boolean;
  strengthControlSupported: boolean;
  maxStrength: number;
  defaultStrength?: number;
}

export interface CameraCapability {
  id: string;
  facing: string;
  label: string;
  isLogicalMultiCamera: boolean;
  hardwareLevel: string;
  sensorOrientation: number;
  focalLengths: number[];
  videoProfiles: VideoProfile[];
  zoom: ZoomCapability;
  focus: FocusCapability;
  exposure: ExposureCapability;
  whiteBalance: WhiteBalanceCapability;
  stabilization: StabilizationCapability;
  flash: FlashCapability;
  antiBandingModes: string[];
  noiseReductionModes: string[];
  edgeModes: string[];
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
  keyframeIntervalSec: number;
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
  kelvin: number;
  oisEnabled: boolean;
  eisEnabled: boolean;
  torchEnabled: boolean;
  torchStrength: number;
  antiBanding: string;
  noiseReduction: string;
  edgeMode: string;
  rotation: number;
  mirrorH: boolean;
  mirrorV: boolean;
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
}

export interface CameraPreset {
  id: string;
  name: string;
  createdAt: number;
  settings: Partial<CameraSettings>;
}

export interface VirtualCamStatus {
  active: boolean;
  backend: 'phonecam' | 'obs' | 'unity' | 'none';
  availableBackends: Array<'phonecam' | 'obs' | 'unity'>;
  phonecamDriverInstalled: boolean;
  audioBridgeActive: boolean;
  width: number;
  height: number;
  fps: number;
  error?: string;
}

export interface QrPairingInfo {
  ips: string[];
  selectedIp: string;
  port: number;
  token: string;
  uri: string;
}

export interface RecordingStatus {
  recording: boolean;
  filePath?: string;
  durationSec: number;
  sizeBytes: number;
  error?: string;
}

export interface ConnectionStatus {
  state: 'disconnected' | 'connecting' | 'auth_required' | 'connected' | 'streaming';
  transport?: 'usb' | 'wifi';
  targetLabel?: string;
  error?: string;
}
