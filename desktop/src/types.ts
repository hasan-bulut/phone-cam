export type {
  ErrorCode,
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
  SavedDeviceInfo,
  AppSettings,
  QrPairingInfo,
  ToolItemStatus,
  ToolsStatus,
  ToolDownloadProgress,
  DiagnosticsReport,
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
