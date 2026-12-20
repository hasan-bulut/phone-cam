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
  width: number;
  height: number;
  fps: number;
  error?: string;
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
