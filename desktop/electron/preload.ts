import { contextBridge, ipcRenderer } from 'electron';
import {
  CameraPreset,
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiscoveredDevice,
  QrPairingInfo,
  RecordingStatus,
  TelemetryData,
  VirtualCamStatus,
} from './sharedTypes';

export interface PhoneCamApi {
  getDevices: () => Promise<DiscoveredDevice[]>;
  refreshDevices: () => Promise<DiscoveredDevice[]>;
  getQrPairingInfo: () => Promise<QrPairingInfo>;
  setQrIp: (ip: string) => Promise<QrPairingInfo>;
  regenerateQrToken: () => Promise<QrPairingInfo>;
  allowQrFirewall: () => Promise<{ ok: boolean; error?: string }>;
  openExternalUrl: (url: string) => Promise<void>;
  connectUsb: (serial: string, pin?: string) => Promise<{ ok: boolean; error?: string }>;
  connectWifi: (host: string, port: number, pin?: string) => Promise<{ ok: boolean; error?: string }>;
  submitPin: (pin: string) => Promise<void>;
  disconnect: () => Promise<void>;
  startStream: (settings?: Partial<CameraSettings>) => Promise<void>;
  stopStream: () => Promise<void>;
  setParams: (params: Partial<CameraSettings>) => Promise<void>;
  tapFocus: (x: number, y: number) => Promise<void>;
  requestKeyframe: () => Promise<void>;

  // Virtual camera & standalone driver
  getVcamStatus: () => Promise<VirtualCamStatus>;
  startVcam: (opts: {
    width: number;
    height: number;
    fps: number;
    backend?: 'phonecam' | 'obs' | 'unity';
    mirrorH?: boolean;
    mirrorV?: boolean;
    rotation?: number;
  }) => Promise<VirtualCamStatus>;
  stopVcam: () => Promise<VirtualCamStatus>;
  installPhoneCamDriver: () => Promise<{ ok: boolean; error?: string; status: VirtualCamStatus }>;
  uninstallPhoneCamDriver: () => Promise<{ ok: boolean; error?: string; status: VirtualCamStatus }>;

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

  // Demo / Simulator mode
  loadDemoProfile: (profile: 'flagship' | 'midrange') => Promise<void>;

  // Event listeners
  onDevices: (cb: (devices: DiscoveredDevice[]) => void) => () => void;
  onConnectionStatus: (cb: (status: ConnectionStatus) => void) => () => void;
  onCapabilities: (cb: (caps: DeviceCapabilities) => void) => () => void;
  onStateSync: (cb: (data: { streaming: boolean; settings: CameraSettings }) => void) => () => void;
  onTelemetry: (cb: (data: TelemetryData) => void) => () => void;
  onPhoneError: (cb: (err: { code: string; message: string }) => void) => () => void;
  onVcamStatus: (cb: (status: VirtualCamStatus) => void) => () => void;
  onRecordingStatus: (cb: (status: RecordingStatus) => void) => () => void;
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
  getQrPairingInfo: () => ipcRenderer.invoke('qr:getInfo'),
  setQrIp: (ip) => ipcRenderer.invoke('qr:setIp', ip),
  regenerateQrToken: () => ipcRenderer.invoke('qr:regenerate'),
  allowQrFirewall: () => ipcRenderer.invoke('qr:allowFirewall'),
  openExternalUrl: (url) => ipcRenderer.invoke('external:openUrl', url),
  connectUsb: (serial, pin) => ipcRenderer.invoke('connect:usb', { serial, pin }),
  connectWifi: (host, port, pin) => ipcRenderer.invoke('connect:wifi', { host, port, pin }),
  submitPin: (pin) => ipcRenderer.invoke('connect:pin', pin),
  disconnect: () => ipcRenderer.invoke('connect:disconnect'),
  startStream: (settings) => ipcRenderer.invoke('stream:start', settings),
  stopStream: () => ipcRenderer.invoke('stream:stop'),
  setParams: (params) => ipcRenderer.invoke('stream:setParams', params),
  tapFocus: (x, y) => ipcRenderer.invoke('stream:tapFocus', { x, y }),
  requestKeyframe: () => ipcRenderer.invoke('stream:requestKeyframe'),

  getVcamStatus: () => ipcRenderer.invoke('vcam:status'),
  startVcam: (opts) => ipcRenderer.invoke('vcam:start', opts),
  stopVcam: () => ipcRenderer.invoke('vcam:stop'),
  installPhoneCamDriver: () => ipcRenderer.invoke('vcam:installDriver'),
  uninstallPhoneCamDriver: () => ipcRenderer.invoke('vcam:uninstallDriver'),

  getRecordingStatus: () => ipcRenderer.invoke('rec:status'),
  startRecording: () => ipcRenderer.invoke('rec:start'),
  stopRecording: () => ipcRenderer.invoke('rec:stop'),
  saveSnapshot: (dataUrl) => ipcRenderer.invoke('rec:snapshot', dataUrl),
  openMediaFolder: () => ipcRenderer.invoke('rec:openFolder'),

  listPresets: () => ipcRenderer.invoke('presets:list'),
  savePreset: (name, settings) => ipcRenderer.invoke('presets:save', { name, settings }),
  deletePreset: (id) => ipcRenderer.invoke('presets:delete', id),

  loadDemoProfile: (profile) => ipcRenderer.invoke('demo:load', profile),

  onDevices: (cb) => subscribe('event:devices', cb),
  onConnectionStatus: (cb) => subscribe('event:connection', cb),
  onCapabilities: (cb) => subscribe('event:capabilities', cb),
  onStateSync: (cb) => subscribe('event:stateSync', cb),
  onTelemetry: (cb) => subscribe('event:telemetry', cb),
  onPhoneError: (cb) => subscribe('event:phoneError', cb),
  onVcamStatus: (cb) => subscribe('event:vcamStatus', cb),
  onRecordingStatus: (cb) => subscribe('event:recordingStatus', cb),
  onVideoPacket: (cb) => subscribe('event:video', cb),
  onAudioPacket: (cb) => subscribe('event:audio', cb),
};

contextBridge.exposeInMainWorld('phonecam', api);
