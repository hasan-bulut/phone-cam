import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import path from 'path';
import { AdbManager } from './transport/adbManager';
import { WifiDiscovery } from './transport/wifiDiscovery';
import { PhoneClient } from './transport/phoneClient';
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
let phoneClient: PhoneClient;
let vcamManager: VirtualCamManager;
let recorderManager: RecorderManager;
let presetStore: PresetStore;

let currentConnection: ConnectionStatus = { state: 'disconnected' };
let currentSettings: CameraSettings | null = null;
let connectedUsbSerial: string | null = null;
let rendererPreviewEnabled = true;
let pendingDisconnectError: string | undefined;
let lastVideoConfigPkt: { flags: number; timestampUs: number; data: Buffer } | null = null;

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
    width: 1360,
    height: 850,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#090D16',
    title: 'PhoneCam',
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

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
    if (!url.startsWith('file://') && !(isDev && url.startsWith(devUrl))) {
      event.preventDefault();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function setupServices() {
  const resPath = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  adbManager = new AdbManager(resPath);
  wifiDiscovery = new WifiDiscovery();
  phoneClient = new PhoneClient();
  vcamManager = new VirtualCamManager(resPath);
  recorderManager = new RecorderManager(resPath);
  presetStore = new PresetStore(app.getPath('userData'));

  adbManager.on('devices', (usbDevs: DiscoveredDevice[]) => {
    broadcastDevices();
    if (connectedUsbSerial && phoneClient.isConnected()) {
      const stillOnline = usbDevs.some((d) => d.serial === connectedUsbSerial && d.usbStatus === 'device');
      if (!stillOnline) {
        connectedUsbSerial = null;
        currentSettings = null;
        lastVideoConfigPkt = null;
        phoneClient.disconnect();
        void recorderManager.stopRecording();
        recorderManager.resetStreamState();
        vcamManager.stop();
        vcamManager.resetStreamState();
        updateConnection({ state: 'disconnected', error: 'USB kablo bağlantısı kesildi' });
      }
    }
  });
  wifiDiscovery.on('devices', broadcastDevices);

  adbManager.startPolling(2000);
  wifiDiscovery.start();

  phoneClient.on('connected', () => {
    pendingDisconnectError = undefined;
    updateConnection({ ...currentConnection, state: 'connected', error: undefined });
  });

  phoneClient.on('auth_required', (reason: string) => {
    updateConnection({
      ...currentConnection,
      state: 'auth_required',
      error: reason === 'PIN_INVALID' ? 'Hatalı PIN şifresi' : 'Telefon bağlantısı için PIN şifresi gerekli',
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
    const prev = currentSettings;
    currentSettings = data.settings;
    if (
      prev &&
      (prev.rotation !== data.settings.rotation || prev.mirrorH !== data.settings.mirrorH)
    ) {
      const restarted = vcamManager.updateTransform({
        rotation: data.settings.rotation,
        mirrorH: data.settings.mirrorH,
      });
      if (restarted) {
        phoneClient.requestKeyframe();
      }
    }
    if (
      prev &&
      recorderManager.getStatus().recording &&
      (prev.codec !== data.settings.codec ||
        prev.width !== data.settings.width ||
        prev.height !== data.settings.height)
    ) {
      void recorderManager.stopRecording();
    }
    if (!data.settings.videoEnabled) {
      lastVideoConfigPkt = null;
      vcamManager.resetStreamState();
      if (recorderManager.getStatus().recording) {
        void recorderManager.stopRecording();
      }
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
    pendingDisconnectError = msg;
    updateConnection({ ...currentConnection, error: msg });
  });

  phoneClient.on('disconnected', () => {
    const disconnectErr =
      pendingDisconnectError ||
      (currentConnection.state === 'auth_required' ? currentConnection.error : undefined);
    pendingDisconnectError = undefined;
    connectedUsbSerial = null;
    currentSettings = null;
    lastVideoConfigPkt = null;
    void recorderManager.stopRecording();
    recorderManager.resetStreamState();
    vcamManager.stop();
    vcamManager.resetStreamState();
    updateConnection({ state: 'disconnected', error: disconnectErr });
  });

  // Video Tee: VirtualCam + Zero-Copy MP4 Recorder + Renderer Preview (skipped completely when preview is hidden!)
  phoneClient.on('video', (pkt) => {
    if ((pkt.flags & 0x01) !== 0) {
      lastVideoConfigPkt = { flags: pkt.flags, timestampUs: pkt.timestampUs, data: Buffer.from(pkt.data) };
    }
    vcamManager.feedVideoPacket(pkt.flags, pkt.data);
    recorderManager.feedVideoPacket(pkt.flags, pkt.data);
    if (rendererPreviewEnabled) {
      sendToRenderer('event:video', {
        flags: pkt.flags,
        timestampUs: pkt.timestampUs,
        data: new Uint8Array(pkt.data.buffer, pkt.data.byteOffset, pkt.data.byteLength),
      });
    }
  });

  // Audio Stream: Renderer VU Meter & PC Audio Output Routing
  phoneClient.on('audio', (pkt) => {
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

  ipcMain.handle('connect:usb', async (_e, { serial, pin }: { serial: string; pin?: string }) => {
    try {
      pendingDisconnectError = undefined;
      connectedUsbSerial = serial;
      const usbDev = adbManager.getDevices().find((d) => d.serial === serial);
      updateConnection({
        state: 'connecting',
        transport: 'usb',
        targetLabel: usbDev?.name || 'USB Telefon',
      });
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
      pendingDisconnectError = undefined;
      connectedUsbSerial = null;
      const cleanHost = host.trim();
      updateConnection({
        state: 'connecting',
        transport: 'wifi',
        targetLabel: cleanHost,
      });
      await phoneClient.connect(cleanHost, port || 9876, pin || '');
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
    pendingDisconnectError = undefined;
    connectedUsbSerial = null;
    currentSettings = null;
    lastVideoConfigPkt = null;
    await recorderManager.stopRecording();
    recorderManager.resetStreamState();
    vcamManager.stop();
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

  ipcMain.handle('stream:setPreview', (_e, enabled: boolean) => {
    rendererPreviewEnabled = Boolean(enabled);
    if (rendererPreviewEnabled) {
      if (lastVideoConfigPkt) {
        sendToRenderer('event:video', {
          flags: lastVideoConfigPkt.flags,
          timestampUs: lastVideoConfigPkt.timestampUs,
          data: new Uint8Array(
            lastVideoConfigPkt.data.buffer,
            lastVideoConfigPkt.data.byteOffset,
            lastVideoConfigPkt.data.byteLength
          ),
        });
      }
      phoneClient.requestKeyframe();
    }
  });

  ipcMain.handle('stream:setParams', (_e, params: Partial<CameraSettings>) => {
    if (currentSettings) {
      const prevCodec = currentSettings.codec;
      const prevW = currentSettings.width;
      const prevH = currentSettings.height;
      currentSettings = { ...currentSettings, ...params };
      if (
        params.rotation !== undefined ||
        params.mirrorH !== undefined
      ) {
        const restarted = vcamManager.updateTransform({
          rotation: currentSettings.rotation,
          mirrorH: currentSettings.mirrorH,
        });
        if (restarted) {
          phoneClient.requestKeyframe();
        }
      }
      if (
        recorderManager.getStatus().recording &&
        ((params.codec !== undefined && params.codec !== prevCodec) ||
          (params.width !== undefined && params.width !== prevW) ||
          (params.height !== undefined && params.height !== prevH))
      ) {
        void recorderManager.stopRecording();
      }
      if (params.videoEnabled === false) {
        lastVideoConfigPkt = null;
        vcamManager.resetStreamState();
        if (recorderManager.getStatus().recording) {
          void recorderManager.stopRecording();
        }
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
  ipcMain.handle('vcam:installDriver', () => vcamManager.installDriver());
  ipcMain.handle('vcam:uninstallDriver', () => vcamManager.uninstallDriver());

  ipcMain.handle('rec:status', () => recorderManager.getStatus());

  ipcMain.handle('rec:start', async () => {
    if (!phoneClient.isConnected()) {
      return {
        ...recorderManager.getStatus(),
        recording: false,
        errorCode: 'ERR_RECORD_NO_PHONE',
        error: 'Kayıt başlatmak için bağlı bir telefon yayını gereklidir.',
      };
    }
    if (currentSettings && !currentSettings.videoEnabled) {
      return {
        ...recorderManager.getStatus(),
        recording: false,
        errorCode: 'ERR_RECORD_CAMERA_OFF',
        error: 'Kamera kapalıyken video kaydı başlatılamaz.',
      };
    }
    const fps = currentSettings?.fps || 30;
    const codec: 'h264' | 'hevc' = currentSettings?.codec === 'hevc' ? 'hevc' : 'h264';
    const includeAudio = Boolean(currentSettings?.audioEnabled);
    const audioChannels = currentSettings?.audioChannels === 2 ? 2 : 1;
    const st = await recorderManager.startRecording({ fps, codec, includeAudio, audioChannels });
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
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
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
}

let isQuitting = false;
app.on('before-quit', (event) => {
  if (isQuitting) return;
  isQuitting = true;
  event.preventDefault();

  adbManager?.stopPolling();
  wifiDiscovery?.stop();
  vcamManager?.stop();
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
