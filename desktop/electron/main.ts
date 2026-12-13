import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import net from 'net';
import path from 'path';
import { AdbManager } from './transport/adbManager';
import { WifiDiscovery } from './transport/wifiDiscovery';
import { PhoneClient } from './transport/phoneClient';
import { QrPairingServer } from './transport/qrPairingServer';
import { VirtualCamManager } from './vcam/vcamManager';
import { RecorderManager } from './recorder/recorderManager';
import { PresetStore } from './presets/presetStore';
import {
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiscoveredDevice,
} from './sharedTypes';

let mainWindow: BrowserWindow | null = null;
let adbManager: AdbManager;
let wifiDiscovery: WifiDiscovery;
let qrPairingServer: QrPairingServer;
let phoneClient: PhoneClient;
let vcamManager: VirtualCamManager;
let recorderManager: RecorderManager;
let presetStore: PresetStore;

let currentConnection: ConnectionStatus = { state: 'disconnected' };
let currentSettings: CameraSettings | null = null;
let connectedUsbSerial: string | null = null;

function sendToRenderer(channel: string, payload: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function broadcastDevices() {
  const combined: DiscoveredDevice[] = [
    ...adbManager.getDevices(),
    ...wifiDiscovery.getDevices(),
  ];
  sendToRenderer('event:devices', combined);
}

function updateConnection(next: ConnectionStatus) {
  currentConnection = next;
  sendToRenderer('event:connection', next);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#090D16',
    title: 'PhoneCam Studio',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  const isDev = !app.isPackaged && Boolean(process.env.VITE_DEV_SERVER_URL || process.env.NODE_ENV === 'development');
  if (isDev) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173');
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function setupServices() {
  const resPath = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  adbManager = new AdbManager(resPath);
  wifiDiscovery = new WifiDiscovery();
  qrPairingServer = new QrPairingServer();
  phoneClient = new PhoneClient();
  vcamManager = new VirtualCamManager(resPath);
  recorderManager = new RecorderManager(resPath);
  presetStore = new PresetStore(app.getPath('userData'));

  adbManager.on('devices', (usbDevs: DiscoveredDevice[]) => {
    broadcastDevices();
    // Instant USB unplug detection so PC never stays stuck thinking phone is connected
    if (connectedUsbSerial && phoneClient.isConnected()) {
      const stillOnline = usbDevs.some((d) => d.serial === connectedUsbSerial && d.usbStatus === 'device');
      if (!stillOnline) {
        connectedUsbSerial = null;
        phoneClient.disconnect();
        void recorderManager.stopRecording();
        recorderManager.resetStreamState();
        vcamManager.stop();
        vcamManager.stopAudioBridge();
        vcamManager.resetStreamState();
        updateConnection({ state: 'disconnected', error: 'USB kablo bağlantısı kesildi' });
      }
    }
  });
  wifiDiscovery.on('devices', broadcastDevices);

  // Reverse QR Pairing: phone scanned the QR displayed on PC and dialed into us!
  qrPairingServer.on(
    'paired',
    ({
      socket,
      remoteIp,
      phoneName,
      leftover,
    }: {
      socket: net.Socket;
      remoteIp: string;
      phoneName: string;
      leftover: Buffer;
    }) => {
      connectedUsbSerial = null;
      updateConnection({
        state: 'connecting',
        transport: 'wifi',
        targetLabel: `Wi-Fi QR (${phoneName || remoteIp})`,
      });
      phoneClient.adoptSocket(socket, leftover);
    }
  );

  adbManager.startPolling(2000);
  wifiDiscovery.start();
  qrPairingServer.start(9877);

  phoneClient.on('connected', () => {
    updateConnection({ ...currentConnection, state: 'connected', error: undefined });
  });

  phoneClient.on('auth_required', (reason: string) => {
    updateConnection({
      ...currentConnection,
      state: 'auth_required',
      error: reason === 'PIN_INVALID' ? 'Hatalı PIN kodu' : 'PIN gerekli',
    });
  });

  phoneClient.on('capabilities', (caps: DeviceCapabilities) => {
    if (caps.currentState) {
      currentSettings = caps.currentState;
    }
    updateConnection({ ...currentConnection, state: 'connected', error: undefined });
    sendToRenderer('event:capabilities', caps);
    phoneClient.startStream(caps.currentState);
  });

  phoneClient.on('state_sync', (data: { streaming: boolean; settings: CameraSettings }) => {
    currentSettings = data.settings;
    if (!data.settings.videoEnabled) {
      vcamManager.resetStreamState();
      if (recorderManager.getStatus().recording) {
        void recorderManager.stopRecording();
      }
    }
    if (!data.settings.audioEnabled) {
      vcamManager.stopAudioBridge();
    }
    updateConnection({
      ...currentConnection,
      state: data.streaming ? 'streaming' : 'connected',
    });
    sendToRenderer('event:stateSync', data);
  });

  phoneClient.on('telemetry', (tel) => {
    sendToRenderer('event:telemetry', tel);
  });

  phoneClient.on('phone_error', (err) => {
    sendToRenderer('event:phoneError', err);
  });

  phoneClient.on('error', (msg: string) => {
    updateConnection({ ...currentConnection, error: msg });
  });

  phoneClient.on('disconnected', () => {
    connectedUsbSerial = null;
    void recorderManager.stopRecording();
    recorderManager.resetStreamState();
    vcamManager.stop();
    vcamManager.stopAudioBridge();
    vcamManager.resetStreamState();
    updateConnection({ state: 'disconnected' });
  });

  // 3-way Video Tee (Preview + VirtualCam + Zero-Copy MP4 Recorder)
  phoneClient.on('video', (pkt) => {
    vcamManager.feedVideoPacket(pkt.flags, pkt.data);
    recorderManager.feedVideoPacket(pkt.flags, pkt.data);
    sendToRenderer('event:video', {
      flags: pkt.flags,
      timestampUs: pkt.timestampUs,
      data: new Uint8Array(pkt.data.buffer, pkt.data.byteOffset, pkt.data.byteLength),
    });
  });

  // 2-way Audio Tee (DirectShow PhoneCam Microphone SHM + Renderer WebAudio Output/VU)
  phoneClient.on('audio', (pkt) => {
    vcamManager.feedAudioPacket(pkt.flags, pkt.data);
    sendToRenderer('event:audio', {
      flags: pkt.flags,
      timestampUs: pkt.timestampUs,
      data: new Uint8Array(pkt.data.buffer, pkt.data.byteOffset, pkt.data.byteLength),
    });
  });

  vcamManager.on('status', (st) => sendToRenderer('event:vcamStatus', st));
  recorderManager.on('status', (st) => sendToRenderer('event:recordingStatus', st));
}

function setupIpc() {
  ipcMain.handle('devices:get', () => [
    ...adbManager.getDevices(),
    ...wifiDiscovery.getDevices(),
  ]);

  ipcMain.handle('devices:refresh', async () => {
    await adbManager.pollNow();
    return [...adbManager.getDevices(), ...wifiDiscovery.getDevices()];
  });

  ipcMain.handle('qr:getInfo', () => qrPairingServer.getInfoAsync());
  ipcMain.handle('qr:setIp', (_e, ip: string) => qrPairingServer.setSelectedIp(ip));
  ipcMain.handle('qr:regenerate', () => qrPairingServer.regenerateToken());
  ipcMain.handle('qr:allowFirewall', () => vcamManager.allowQrFirewallPorts());
  ipcMain.handle('external:openUrl', async (_e, url: string) => {
    if (typeof url === 'string' && url.startsWith('https://')) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('connect:usb', async (_e, { serial, pin }: { serial: string; pin?: string }) => {
    try {
      connectedUsbSerial = serial;
      updateConnection({ state: 'connecting', transport: 'usb', targetLabel: `USB (${serial})` });
      const localPort = await adbManager.forwardPort(serial, 9876);
      await phoneClient.connect('127.0.0.1', localPort, pin || '');
      return { ok: true };
    } catch (err) {
      connectedUsbSerial = null;
      const msg = err instanceof Error ? err.message : String(err);
      updateConnection({ state: 'disconnected', error: msg });
      return { ok: false, error: msg };
    }
  });

  ipcMain.handle('connect:wifi', async (_e, { host, port, pin }: { host: string; port: number; pin?: string }) => {
    try {
      connectedUsbSerial = null;
      updateConnection({ state: 'connecting', transport: 'wifi', targetLabel: `Wi-Fi (${host}:${port})` });
      await phoneClient.connect(host.trim(), port || 9876, pin || '');
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateConnection({ state: 'disconnected', error: msg });
      return { ok: false, error: msg };
    }
  });

  ipcMain.handle('connect:pin', (_e, pin: string) => {
    phoneClient.sendPin(pin);
  });

  ipcMain.handle('connect:disconnect', async () => {
    connectedUsbSerial = null;
    await recorderManager.stopRecording();
    recorderManager.resetStreamState();
    vcamManager.stop();
    vcamManager.stopAudioBridge();
    vcamManager.resetStreamState();
    phoneClient.disconnect();
    updateConnection({ state: 'disconnected' });
  });

  ipcMain.handle('stream:start', (_e, settings?: Partial<CameraSettings>) => {
    phoneClient.startStream(settings);
  });

  ipcMain.handle('stream:stop', () => {
    phoneClient.stopStream();
  });

  ipcMain.handle('stream:setParams', (_e, params: Partial<CameraSettings>) => {
    if (currentSettings) {
      currentSettings = { ...currentSettings, ...params };
      if (
        params.rotation !== undefined ||
        params.mirrorH !== undefined ||
        params.mirrorV !== undefined
      ) {
        const restarted = vcamManager.updateTransform({
          rotation: currentSettings.rotation,
          mirrorH: currentSettings.mirrorH,
          mirrorV: currentSettings.mirrorV,
        });
        if (restarted) {
          phoneClient.requestKeyframe();
        }
      }
      if (params.videoEnabled === false) {
        vcamManager.resetStreamState();
        if (recorderManager.getStatus().recording) {
          void recorderManager.stopRecording();
        }
      }
      if (params.audioEnabled === false) {
        vcamManager.stopAudioBridge();
      }
    }
    phoneClient.setParams(params);
  });

  ipcMain.handle('stream:tapFocus', (_e, { x, y }: { x: number; y: number }) => {
    phoneClient.tapFocus(x, y);
  });

  ipcMain.handle('stream:requestKeyframe', () => {
    phoneClient.requestKeyframe();
  });

  ipcMain.handle('vcam:status', () => vcamManager.refreshDriverStatus());

  ipcMain.handle('vcam:start', (_e, opts) => {
    const codec: 'h264' | 'hevc' = currentSettings?.codec === 'hevc' ? 'hevc' : 'h264';
    const st = vcamManager.start({ ...opts, codec });
    if (st.active) {
      phoneClient.requestKeyframe();
    }
    return st;
  });

  ipcMain.handle('vcam:stop', () => vcamManager.stop());
  ipcMain.handle('vcam:installDriver', () => vcamManager.installPhoneCamDriver());
  ipcMain.handle('vcam:uninstallDriver', () => vcamManager.uninstallPhoneCamDriver());

  ipcMain.handle('rec:status', () => recorderManager.getStatus());

  ipcMain.handle('rec:start', () => {
    const fps = currentSettings?.fps || 30;
    const codec: 'h264' | 'hevc' = currentSettings?.codec === 'hevc' ? 'hevc' : 'h264';
    const st = recorderManager.startRecording({ fps, codec });
    if (st.recording) {
      phoneClient.requestKeyframe();
    }
    return st;
  });

  ipcMain.handle('rec:stop', () => recorderManager.stopRecording());

  ipcMain.handle('rec:snapshot', (_e, dataUrl: string) => {
    try {
      const filePath = recorderManager.saveSnapshotPng(dataUrl);
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('rec:openFolder', async () => {
    await shell.openPath(recorderManager.getOutputDir());
  });

  ipcMain.handle('presets:list', () => presetStore.list());
  ipcMain.handle('presets:save', (_e, { name, settings }: { name: string; settings: Partial<CameraSettings> }) => {
    presetStore.create(name, settings);
    return presetStore.list();
  });
  ipcMain.handle('presets:delete', (_e, id: string) => presetStore.delete(id));

  ipcMain.handle('demo:load', (_e, profile: 'flagship' | 'midrange') => {
    const caps = buildDemoCapabilities(profile);
    currentSettings = caps.currentState!;
    updateConnection({ state: 'streaming', transport: 'usb', targetLabel: `Demo (${caps.device.displayName})` });
    sendToRenderer('event:capabilities', caps);
    sendToRenderer('event:stateSync', { streaming: true, settings: caps.currentState! });
  });
}

function buildDemoCapabilities(profile: 'flagship' | 'midrange'): DeviceCapabilities {
  if (profile === 'midrange') {
    const settings: CameraSettings = {
      cameraId: '0', videoEnabled: true, width: 1920, height: 1080, fps: 30, codec: 'h264', bitrateMbps: 12,
      keyframeIntervalSec: 1, audioEnabled: true, audioSource: 'mic', audioChannels: 1,
      zoom: 1.0, focusMode: 'auto', manualFocusDistance: 0, afLock: false,
      exposureMode: 'auto', evCompensation: 0, aeLock: false, iso: 200, exposureTimeNs: 33333333,
      awbMode: 'auto', kelvin: 5500, oisEnabled: false, eisEnabled: true,
      torchEnabled: false, torchStrength: 1, antiBanding: 'auto', noiseReduction: 'fast',
      edgeMode: 'fast', rotation: 0, mirrorH: false, mirrorV: false, screenDim: false,
    };
    return {
      device: { manufacturer: 'Generic', model: 'MidRange-A14', displayName: 'Generic MidRange (LIMITED)', androidVersion: '11', sdkInt: 30 },
      supportedCodecs: ['h264'],
      audioSources: ['camcorder', 'mic'],
      cameras: [
        {
          id: '0', facing: 'back', label: 'Back Main', isLogicalMultiCamera: false, hardwareLevel: 'LIMITED',
          sensorOrientation: 90, focalLengths: [4.2],
          videoProfiles: [
            { width: 1920, height: 1080, fpsList: [30], codecs: ['h264'] },
            { width: 1280, height: 720, fpsList: [30], codecs: ['h264'] },
          ],
          zoom: { supported: true, min: 1.0, max: 4.0, usesZoomRatio: false, presets: [1.0, 2.0, 4.0] },
          focus: { autoSupported: true, tapToFocusSupported: true, manualSupported: false, minFocusDistance: 0 },
          exposure: {
            compensationSupported: true, evMin: -12, evMax: 12, evStep: 0.167, aeLockSupported: true,
            manualSupported: false, isoMin: 100, isoMax: 1600, exposureTimeNsMin: 1000000, exposureTimeNsMax: 100000000,
          },
          whiteBalance: { modes: ['auto', 'daylight', 'cloudy', 'fluorescent'], manualKelvinSupported: false, kelvinMin: 2000, kelvinMax: 10000 },
          stabilization: { oisSupported: false, eisSupported: true, previewEisSupported: false },
          flash: { supported: true, strengthControlSupported: false, maxStrength: 1 },
          antiBandingModes: ['auto', '50hz', '60hz'],
          noiseReductionModes: ['off', 'fast'],
          edgeModes: ['off', 'fast'],
        },
        {
          id: '1', facing: 'front', label: 'Front Main', isLogicalMultiCamera: false, hardwareLevel: 'LIMITED',
          sensorOrientation: 270, focalLengths: [3.1],
          videoProfiles: [{ width: 1280, height: 720, fpsList: [30], codecs: ['h264'] }],
          zoom: { supported: false, min: 1.0, max: 1.0, usesZoomRatio: false, presets: [1.0] },
          focus: { autoSupported: false, tapToFocusSupported: false, manualSupported: false, minFocusDistance: 0 },
          exposure: {
            compensationSupported: true, evMin: -12, evMax: 12, evStep: 0.167, aeLockSupported: false,
            manualSupported: false, isoMin: 100, isoMax: 800, exposureTimeNsMin: 1000000, exposureTimeNsMax: 100000000,
          },
          whiteBalance: { modes: ['auto'], manualKelvinSupported: false, kelvinMin: 2000, kelvinMax: 10000 },
          stabilization: { oisSupported: false, eisSupported: false, previewEisSupported: false },
          flash: { supported: false, strengthControlSupported: false, maxStrength: 1 },
          antiBandingModes: ['auto'],
          noiseReductionModes: ['fast'],
          edgeModes: ['fast'],
        },
      ],
      currentState: settings,
    };
  }

  const settings: CameraSettings = {
    cameraId: '0', videoEnabled: true, width: 3840, height: 2160, fps: 60, codec: 'h264', bitrateMbps: 42,
    keyframeIntervalSec: 1, audioEnabled: true, audioSource: 'camcorder', audioChannels: 1,
    zoom: 1.0, focusMode: 'auto', manualFocusDistance: 0, afLock: false,
    exposureMode: 'auto', evCompensation: 0, aeLock: false, iso: 200, exposureTimeNs: 16666666,
    awbMode: 'auto', kelvin: 5500, oisEnabled: true, eisEnabled: true,
    torchEnabled: false, torchStrength: 3, antiBanding: 'auto', noiseReduction: 'fast',
    edgeMode: 'fast', rotation: 0, mirrorH: false, mirrorV: false, screenDim: false,
  };
  return {
    device: { manufacturer: 'Flagship', model: 'Pro-Ultra', displayName: 'Flagship Pro Ultra (LEVEL_3)', androidVersion: '15', sdkInt: 35 },
    supportedCodecs: ['h264', 'hevc'],
    audioSources: ['camcorder', 'mic', 'voice_communication', 'unprocessed'],
    cameras: [
      {
        id: '0', facing: 'back', label: 'Back Main (Multi-Lens)', isLogicalMultiCamera: true, hardwareLevel: 'LEVEL_3',
        sensorOrientation: 90, focalLengths: [6.3],
        videoProfiles: [
          { width: 3840, height: 2160, fpsList: [24, 30, 60], codecs: ['h264', 'hevc'] },
          { width: 2560, height: 1440, fpsList: [24, 30, 60], codecs: ['h264', 'hevc'] },
          { width: 1920, height: 1080, fpsList: [24, 30, 60, 120], codecs: ['h264', 'hevc'] },
          { width: 1280, height: 720, fpsList: [30, 60], codecs: ['h264', 'hevc'] },
        ],
        zoom: { supported: true, min: 0.6, max: 10.0, usesZoomRatio: true, presets: [0.6, 1.0, 2.0, 3.0, 5.0, 10.0] },
        focus: { autoSupported: true, tapToFocusSupported: true, manualSupported: true, minFocusDistance: 10.0 },
        exposure: {
          compensationSupported: true, evMin: -20, evMax: 20, evStep: 0.1, aeLockSupported: true,
          manualSupported: true, isoMin: 50, isoMax: 6400, exposureTimeNsMin: 125000, exposureTimeNsMax: 500000000,
        },
        whiteBalance: {
          modes: ['auto', 'incandescent', 'fluorescent', 'daylight', 'cloudy', 'shade', 'manual'],
          manualKelvinSupported: true, kelvinMin: 2000, kelvinMax: 10000,
        },
        stabilization: { oisSupported: true, eisSupported: true, previewEisSupported: true },
        flash: { supported: true, strengthControlSupported: true, maxStrength: 5 },
        antiBandingModes: ['auto', '50hz', '60hz', 'off'],
        noiseReductionModes: ['off', 'fast', 'high_quality'],
        edgeModes: ['off', 'fast', 'high_quality'],
      },
      {
        id: '1', facing: 'front', label: 'Front Main', isLogicalMultiCamera: false, hardwareLevel: 'FULL',
        sensorOrientation: 270, focalLengths: [3.6],
        videoProfiles: [
          { width: 3840, height: 2160, fpsList: [30, 60], codecs: ['h264', 'hevc'] },
          { width: 1920, height: 1080, fpsList: [30, 60], codecs: ['h264', 'hevc'] },
        ],
        zoom: { supported: true, min: 1.0, max: 2.0, usesZoomRatio: true, presets: [1.0, 2.0] },
        focus: { autoSupported: true, tapToFocusSupported: true, manualSupported: false, minFocusDistance: 0 },
        exposure: {
          compensationSupported: true, evMin: -20, evMax: 20, evStep: 0.1, aeLockSupported: true,
          manualSupported: false, isoMin: 50, isoMax: 3200, exposureTimeNsMin: 250000, exposureTimeNsMax: 250000000,
        },
        whiteBalance: { modes: ['auto', 'daylight', 'cloudy'], manualKelvinSupported: false, kelvinMin: 2000, kelvinMax: 10000 },
        stabilization: { oisSupported: false, eisSupported: true, previewEisSupported: true },
        flash: { supported: false, strengthControlSupported: false, maxStrength: 1 },
        antiBandingModes: ['auto', '50hz', '60hz'],
        noiseReductionModes: ['off', 'fast'],
        edgeModes: ['off', 'fast'],
      },
    ],
    currentState: settings,
  };
}

app.whenReady().then(() => {
  // Allow media device enumeration so real WASAPI audio output labels (e.g. VB-Cable) are visible
  const allowedMediaPerms = new Set(['media', 'audioCapture', 'speaker-selection']);
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return allowedMediaPerms.has(String(permission));
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(allowedMediaPerms.has(String(permission)));
  });

  setupServices();
  setupIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let isQuitting = false;
app.on('before-quit', (event) => {
  if (isQuitting) return;
  isQuitting = true;
  event.preventDefault();

  adbManager?.stopPolling();
  wifiDiscovery?.stop();
  qrPairingServer?.stop();
  vcamManager?.stop();
  vcamManager?.stopAudioBridge();
  phoneClient?.disconnect();

  void Promise.allSettled([
    recorderManager?.stopRecording(),
    adbManager?.removeAllForwards(),
  ]).finally(() => {
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
