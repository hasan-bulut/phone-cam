import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import path from 'path';
import { AdbManager } from './transport/adbManager';
import { WifiDiscovery } from './transport/wifiDiscovery';
import { DisconnectedEvent, PhoneClient } from './transport/phoneClient';
import { QrPairedEvent, QrPairingServer } from './transport/qrPairingServer';
import { VirtualCamManager } from './vcam/vcamManager';
import { RecorderManager } from './recorder/recorderManager';
import { PresetStore } from './presets/presetStore';
import { AppSettingsStore } from './settings/appSettingsStore';
import { TlsCertManager } from './security/tlsCertManager';
import { ToolManager } from './tools/toolManager';
import { DiagnosticsManager } from './diagnostics/diagnosticsManager';
import { TrayManager } from './tray/trayManager';
import { ShortcutManager } from './shortcuts/shortcutManager';
import {
  AppSettings,
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiscoveredDevice,
  ErrorCode,
  SavedDeviceInfo,
} from './sharedTypes';

const RECONNECT_DELAYS_MS = [1500, 2500, 4000, 6000, 8000];

let mainWindow: BrowserWindow | null = null;
let appSettingsStore: AppSettingsStore;
let tlsCertManager: TlsCertManager;
let toolManager: ToolManager;
let diagnosticsManager: DiagnosticsManager;
let adbManager: AdbManager;
let wifiDiscovery: WifiDiscovery;
let qrPairingServer: QrPairingServer;
let phoneClient: PhoneClient;
let vcamManager: VirtualCamManager;
let recorderManager: RecorderManager;
let presetStore: PresetStore;
let trayManager: TrayManager;
let shortcutManager: ShortcutManager;

let currentConnection: ConnectionStatus = { state: 'disconnected' };
let currentSettings: CameraSettings | null = null;
let connectedUsbSerial: string | null = null;
let activeTarget: {
  transport: 'usb' | 'wifi';
  name: string;
  serial?: string;
  host?: string;
  port?: number;
  pin?: string;
  expectedFingerprint?: string;
} | null = null;
let rendererPreviewEnabled = true;
let lastVideoConfigPkt: { flags: number; timestampUs: number; data: Buffer } | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempt = 0;
let autoConnectTriggered = false;
let isQuitting = false;

function sendToRenderer(channel: string, payload?: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function syncTrayState() {
  trayManager?.updateState({
    connected: currentConnection.state === 'connected' || currentConnection.state === 'streaming',
    streaming: currentConnection.state === 'streaming',
    videoEnabled: currentSettings?.videoEnabled ?? true,
    audioEnabled: currentSettings?.audioEnabled ?? true,
    vcamActive: vcamManager?.getStatus().active ?? false,
    recording: recorderManager?.getStatus().recording ?? false,
    windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
  });
}

function broadcastDevices() {
  const combined: DiscoveredDevice[] = [
    ...adbManager.getDevices(),
    ...wifiDiscovery.getDevices(),
  ];
  sendToRenderer('event:devices', combined);
  tryAutoConnectLastDevice(combined);
}

function updateConnection(next: ConnectionStatus) {
  currentConnection = next;
  sendToRenderer('event:connection', next);
  syncTrayState();
}

function cancelReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempt = 0;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  syncTrayState();
}

function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
  syncTrayState();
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

  mainWindow.on('close', (event) => {
    if (!isQuitting && appSettingsStore?.get().minimizeToTray) {
      event.preventDefault();
      mainWindow?.hide();
      syncTrayState();
    }
  });

  mainWindow.on('show', () => syncTrayState());
  mainWindow.on('hide', () => syncTrayState());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function connectToUsbTarget(serial: string, pin = ''): Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string }> {
  cancelReconnectTimer();
  try {
    connectedUsbSerial = serial;
    const usbDev = adbManager.getDevices().find((d) => d.serial === serial);
    const label = usbDev?.name || 'USB Telefon';
    activeTarget = { transport: 'usb', name: label, serial, pin };
    updateConnection({
      state: 'connecting',
      transport: 'usb',
      targetLabel: label,
    });
    const localPort = await adbManager.forwardPort(serial, 9876);
    const sec = await phoneClient.connect('127.0.0.1', localPort, pin, { useTls: false });
    diagnosticsManager.log('USB', `Connected to ${label} (${serial}) on localhost:${localPort}`);
    updateConnection({
      ...currentConnection,
      encrypted: sec.encrypted,
      tlsFingerprint: sec.tlsFingerprint,
    });
    return { ok: true };
  } catch (err) {
    connectedUsbSerial = null;
    const msg = err instanceof Error ? err.message : String(err);
    const errorCode: ErrorCode = /ADB binary not found|ENOENT/i.test(msg)
      ? 'ERR_ADB_MISSING'
      : (err as { errorCode?: ErrorCode })?.errorCode || 'ERR_CONNECTION_LOST';
    diagnosticsManager.log('USB', `Connect failed (${serial}): ${msg}`);
    updateConnection({ state: 'disconnected', errorCode, error: msg });
    return { ok: false, errorCode, error: msg };
  }
}

async function connectToWifiTarget(
  host: string,
  port: number,
  pin = '',
  expectedFingerprint?: string
): Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string }> {
  cancelReconnectTimer();
  try {
    connectedUsbSerial = null;
    const cleanHost = host.trim();
    const cleanPort = port || 9876;
    const knownDev = wifiDiscovery.getDevices().find((d) => d.host === cleanHost && (d.port || 9876) === cleanPort);
    const label = knownDev?.name || cleanHost;
    const pinnedFp = expectedFingerprint || knownDev?.certFingerprint || appSettingsStore.getTrustedFingerprint(`wifi:${cleanHost}`);

    activeTarget = {
      transport: 'wifi',
      name: label,
      host: cleanHost,
      port: cleanPort,
      pin,
      expectedFingerprint: pinnedFp,
    };

    updateConnection({
      state: 'connecting',
      transport: 'wifi',
      targetLabel: label,
    });

    const sec = await phoneClient.connect(cleanHost, cleanPort, pin, {
      useTls: true,
      expectedFingerprint: pinnedFp,
    });
    if (sec.encrypted && sec.tlsFingerprint) {
      appSettingsStore.trustFingerprint(`wifi:${cleanHost}`, sec.tlsFingerprint);
    }
    diagnosticsManager.log(
      'Wi-Fi',
      `Connected to ${cleanHost}:${cleanPort} (tls=${sec.encrypted}, fp=${sec.tlsFingerprint?.slice(0, 16) || 'none'})`
    );
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errorCode: ErrorCode =
      (err as { errorCode?: ErrorCode })?.errorCode ||
      (/timed out/i.test(msg) ? 'ERR_CONNECTION_TIMEOUT' : 'ERR_CONNECTION_LOST');
    diagnosticsManager.log('Wi-Fi', `Connect failed (${host}:${port}): ${msg}`);
    updateConnection({ state: 'disconnected', errorCode, error: msg });
    return { ok: false, errorCode, error: msg };
  }
}

function tryAutoConnectLastDevice(devices: DiscoveredDevice[]) {
  if (autoConnectTriggered) return;
  if (currentConnection.state !== 'disconnected') return;
  const appCfg = appSettingsStore.get();
  if (!appCfg.autoConnectLastDevice || !appCfg.lastDevice) return;

  const target = appCfg.lastDevice;
  if (target.transport === 'usb' && target.serial) {
    const online = devices.find((d) => d.transport === 'usb' && d.serial === target.serial && d.usbStatus === 'device');
    if (online) {
      autoConnectTriggered = true;
      diagnosticsManager.log('AutoConnect', `Auto-connecting last USB device ${online.name}`);
      void connectToUsbTarget(target.serial);
    }
  } else if (target.transport === 'wifi' && target.host) {
    const online = devices.find(
      (d) => d.transport === 'wifi' && d.host === target.host && !d.pinRequired
    );
    if (online) {
      autoConnectTriggered = true;
      diagnosticsManager.log('AutoConnect', `Auto-connecting last Wi-Fi device ${online.name}`);
      void connectToWifiTarget(target.host, target.port || 9876, '', target.certFingerprint);
    }
  }
}

function scheduleAutoReconnect(disconnectInfo: DisconnectedEvent) {
  const appCfg = appSettingsStore.get();
  if (!appCfg.autoReconnect || !activeTarget || isQuitting) {
    finalizeFullDisconnect(disconnectInfo.errorCode, disconnectInfo.error);
    return;
  }

  if (reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
    diagnosticsManager.log('Reconnect', 'Exhausted all reconnect attempts');
    finalizeFullDisconnect(disconnectInfo.errorCode || 'ERR_CONNECTION_LOST', disconnectInfo.error);
    return;
  }

  const delayMs = RECONNECT_DELAYS_MS[reconnectAttempt];
  reconnectAttempt++;
  const maxAttempts = RECONNECT_DELAYS_MS.length;
  const target = activeTarget;

  // Keep Virtual Camera running in standby mode while reconnecting so Zoom/OBS/WhatsApp don't drop camera!
  vcamManager.resetStreamState();
  lastVideoConfigPkt = null;
  if (recorderManager.getStatus().recording) {
    void recorderManager.stopRecording();
  }
  recorderManager.resetStreamState();

  diagnosticsManager.log('Reconnect', `Attempt ${reconnectAttempt}/${maxAttempts} in ${delayMs}ms (${target.name})`);
  updateConnection({
    state: 'reconnecting',
    transport: target.transport,
    targetLabel: target.name,
    reconnectAttempt,
    reconnectMaxAttempts: maxAttempts,
    errorCode: disconnectInfo.errorCode,
    error: disconnectInfo.error,
  });

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (isQuitting || currentConnection.state !== 'reconnecting') return;
    try {
      if (target.transport === 'usb' && target.serial) {
        const usbOnline = (await adbManager.pollNow()).some(
          (d) => d.serial === target.serial && d.usbStatus === 'device'
        );
        if (!usbOnline) {
          throw new Error('USB device still offline');
        }
        connectedUsbSerial = target.serial;
        const localPort = await adbManager.forwardPort(target.serial, 9876);
        await phoneClient.connect('127.0.0.1', localPort, target.pin || '', { useTls: false });
      } else if (target.transport === 'wifi' && target.host) {
        await phoneClient.connect(target.host, target.port || 9876, target.pin || '', {
          useTls: true,
          expectedFingerprint: target.expectedFingerprint,
        });
      } else {
        finalizeFullDisconnect(disconnectInfo.errorCode, disconnectInfo.error);
        return;
      }
      reconnectAttempt = 0;
      if (vcamManager.getStatus().active) {
        phoneClient.requestKeyframe();
      }
    } catch {
      scheduleAutoReconnect(disconnectInfo);
    }
  }, delayMs);
}

function finalizeFullDisconnect(errorCode?: ErrorCode, error?: string) {
  cancelReconnectTimer();
  connectedUsbSerial = null;
  currentSettings = null;
  lastVideoConfigPkt = null;
  void recorderManager.stopRecording();
  recorderManager.resetStreamState();
  vcamManager.stop();
  vcamManager.resetStreamState();
  updateConnection({ state: 'disconnected', errorCode, error });
}

function toggleCameraFromMain() {
  if (!currentSettings || !phoneClient.isConnected()) return;
  const nextVideo = !currentSettings.videoEnabled;
  currentSettings = { ...currentSettings, videoEnabled: nextVideo };
  if (!nextVideo) {
    lastVideoConfigPkt = null;
    vcamManager.resetStreamState();
    if (recorderManager.getStatus().recording) {
      void recorderManager.stopRecording();
    }
  }
  phoneClient.setParams({ videoEnabled: nextVideo });
  syncTrayState();
}

function toggleMicFromMain() {
  if (!currentSettings || !phoneClient.isConnected()) return;
  const nextAudio = !currentSettings.audioEnabled;
  currentSettings = { ...currentSettings, audioEnabled: nextAudio };
  phoneClient.setParams({ audioEnabled: nextAudio });
  syncTrayState();
}

function toggleVcamFromMain() {
  if (vcamManager.getStatus().active) {
    vcamManager.stop();
    return;
  }
  if (!currentSettings) return;
  const codec: 'h264' | 'hevc' = currentSettings.codec === 'hevc' ? 'hevc' : 'h264';
  const st = vcamManager.start({
    width: currentSettings.width,
    height: currentSettings.height,
    fps: Math.min(60, Math.max(15, currentSettings.fps || 30)),
    codec,
    mirrorH: currentSettings.mirrorH,
    rotation: currentSettings.rotation,
    hwAccel: appSettingsStore.get().vcamHardwareDecode,
  });
  if (st.active) {
    phoneClient.requestKeyframe();
  }
}

async function toggleRecordFromMain() {
  if (recorderManager.getStatus().recording) {
    await recorderManager.stopRecording();
    return;
  }
  if (!phoneClient.isConnected() || (currentSettings && !currentSettings.videoEnabled)) return;
  const fps = currentSettings?.fps || 30;
  const codec: 'h264' | 'hevc' = currentSettings?.codec === 'hevc' ? 'hevc' : 'h264';
  const appCfg = appSettingsStore.get();
  const includeAudio = Boolean(appCfg.recordAudio && currentSettings?.audioEnabled);
  const audioChannels = currentSettings?.audioChannels === 2 ? 2 : 1;
  const st = await recorderManager.startRecording({ fps, codec, includeAudio, audioChannels });
  if (st.recording) {
    phoneClient.requestKeyframe();
  }
}

function setupServices() {
  const resPath = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  const userDataDir = app.getPath('userData');

  appSettingsStore = new AppSettingsStore(userDataDir);
  tlsCertManager = new TlsCertManager(userDataDir);
  toolManager = new ToolManager(resPath, userDataDir);
  adbManager = new AdbManager(resPath, toolManager);
  wifiDiscovery = new WifiDiscovery();
  qrPairingServer = new QrPairingServer(tlsCertManager);
  phoneClient = new PhoneClient();
  vcamManager = new VirtualCamManager(resPath, toolManager);
  recorderManager = new RecorderManager(resPath, toolManager);
  presetStore = new PresetStore(userDataDir);
  diagnosticsManager = new DiagnosticsManager(
    app.getVersion(),
    toolManager,
    () => vcamManager.refreshDriverStatus(),
    () => recorderManager.getOutputDir()
  );

  trayManager = new TrayManager({
    onToggleWindow: () => toggleMainWindow(),
    onToggleVcam: () => toggleVcamFromMain(),
    onToggleCamera: () => toggleCameraFromMain(),
    onToggleMic: () => toggleMicFromMain(),
    onToggleRecord: () => void toggleRecordFromMain(),
    onDisconnect: () => {
      activeTarget = null;
      finalizeFullDisconnect();
      phoneClient.disconnect();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  trayManager.init();

  shortcutManager = new ShortcutManager({
    onToggleMic: () => toggleMicFromMain(),
    onToggleCamera: () => toggleCameraFromMain(),
    onToggleRecord: () => void toggleRecordFromMain(),
    onSnapshot: () => sendToRenderer('event:shortcutSnapshot'),
  });
  shortcutManager.setEnabled(appSettingsStore.get().hotkeysEnabled);

  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: appSettingsStore.get().startWithWindows });
    } catch {
      // ignore
    }
  }

  toolManager.on('status', (st) => {
    adbManager.refreshBinaryPath();
    sendToRenderer('event:toolsStatus', st);
  });
  toolManager.on('progress', (prog) => sendToRenderer('event:toolProgress', prog));

  adbManager.on('devices', (usbDevs: DiscoveredDevice[]) => {
    broadcastDevices();
    if (connectedUsbSerial && phoneClient.isConnected()) {
      const stillOnline = usbDevs.some((d) => d.serial === connectedUsbSerial && d.usbStatus === 'device');
      if (!stillOnline) {
        diagnosticsManager.log('USB', `Cable unplugged for ${connectedUsbSerial}`);
        phoneClient.disconnect();
        scheduleAutoReconnect({
          reason: 'error',
          errorCode: 'ERR_USB_DISCONNECTED',
          error: 'USB kablo bağlantısı kesildi',
        });
      }
    }
  });
  wifiDiscovery.on('devices', broadcastDevices);

  qrPairingServer.on('paired', (ev: QrPairedEvent) => {
    cancelReconnectTimer();
    connectedUsbSerial = null;
    activeTarget = {
      transport: 'wifi',
      name: ev.phoneName,
      host: ev.remoteIp,
      port: 9876,
    };
    diagnosticsManager.log('QR', `Reverse-paired over TLS from ${ev.phoneName} (${ev.remoteIp})`);
    updateConnection({
      state: 'connecting',
      transport: 'wifi',
      targetLabel: ev.phoneName,
      encrypted: true,
      tlsFingerprint: ev.tlsFingerprint,
    });
    phoneClient.attachAcceptedSocket(ev.socket, {
      encrypted: true,
      tlsFingerprint: ev.tlsFingerprint,
      leftover: ev.leftover,
    });
  });

  adbManager.startPolling(2000);
  wifiDiscovery.start();
  qrPairingServer.start(9877);
  void toolManager.getStatus(true).then((st) => sendToRenderer('event:toolsStatus', st));

  phoneClient.on('connected', (sec: { encrypted: boolean; tlsFingerprint?: string }) => {
    cancelReconnectTimer();
    updateConnection({
      ...currentConnection,
      state: 'connected',
      encrypted: sec.encrypted,
      tlsFingerprint: sec.tlsFingerprint,
      reconnectAttempt: undefined,
      reconnectMaxAttempts: undefined,
      errorCode: undefined,
      error: undefined,
    });
  });

  phoneClient.on('auth_required', (reason: string) => {
    const errorCode: ErrorCode = reason === 'PIN_INVALID' ? 'ERR_PIN_INVALID' : 'ERR_PIN_REQUIRED';
    updateConnection({
      ...currentConnection,
      state: 'auth_required',
      errorCode,
      error: reason === 'PIN_INVALID' ? 'Hatalı PIN şifresi' : 'Telefon bağlantısı için PIN şifresi gerekli',
    });
  });

  phoneClient.on('capabilities', (caps: DeviceCapabilities) => {
    if (caps.currentState) {
      currentSettings = caps.currentState;
    }
    const sec = phoneClient.getConnectionSecurity();
    if (activeTarget) {
      const saved: SavedDeviceInfo = {
        transport: activeTarget.transport,
        name: caps.device.displayName || activeTarget.name,
        serial: activeTarget.serial,
        host: activeTarget.host,
        port: activeTarget.port,
        certFingerprint: sec.tlsFingerprint,
      };
      const updated = appSettingsStore.setLastDevice(saved);
      sendToRenderer('event:appSettings', updated);
      if (sec.encrypted && sec.tlsFingerprint && activeTarget.host) {
        appSettingsStore.trustFingerprint(`wifi:${activeTarget.host}`, sec.tlsFingerprint);
      }
    }
    updateConnection({
      ...currentConnection,
      state: 'connected',
      targetLabel: caps.device.displayName || currentConnection.targetLabel,
      encrypted: sec.encrypted,
      tlsFingerprint: sec.tlsFingerprint,
      errorCode: undefined,
      error: undefined,
    });
    sendToRenderer('event:capabilities', caps);
    phoneClient.startStream(caps.currentState);
  });

  phoneClient.on('state_sync', (data: { streaming: boolean; settings: CameraSettings }) => {
    const prev = currentSettings;
    currentSettings = data.settings;
    if (prev && (prev.rotation !== data.settings.rotation || prev.mirrorH !== data.settings.mirrorH)) {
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
    diagnosticsManager.log('PhoneError', `${err.code}: ${err.message}`);
    sendToRenderer('event:phoneError', err);
  });

  phoneClient.on('error', (err: { errorCode?: ErrorCode; message: string }) => {
    diagnosticsManager.log('PhoneClient', err.message);
    updateConnection({ ...currentConnection, errorCode: err.errorCode, error: err.message });
  });

  phoneClient.on('disconnected', (info: DisconnectedEvent) => {
    diagnosticsManager.log('PhoneClient', `Disconnected (reason=${info.reason}, code=${info.errorCode || 'none'})`);
    if (currentConnection.state === 'auth_required') {
      finalizeFullDisconnect(
        info.errorCode || currentConnection.errorCode || 'ERR_TOO_MANY_PIN_ATTEMPTS',
        info.error || currentConnection.error
      );
      return;
    }
    const canAutoReconnect =
      (info.reason === 'error' || info.reason === 'timeout') &&
      info.errorCode !== 'ERR_PHONE_APP_NOT_RUNNING' &&
      info.errorCode !== 'ERR_TLS_FINGERPRINT_MISMATCH' &&
      currentConnection.state !== 'disconnected';

    if (canAutoReconnect) {
      scheduleAutoReconnect(info);
    } else {
      finalizeFullDisconnect(info.errorCode, info.error);
    }
  });

  // Video Tee: VirtualCam + Zero-Copy MP4 Recorder + Renderer Preview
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

  // Audio Tee: MP4 Recorder (AAC) + Renderer VU Meter & PC Audio Output Routing
  phoneClient.on('audio', (pkt) => {
    recorderManager.feedAudioPacket(pkt.flags, pkt.data);
    sendToRenderer('event:audio', {
      flags: pkt.flags,
      timestampUs: pkt.timestampUs,
      data: new Uint8Array(pkt.data.buffer, pkt.data.byteOffset, pkt.data.byteLength),
    });
  });

  vcamManager.on('status', (st) => {
    sendToRenderer('event:vcamStatus', st);
    syncTrayState();
  });
  vcamManager.on('requestKeyframe', () => {
    phoneClient.requestKeyframe();
  });
  recorderManager.on('status', (st) => {
    sendToRenderer('event:recordingStatus', st);
    syncTrayState();
  });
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
    return connectToUsbTarget(serial, pin || '');
  });

  ipcMain.handle(
    'connect:wifi',
    async (_e, { host, port, pin, expectedFingerprint }: { host: string; port: number; pin?: string; expectedFingerprint?: string }) => {
      return connectToWifiTarget(host, port || 9876, pin || '', expectedFingerprint);
    }
  );

  ipcMain.handle('connect:pin', (_e, pin: string) => {
    if (activeTarget) activeTarget.pin = pin;
    phoneClient.sendPin(pin);
  });

  ipcMain.handle('connect:cancelReconnect', () => {
    activeTarget = null;
    finalizeFullDisconnect();
  });

  ipcMain.handle('connect:disconnect', async () => {
    activeTarget = null;
    cancelReconnectTimer();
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

  ipcMain.handle('qr:getInfo', () => qrPairingServer.getInfoAsync());
  ipcMain.handle('qr:setIp', (_e, ip: string) => qrPairingServer.setSelectedIp(ip));
  ipcMain.handle('qr:regenerate', () => qrPairingServer.regenerateToken());

  ipcMain.handle('tools:status', (_e, forceRefresh: boolean) => toolManager.getStatus(Boolean(forceRefresh)));
  ipcMain.handle('tools:download', async (_e, tool: 'adb' | 'ffmpeg') => {
    diagnosticsManager.log('Tools', `Starting SHA-256 verified download for ${tool}`);
    const res = await toolManager.downloadTool(tool);
    if (res.ok && tool === 'adb') {
      adbManager.refreshBinaryPath();
      void adbManager.pollNow();
    }
    return res;
  });

  ipcMain.handle('diagnostics:run', () => diagnosticsManager.runReport());
  ipcMain.handle('diagnostics:export', async () => {
    try {
      const filePath = await diagnosticsManager.exportSupportLog();
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('settings:get', () => appSettingsStore.get());
  ipcMain.handle('settings:update', (_e, patch: Partial<AppSettings>) => {
    const next = appSettingsStore.update(patch);
    if (patch.hotkeysEnabled !== undefined) {
      shortcutManager.setEnabled(next.hotkeysEnabled);
    }
    if (patch.startWithWindows !== undefined && app.isPackaged) {
      try {
        app.setLoginItemSettings({ openAtLogin: next.startWithWindows });
      } catch {
        // ignore
      }
    }
    sendToRenderer('event:appSettings', next);
    return next;
  });

  ipcMain.handle('app:setLang', (_e, lang: 'tr' | 'en') => {
    trayManager?.updateState({ lang });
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
      if (params.rotation !== undefined || params.mirrorH !== undefined) {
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
      syncTrayState();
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
    const hwAccel = appSettingsStore.get().vcamHardwareDecode;
    const st = vcamManager.start({ ...opts, codec, hwAccel });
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
        errorCode: 'ERR_RECORD_NO_PHONE' as ErrorCode,
        error: 'Kayıt başlatmak için bağlı bir telefon yayını gereklidir.',
      };
    }
    if (currentSettings && !currentSettings.videoEnabled) {
      return {
        ...recorderManager.getStatus(),
        recording: false,
        errorCode: 'ERR_RECORD_CAMERA_OFF' as ErrorCode,
        error: 'Kamera kapalıyken video kaydı başlatılamaz.',
      };
    }
    const fps = currentSettings?.fps || 30;
    const codec: 'h264' | 'hevc' = currentSettings?.codec === 'hevc' ? 'hevc' : 'h264';
    const includeAudio = Boolean(appSettingsStore.get().recordAudio && currentSettings?.audioEnabled);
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
    showMainWindow();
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
      else showMainWindow();
    });
  });
}

app.on('before-quit', (event) => {
  if (isQuitting) return;
  isQuitting = true;
  event.preventDefault();

  cancelReconnectTimer();
  shortcutManager?.unregisterAll();
  trayManager?.destroy();
  adbManager?.stopPolling();
  wifiDiscovery?.stop();
  qrPairingServer?.stop();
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
  if (process.platform !== 'darwin' && !appSettingsStore?.get().minimizeToTray) {
    app.quit();
  }
});
