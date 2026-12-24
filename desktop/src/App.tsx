import React, { useEffect, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { ConnectionView } from './components/ConnectionView';
import { VideoCanvas } from './components/VideoCanvas';
import { ControlSidebar, VcamResolutionPreset } from './components/ControlSidebar';
import { DiagnosticsModal } from './components/DiagnosticsModal';
import { useVideoDecoder } from './hooks/useVideoDecoder';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import { Lang, translateError, translations } from './i18n';
import {
  AppSettings,
  CameraPreset,
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiscoveredDevice,
  QrPairingInfo,
  RecordingStatus,
  TelemetryData,
  ToolDownloadProgress,
  ToolsStatus,
  VirtualCamStatus,
} from './types';

function resolveVcamDimensions(
  preset: VcamResolutionPreset,
  settings: CameraSettings | null
): { width: number; height: number; fps: number } {
  const targetFps = Math.min(60, Math.max(15, settings?.fps || 30));
  if (preset === 'auto') {
    let rawW = Math.max(320, settings?.width || 1920);
    let rawH = Math.max(240, settings?.height || 1080);
    const maxW = 3840;
    const maxH = 2160;
    if (rawW > maxW || rawH > maxH) {
      const scale = Math.min(maxW / rawW, maxH / rawH);
      rawW = Math.round(rawW * scale);
      rawH = Math.round(rawH * scale);
    }
    return {
      width: Math.max(320, Math.min(maxW, rawW - (rawW % 2))),
      height: Math.max(240, Math.min(maxH, rawH - (rawH % 2))),
      fps: targetFps,
    };
  }
  const [w, h] = preset.split('x').map(Number);
  return { width: w || 1920, height: h || 1080, fps: targetFps };
}

function getInitialLang(): Lang {
  try {
    const saved = window.localStorage.getItem('phonecam_lang');
    if (saved === 'tr' || saved === 'en') return saved;
  } catch {
    // ignore
  }
  return navigator.language?.toLowerCase().startsWith('tr') ? 'tr' : 'en';
}

function getInitialVcamPreset(): VcamResolutionPreset {
  try {
    const saved = window.localStorage.getItem('phonecam_vcam_preset');
    if (saved === 'auto' || saved === '3840x2160' || saved === '1920x1080' || saved === '1280x720') {
      return saved;
    }
  } catch {
    // ignore
  }
  return 'auto';
}

export default function App() {
  const [lang, setLang] = useState<Lang>(getInitialLang);
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus>({ state: 'disconnected' });
  const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
  const [settings, setSettings] = useState<CameraSettings | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [presets, setPresets] = useState<CameraPreset[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [previewEnabled, setPreviewEnabled] = useState(true);
  const [installingDriver, setInstallingDriver] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [toolsStatus, setToolsStatus] = useState<ToolsStatus | null>(null);
  const [toolProgress, setToolProgress] = useState<ToolDownloadProgress | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [qrInfo, setQrInfo] = useState<QrPairingInfo | null>(null);

  const [vcamStatus, setVcamStatus] = useState<VirtualCamStatus>({
    active: false,
    driverInstalled: false,
    cameraDriverInstalled: false,
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const [vcamPreset, setVcamPreset] = useState<VcamResolutionPreset>(getInitialVcamPreset);
  const [recordingStatus, setRecordingStatus] = useState<RecordingStatus>({
    recording: false,
    durationSec: 0,
    sizeBytes: 0,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastToastedVcamErrRef = useRef<string | undefined>(undefined);
  const lastToastedRecErrRef = useRef<string | undefined>(undefined);
  const pendingPatchRef = useRef<Partial<CameraSettings>>({});
  const lastContinuousEditRef = useRef<Partial<Record<keyof CameraSettings, { value: unknown; ts: number }>>>({});
  const patchTimerRef = useRef<number | null>(null);
  const previewEnabledRef = useRef(previewEnabled);
  const videoEnabledRef = useRef(true);
  const langRef = useRef<Lang>(lang);
  const snapshotHandlerRef = useRef<() => void>(() => {});
  const t = translations[lang];

  useEffect(() => {
    langRef.current = lang;
    void window.phonecam?.setAppLang(lang);
  }, [lang]);

  useEffect(() => {
    previewEnabledRef.current = previewEnabled;
  }, [previewEnabled]);

  const { feedPacket, resetDecoder, decodedDimensions, decoderError } = useVideoDecoder(canvasRef, {
    rotation: settings?.rotation || 0,
    mirrorH: settings?.mirrorH || false,
  });

  const audioPlayer = useAudioPlayer();

  useEffect(() => {
    videoEnabledRef.current = settings?.videoEnabled ?? true;
    if (!settings?.audioEnabled) {
      audioPlayer.resetVu();
    }
  }, [settings?.videoEnabled, settings?.audioEnabled, audioPlayer.resetVu]);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3600);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (patchTimerRef.current !== null) window.clearTimeout(patchTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!window.phonecam) return;

    void window.phonecam.getDevices().then(setDevices);
    void window.phonecam.listPresets().then(setPresets);
    void window.phonecam.getVcamStatus().then(setVcamStatus);
    void window.phonecam.getRecordingStatus().then(setRecordingStatus);
    void window.phonecam.getToolsStatus(false).then(setToolsStatus);
    void window.phonecam.getAppSettings().then(setAppSettings);
    void window.phonecam.getQrPairingInfo().then(setQrInfo);
    void window.phonecam.setPreviewEnabled(true);
    void window.phonecam.setAppLang(langRef.current);

    const unsubs = [
      window.phonecam.onDevices(setDevices),
      window.phonecam.onConnectionStatus((st) => {
        setConnection(st);
        if (st.state === 'disconnected' || st.state === 'reconnecting') {
          if (patchTimerRef.current !== null) {
            window.clearTimeout(patchTimerRef.current);
            patchTimerRef.current = null;
          }
          pendingPatchRef.current = {};
          lastContinuousEditRef.current = {};
          setCapabilities(null);
          setSettings(null);
          setTelemetry(null);
          audioPlayer.resetVu();
          resetDecoder();
          if (st.state === 'disconnected') {
            void window.phonecam?.getQrPairingInfo().then(setQrInfo);
          }
        }
      }),
      window.phonecam.onCapabilities((caps) => {
        if (patchTimerRef.current !== null) {
          window.clearTimeout(patchTimerRef.current);
          patchTimerRef.current = null;
        }
        pendingPatchRef.current = {};
        lastContinuousEditRef.current = {};
        setCapabilities(caps);
        if (caps.currentState) {
          setSettings({ ...caps.currentState, videoEnabled: caps.currentState.videoEnabled ?? true });
        }
      }),
      window.phonecam.onStateSync(({ settings: s }) => {
        const normalized: CameraSettings = { ...s, videoEnabled: s.videoEnabled ?? true };
        const now = performance.now();
        const recent = lastContinuousEditRef.current;
        for (const key of Object.keys(recent) as Array<keyof CameraSettings>) {
          const entry = recent[key];
          if (entry && now - entry.ts < 350) {
            (normalized as unknown as Record<string, unknown>)[key] = entry.value;
          } else {
            delete recent[key];
          }
        }
        const mergedWithPending = { ...normalized, ...pendingPatchRef.current };
        setSettings(mergedWithPending);
        if (!mergedWithPending.videoEnabled) {
          resetDecoder();
        }
      }),
      window.phonecam.onTelemetry(setTelemetry),
      window.phonecam.onPhoneError((err) => {
        showToast(err.message);
      }),
      window.phonecam.onVcamStatus((st) => {
        setVcamStatus(st);
        const errMsg = translateError(langRef.current, st.errorCode, st.error);
        if (errMsg && errMsg !== lastToastedVcamErrRef.current) {
          lastToastedVcamErrRef.current = errMsg;
          showToast(errMsg);
        } else if (!errMsg) {
          lastToastedVcamErrRef.current = undefined;
        }
      }),
      window.phonecam.onRecordingStatus((st) => {
        setRecordingStatus(st);
        const errMsg = translateError(langRef.current, st.errorCode, st.error);
        if (errMsg && errMsg !== lastToastedRecErrRef.current) {
          lastToastedRecErrRef.current = errMsg;
          showToast(errMsg);
        } else if (!errMsg) {
          lastToastedRecErrRef.current = undefined;
        }
      }),
      window.phonecam.onToolsStatus(setToolsStatus),
      window.phonecam.onToolProgress(setToolProgress),
      window.phonecam.onAppSettings(setAppSettings),
      window.phonecam.onShortcutSnapshot(() => {
        snapshotHandlerRef.current();
      }),
      window.phonecam.onVideoPacket((pkt) => {
        if (!previewEnabledRef.current || !videoEnabledRef.current) return;
        feedPacket(pkt);
      }),
      window.phonecam.onAudioPacket(audioPlayer.feedAudioPacket),
    ];

    return () => {
      unsubs.forEach((u) => u());
    };
  }, [feedPacket, resetDecoder, audioPlayer.feedAudioPacket, audioPlayer.resetVu]);

  // Keep Virtual Camera dimensions & FPS synced if source resolution/FPS/rotation changes
  useEffect(() => {
    if (!vcamStatus.active || !settings || !window.phonecam) return;
    const target = resolveVcamDimensions(vcamPreset, settings);
    if (
      target.width !== vcamStatus.width ||
      target.height !== vcamStatus.height ||
      target.fps !== vcamStatus.fps
    ) {
      void window.phonecam.startVcam({
        ...target,
        mirrorH: settings.mirrorH,
        rotation: settings.rotation,
      });
    }
  }, [
    vcamStatus.active,
    vcamStatus.width,
    vcamStatus.height,
    vcamStatus.fps,
    vcamPreset,
    settings?.width,
    settings?.height,
    settings?.fps,
    settings?.rotation,
    settings?.mirrorH,
  ]);

  const activeCamera =
    capabilities?.cameras.find((c) => c.id === settings?.cameraId) ||
    capabilities?.cameras[0] ||
    null;

  const handleUpdateParams = (patch: Partial<CameraSettings>) => {
    setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
    if (patch.videoEnabled === false) {
      resetDecoder();
    }

    const keys = Object.keys(patch) as Array<keyof CameraSettings>;
    const isContinuousKey = (k: keyof CameraSettings) =>
      k === 'zoom' ||
      k === 'bitrateMbps' ||
      k === 'iso' ||
      k === 'kelvin' ||
      k === 'manualFocusDistance' ||
      k === 'evCompensation' ||
      k === 'torchStrength';

    const now = performance.now();
    if (patch.cameraId !== undefined) {
      // Clear previous lens continuous edit guards so Android's clamped ranges sync immediately
      lastContinuousEditRef.current = {};
    }
    for (const k of keys) {
      if (isContinuousKey(k)) {
        lastContinuousEditRef.current[k] = { value: patch[k], ts: now };
      }
    }

    const isContinuousOnly = keys.every(isContinuousKey);

    if (!isContinuousOnly) {
      if (patchTimerRef.current !== null) {
        window.clearTimeout(patchTimerRef.current);
        patchTimerRef.current = null;
      }
      const merged = { ...pendingPatchRef.current, ...patch };
      pendingPatchRef.current = {};
      void window.phonecam?.setParams(merged);
      return;
    }

    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
    if (patchTimerRef.current === null) {
      patchTimerRef.current = window.setTimeout(() => {
        patchTimerRef.current = null;
        const toSend = pendingPatchRef.current;
        pendingPatchRef.current = {};
        if (Object.keys(toSend).length > 0) {
          void window.phonecam?.setParams(toSend);
        }
      }, 30);
    }
  };

  const handleTogglePreview = () => {
    setPreviewEnabled((prev) => {
      const next = !prev;
      previewEnabledRef.current = next;
      void window.phonecam?.setPreviewEnabled(next);
      if (!next) {
        resetDecoder();
      }
      return next;
    });
  };

  const handleInstallDriver = async () => {
    if (!window.phonecam || installingDriver) return;
    setInstallingDriver(true);
    try {
      const res = await window.phonecam.installDriver();
      setVcamStatus(res.status);
      if (res.ok) {
        showToast(t.driverInstallSuccess);
      } else {
        const msg = translateError(lang, res.errorCode, res.error);
        if (msg) showToast(msg);
      }
    } finally {
      setInstallingDriver(false);
    }
  };

  const handleUninstallDriver = async () => {
    if (!window.phonecam || installingDriver) return;
    setInstallingDriver(true);
    try {
      const res = await window.phonecam.uninstallDriver();
      setVcamStatus(res.status);
      const msg = translateError(lang, res.errorCode, res.error);
      if (msg) showToast(msg);
    } finally {
      setInstallingDriver(false);
    }
  };

  const handleDownloadTool = async (tool: 'adb' | 'ffmpeg') => {
    if (!window.phonecam) return;
    const res = await window.phonecam.downloadTool(tool);
    setToolsStatus(res.status);
    if (res.ok) {
      showToast(`${tool.toUpperCase()} ${t.toolsInstalledToast}`);
    } else {
      const msg = translateError(lang, res.errorCode, res.error);
      if (msg) showToast(msg);
    }
  };

  const handleUpdateAppSettings = async (patch: Partial<AppSettings>) => {
    if (!window.phonecam) return;
    const next = await window.phonecam.updateAppSettings(patch);
    setAppSettings(next);
  };

  const handleChangeVcamPreset = async (nextPreset: VcamResolutionPreset) => {
    setVcamPreset(nextPreset);
    try {
      window.localStorage.setItem('phonecam_vcam_preset', nextPreset);
    } catch {
      // ignore
    }
    if (vcamStatus.active && window.phonecam) {
      const dims = resolveVcamDimensions(nextPreset, settings);
      const st = await window.phonecam.startVcam({
        ...dims,
        mirrorH: settings?.mirrorH,
        rotation: settings?.rotation,
      });
      const errMsg = translateError(lang, st.errorCode, st.error);
      if (errMsg && errMsg !== lastToastedVcamErrRef.current) {
        lastToastedVcamErrRef.current = errMsg;
        showToast(errMsg);
      }
    }
  };

  const handleToggleVcam = async () => {
    if (!window.phonecam) return;
    if (vcamStatus.active) {
      await window.phonecam.stopVcam();
    } else {
      const dims = resolveVcamDimensions(vcamPreset, settings);
      const st = await window.phonecam.startVcam({
        ...dims,
        mirrorH: settings?.mirrorH,
        rotation: settings?.rotation,
      });
      const errMsg = translateError(lang, st.errorCode, st.error);
      if (errMsg && errMsg !== lastToastedVcamErrRef.current) {
        lastToastedVcamErrRef.current = errMsg;
        showToast(errMsg);
      }
    }
  };

  const handleToggleRecord = async () => {
    if (!window.phonecam) return;
    if (recordingStatus.recording) {
      const st = await window.phonecam.stopRecording();
      if (st.filePath) showToast(`${t.savedToast}: ${st.filePath}`);
    } else {
      const st = await window.phonecam.startRecording();
      const errMsg = translateError(lang, st.errorCode, st.error);
      if (errMsg && errMsg !== lastToastedRecErrRef.current) {
        lastToastedRecErrRef.current = errMsg;
        showToast(errMsg);
      }
    }
  };

  const handleSnapshot = async () => {
    if (!canvasRef.current || !window.phonecam) return;
    if (!decodedDimensions || !previewEnabled || !settings?.videoEnabled) {
      showToast(t.noFrameSnapshot);
      return;
    }
    const canvas = canvasRef.current;
    const dataUrl = await new Promise<string | null>((resolve) => {
      canvas.toBlob((blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      }, 'image/png');
    });
    if (!dataUrl) {
      showToast(t.noFrameSnapshot);
      return;
    }
    const res = await window.phonecam.saveSnapshot(dataUrl);
    if (res.ok && res.filePath) {
      showToast(`${t.photoSavedToast}: ${res.filePath}`);
    } else if (res.error) {
      showToast(res.error);
    }
  };

  snapshotHandlerRef.current = () => {
    void handleSnapshot();
  };

  const isConnected =
    (connection.state === 'connected' || connection.state === 'streaming') &&
    capabilities !== null &&
    settings !== null &&
    activeCamera !== null;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#090D16] text-slate-100 overflow-hidden">
      <TopBar
        lang={lang}
        onToggleLang={() =>
          setLang((l) => {
            const next: Lang = l === 'tr' ? 'en' : 'tr';
            try {
              window.localStorage.setItem('phonecam_lang', next);
            } catch {
              // ignore
            }
            return next;
          })
        }
        connection={connection}
        capabilities={capabilities}
        settings={settings}
        telemetry={telemetry}
        vcamStatus={vcamStatus}
        recordingStatus={recordingStatus}
        toolsStatus={toolsStatus}
        previewEnabled={previewEnabled}
        onOpenDiagnostics={() => setDiagnosticsOpen(true)}
        onToggleCamera={() => settings && handleUpdateParams({ videoEnabled: !settings.videoEnabled })}
        onToggleMic={() => settings && handleUpdateParams({ audioEnabled: !settings.audioEnabled })}
        onTogglePreview={handleTogglePreview}
        onToggleVcam={() => void handleToggleVcam()}
        onToggleRecord={handleToggleRecord}
        onSnapshot={handleSnapshot}
        onToggleScreenDim={() => settings && handleUpdateParams({ screenDim: !settings.screenDim })}
        onDisconnect={() => void window.phonecam?.disconnect()}
      />

      {!isConnected ? (
        <ConnectionView
          lang={lang}
          devices={devices}
          connection={connection}
          vcamStatus={vcamStatus}
          toolsStatus={toolsStatus}
          toolProgress={toolProgress}
          appSettings={appSettings}
          qrInfo={qrInfo}
          installingDriver={installingDriver}
          onRefresh={() => void window.phonecam?.refreshDevices().then(setDevices)}
          onInstallDriver={handleInstallDriver}
          onDownloadTool={(tool) => void handleDownloadTool(tool)}
          onOpenDiagnostics={() => setDiagnosticsOpen(true)}
          onSelectQrIp={(ip) => void window.phonecam?.setQrPairingIp(ip).then(setQrInfo)}
          onRegenerateQr={() => void window.phonecam?.regenerateQrPairing().then(setQrInfo)}
          onUpdateAppSettings={(patch) => void handleUpdateAppSettings(patch)}
          onConnectUsb={(serial, pin) => void window.phonecam?.connectUsb(serial, pin)}
          onConnectWifi={(host, port, pin, fp) => void window.phonecam?.connectWifi(host, port, pin, fp)}
          onSubmitPin={(pin) => void window.phonecam?.submitPin(pin)}
          onCancelAuth={() => void window.phonecam?.disconnect()}
          onCancelReconnect={() => void window.phonecam?.cancelReconnect()}
        />
      ) : (
        <main className="flex-1 flex min-h-0 overflow-hidden">
          <VideoCanvas
            lang={lang}
            canvasRef={canvasRef}
            activeCamera={activeCamera}
            settings={settings}
            telemetry={telemetry}
            decodedDimensions={decodedDimensions}
            decoderError={decoderError}
            hasFrames={decodedDimensions !== null}
            previewEnabled={previewEnabled}
            audioVuLevel={audioPlayer.vuLevel}
            onEnableCamera={() => handleUpdateParams({ videoEnabled: true })}
            onTogglePreview={handleTogglePreview}
            onTapFocus={(x, y) => void window.phonecam?.tapFocus(x, y)}
          />
          <ControlSidebar
            lang={lang}
            capabilities={capabilities}
            activeCamera={activeCamera}
            settings={settings}
            onUpdateParams={handleUpdateParams}
            presets={presets}
            onSavePreset={(name) => void window.phonecam?.savePreset(name, settings).then(setPresets)}
            onDeletePreset={(id) => void window.phonecam?.deletePreset(id).then(setPresets)}
            onApplyPreset={(preset) => handleUpdateParams(preset.settings)}
            audioMonitorEnabled={audioPlayer.monitorEnabled}
            onToggleAudioMonitor={audioPlayer.toggleMonitor}
            audioGain={audioPlayer.gain}
            onUpdateAudioGain={audioPlayer.updateGain}
            audioVuLevel={audioPlayer.vuLevel}
            audioOutputDevices={audioPlayer.outputDevices}
            selectedAudioDeviceId={audioPlayer.selectedDeviceId}
            onSelectAudioDevice={(id) => void audioPlayer.selectOutputDevice(id)}
            vcamStatus={vcamStatus}
            vcamPreset={vcamPreset}
            onChangeVcamPreset={(next) => void handleChangeVcamPreset(next)}
            onToggleVcam={handleToggleVcam}
            installingDriver={installingDriver}
            onInstallDriver={handleInstallDriver}
            onUninstallDriver={handleUninstallDriver}
            appSettings={appSettings}
            onUpdateAppSettings={(patch) => void handleUpdateAppSettings(patch)}
            onOpenMediaFolder={() => void window.phonecam?.openMediaFolder()}
          />
        </main>
      )}

      <DiagnosticsModal
        lang={lang}
        open={diagnosticsOpen}
        toolsStatus={toolsStatus}
        toolProgress={toolProgress}
        onClose={() => setDiagnosticsOpen(false)}
        onDownloadTool={(tool) => void handleDownloadTool(tool)}
        onExportSuccess={(filePath) => showToast(`${t.diagnosticsExportedToast}: ${filePath}`)}
        onErrorToast={(msg) => showToast(msg)}
      />

      {toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl bg-[#182133] border border-sky-400/40 text-xs text-sky-100 shadow-2xl z-50"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
