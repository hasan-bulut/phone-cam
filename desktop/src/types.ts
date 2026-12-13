export type {
  DeviceInfo,
  VideoProfile,
  ZoomCapability,
  FocusCapability,
  ExposureCapability,
  WhiteBalanceCapability,
  StabilizationCapability,
  FlashCapability,
  CameraCapability,
  DeviceCapabilities,
  CameraSettings,
  TelemetryData,
  DiscoveredDevice,
  QrPairingInfo,
  CameraPreset,
  VirtualCamStatus,
  RecordingStatus,
  ConnectionStatus,
} from '../electron/sharedTypes';

import type { PhoneCamApi } from '../electron/preload';

declare global {
  interface Window {
    phonecam: PhoneCamApi;
  }
}
