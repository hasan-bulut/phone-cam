import { contextBridge, ipcRenderer } from 'electron';
import {
  AppSettings,
  CameraPreset,
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiagnosticsReport,
  DiscoveredDevice,
  ErrorCode,
  QrPairingInfo,
  RecordingStatus,
  TelemetryData,
  ToolDownloadProgress,
  ToolsStatus,
  VirtualCamStatus,
} from './sharedTypes';

export interface PhoneCamApi {
  getDevices: () => Promise<DiscoveredDevice[]>;
  refreshDevices: () => Promise<DiscoveredDevice[]>;
  connectUsb: (serial: string, pin?: string) => Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string }>;
  connectWifi: (
    host: string,
    port: number,
    pin?: string,
    expectedFingerprint?: string
  ) => Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string }>;
  submitPin: (pin: string) => Promise<void>;
  cancelReconnect: () => Promise<void>;
  disconnect: () => Promise<void>;
  startStream: (settings?: Partial<CameraSettings>) => Promise<void>;
  stopStream: () => Promise<void>;
  setParams: (params: Partial<CameraSettings>) => Promise<void>;
  setPreviewEnabled: (enabled: boolean) => Promise<void>;
  tapFocus: (x: number, y: number) => Promise<void>;
  requestKeyframe: () => Promise<void>;

  // QR Reverse Wi-Fi Pairing
  getQrPairingInfo: () => Promise<QrPairingInfo>;
  setQrPairingIp: (ip: string) => Promise<QrPairingInfo>;
  regenerateQrPairing: () => Promise<QrPairingInfo>;

  // Tools & Diagnostics
  getToolsStatus: (forceRefresh?: boolean) => Promise<ToolsStatus>;
  downloadTool: (tool: 'adb' | 'ffmpeg') => Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string; status: ToolsStatus }>;
  runDiagnostics: () => Promise<DiagnosticsReport>;
  exportDiagnosticsLog: () => Promise<{ ok: boolean; filePath?: string; error?: string }>;

  // App Settings & Language sync
  getAppSettings: () => Promise<AppSettings>;
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  setAppLang: (lang: 'tr' | 'en') => Promise<void>;

  // Built-in PhoneCam Camera driver
  getVcamStatus: () => Promise<VirtualCamStatus>;
  startVcam: (opts: {
    width: number;
    height: number;
    fps: number;
    mirrorH?: boolean;
    rotation?: number;
  }) => Promise<VirtualCamStatus>;
  stopVcam: () => Promise<VirtualCamStatus>;
  installDriver: () => Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string; status: VirtualCamStatus }>;
  uninstallDriver: () => Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string; status: VirtualCamStatus }>;

  // Recording & Snapshot
  getRecordingStatus: () => Promise<RecordingStatus>;
  startRecording: () => Promise<RecordingStatus>;
  stopRecording: () => Promise<RecordingStatus>;
  saveSnapshot: (dataUrl: string) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
  openMediaFolder: () => Promise<void>;

  // Presets
  listPresets: () => Promise<CameraPreset[]>;
  savePreset: (name: string, settings: Partial<CameraSettings>) => Promise<CameraPreset[]>;
  deletePreset: (id: string) => Promise<CameraPreset[]>;

  // Event listeners
  onDevices: (cb: (devices: DiscoveredDevice[]) => void) => () => void;
  onConnectionStatus: (cb: (status: ConnectionStatus) => void) => () => void;
  onCapabilities: (cb: (caps: DeviceCapabilities) => void) => () => void;
  onStateSync: (cb: (data: { streaming: boolean; settings: CameraSettings }) => void) => () => void;
  onTelemetry: (cb: (data: TelemetryData) => void) => () => void;
  onPhoneError: (cb: (err: { code: string; message: string }) => void) => () => void;
  onVcamStatus: (cb: (status: VirtualCamStatus) => void) => () => void;
  onRecordingStatus: (cb: (status: RecordingStatus) => void) => () => void;
  onToolsStatus: (cb: (status: ToolsStatus) => void) => () => void;
  onToolProgress: (cb: (progress: ToolDownloadProgress) => void) => () => void;
  onAppSettings: (cb: (settings: AppSettings) => void) => () => void;
  onShortcutSnapshot: (cb: () => void) => () => void;
  onVideoPacket: (cb: (pkt: { flags: number; timestampUs: number; data: Uint8Array }) => void) => () => void;
  onAudioPacket: (cb: (pkt: { flags: number; timestampUs: number; data: Uint8Array }) => void) => () => void;
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: PhoneCamApi = {
  getDevices: () => ipcRenderer.invoke('devices:get'),
  refreshDevices: () => ipcRenderer.invoke('devices:refresh'),
  connectUsb: (serial, pin) => ipcRenderer.invoke('connect:usb', { serial, pin }),
  connectWifi: (host, port, pin, expectedFingerprint) =>
    ipcRenderer.invoke('connect:wifi', { host, port, pin, expectedFingerprint }),
  submitPin: (pin) => ipcRenderer.invoke('connect:pin', pin),
  cancelReconnect: () => ipcRenderer.invoke('connect:cancelReconnect'),
  disconnect: () => ipcRenderer.invoke('connect:disconnect'),
  startStream: (settings) => ipcRenderer.invoke('stream:start', settings),
  stopStream: () => ipcRenderer.invoke('stream:stop'),
  setParams: (params) => ipcRenderer.invoke('stream:setParams', params),
  setPreviewEnabled: (enabled) => ipcRenderer.invoke('stream:setPreview', enabled),
  tapFocus: (x, y) => ipcRenderer.invoke('stream:tapFocus', { x, y }),
  requestKeyframe: () => ipcRenderer.invoke('stream:requestKeyframe'),

  getQrPairingInfo: () => ipcRenderer.invoke('qr:getInfo'),
  setQrPairingIp: (ip) => ipcRenderer.invoke('qr:setIp', ip),
  regenerateQrPairing: () => ipcRenderer.invoke('qr:regenerate'),

  getToolsStatus: (forceRefresh) => ipcRenderer.invoke('tools:status', Boolean(forceRefresh)),
  downloadTool: (tool) => ipcRenderer.invoke('tools:download', tool),
  runDiagnostics: () => ipcRenderer.invoke('diagnostics:run'),
  exportDiagnosticsLog: () => ipcRenderer.invoke('diagnostics:export'),

  getAppSettings: () => ipcRenderer.invoke('settings:get'),
  updateAppSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  setAppLang: (lang) => ipcRenderer.invoke('app:setLang', lang),

  getVcamStatus: () => ipcRenderer.invoke('vcam:status'),
  startVcam: (opts) => ipcRenderer.invoke('vcam:start', opts),
  stopVcam: () => ipcRenderer.invoke('vcam:stop'),
  installDriver: () => ipcRenderer.invoke('vcam:installDriver'),
  uninstallDriver: () => ipcRenderer.invoke('vcam:uninstallDriver'),

  getRecordingStatus: () => ipcRenderer.invoke('rec:status'),
  startRecording: () => ipcRenderer.invoke('rec:start'),
  stopRecording: () => ipcRenderer.invoke('rec:stop'),
  saveSnapshot: (dataUrl) => ipcRenderer.invoke('rec:snapshot', dataUrl),
  openMediaFolder: () => ipcRenderer.invoke('rec:openFolder'),

  listPresets: () => ipcRenderer.invoke('presets:list'),
  savePreset: (name, settings) => ipcRenderer.invoke('presets:save', { name, settings }),
  deletePreset: (id) => ipcRenderer.invoke('presets:delete', id),

  onDevices: (cb) => subscribe('event:devices', cb),
  onConnectionStatus: (cb) => subscribe('event:connection', cb),
  onCapabilities: (cb) => subscribe('event:capabilities', cb),
  onStateSync: (cb) => subscribe('event:stateSync', cb),
  onTelemetry: (cb) => subscribe('event:telemetry', cb),
  onPhoneError: (cb) => subscribe('event:phoneError', cb),
  onVcamStatus: (cb) => subscribe('event:vcamStatus', cb),
  onRecordingStatus: (cb) => subscribe('event:recordingStatus', cb),
  onToolsStatus: (cb) => subscribe('event:toolsStatus', cb),
  onToolProgress: (cb) => subscribe('event:toolProgress', cb),
  onAppSettings: (cb) => subscribe('event:appSettings', cb),
  onShortcutSnapshot: (cb) => subscribe('event:shortcutSnapshot', () => cb()),
  onVideoPacket: (cb) => subscribe('event:video', cb),
  onAudioPacket: (cb) => subscribe('event:audio', cb),
};

contextBridge.exposeInMainWorld('phonecam', api);
