import React, { useEffect, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { ConnectionView } from './components/ConnectionView';
import { VideoCanvas } from './components/VideoCanvas';
import { ControlSidebar } from './components/ControlSidebar';
import { useVideoDecoder } from './hooks/useVideoDecoder';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import { Lang, translations } from './i18n';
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
} from './types';

export default function App() {
  const [lang, setLang] = useState<Lang>('tr');
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [qrInfo, setQrInfo] = useState<QrPairingInfo | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>({ state: 'disconnected' });
  const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
  const [settings, setSettings] = useState<CameraSettings | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [presets, setPresets] = useState<CameraPreset[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [previewEnabled, setPreviewEnabled] = useState(true);
  const [installingDriver, setInstallingDriver] = useState(false);

  const [vcamStatus, setVcamStatus] = useState<VirtualCamStatus>({
    active: false,
    backend: 'none',
    availableBackends: [],
    phonecamDriverInstalled: false,
    audioBridgeActive: false,
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const [vcamTarget, setVcamTarget] = useState<{
    width: number;
    height: number;
    fps: number;
    backend: 'phonecam' | 'obs' | 'unity';
  }>({
    width: 1920,
    height: 1080,
    fps: 60,
    backend: 'phonecam',
  });
  const [recordingStatus, setRecordingStatus] = useState<RecordingStatus>({
    recording: false,
    durationSec: 0,
    sizeBytes: 0,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<Partial<CameraSettings>>({});
  const patchTimerRef = useRef<number | null>(null);
  const previewEnabledRef = useRef(previewEnabled);
  const videoEnabledRef = useRef(true);
  const t = translations[lang];

  useEffect(() => {
    previewEnabledRef.current = previewEnabled;
  }, [previewEnabled]);

  const { feedPacket, resetDecoder, decodedDimensions, decoderError } = useVideoDecoder(canvasRef, {
    rotation: settings?.rotation || 0,
    mirrorH: settings?.mirrorH || false,
    mirrorV: settings?.mirrorV || false,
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
    void window.phonecam.getQrPairingInfo().then(setQrInfo);
    void window.phonecam.listPresets().then(setPresets);
    void window.phonecam.getVcamStatus().then((st) => {
      setVcamStatus(st);
      if (st.phonecamDriverInstalled) {
        setVcamTarget((prev) => ({ ...prev, backend: 'phonecam' }));
      } else if (st.availableBackends.length > 0) {
        setVcamTarget((prev) => ({ ...prev, backend: st.availableBackends[0] }));
      }
    });
    void window.phonecam.getRecordingStatus().then(setRecordingStatus);

    const unsubs = [
      window.phonecam.onDevices(setDevices),
      window.phonecam.onConnectionStatus((st) => {
        setConnection(st);
        if (st.state === 'disconnected') {
          setCapabilities(null);
          setSettings(null);
          setTelemetry(null);
          resetDecoder();
          void window.phonecam.getQrPairingInfo().then(setQrInfo);
        }
      }),
      window.phonecam.onCapabilities((caps) => {
        setCapabilities(caps);
        if (caps.currentState) {
          setSettings({ ...caps.currentState, videoEnabled: caps.currentState.videoEnabled ?? true });
        }
      }),
      window.phonecam.onStateSync(({ settings: s }) => {
        const normalized = { ...s, videoEnabled: s.videoEnabled ?? true };
        setSettings(normalized);
        if (!normalized.videoEnabled) {
          resetDecoder();
        }
      }),
      window.phonecam.onTelemetry(setTelemetry),
      window.phonecam.onPhoneError((err) => {
        showToast(`${err.code}: ${err.message}`);
      }),
      window.phonecam.onVcamStatus((st) => {
        setVcamStatus(st);
      }),
      window.phonecam.onRecordingStatus(setRecordingStatus),
      window.phonecam.onVideoPacket((pkt) => {
        if (!previewEnabledRef.current || !videoEnabledRef.current) return;
        feedPacket(pkt);
      }),
      window.phonecam.onAudioPacket(audioPlayer.feedAudioPacket),
    ];

    return () => {
      unsubs.forEach((u) => u());
    };
  }, [feedPacket, resetDecoder, audioPlayer.feedAudioPacket]);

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
    const isContinuousOnly = keys.every(
      (k) =>
        k === 'zoom' ||
        k === 'bitrateMbps' ||
        k === 'iso' ||
        k === 'kelvin' ||
        k === 'manualFocusDistance' ||
        k === 'evCompensation' ||
        k === 'torchStrength'
    );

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
      if (!next) {
        resetDecoder();
      } else {
        void window.phonecam?.requestKeyframe();
      }
      return next;
    });
  };

  const handleInstallDriver = async () => {
    if (!window.phonecam || installingDriver) return;
    setInstallingDriver(true);
    try {
      const res = await window.phonecam.installPhoneCamDriver();
      setVcamStatus(res.status);
      if (res.ok) {
        setVcamTarget((prev) => ({ ...prev, backend: 'phonecam' }));
        showToast(t.driverInstallSuccess);
      } else if (res.error) {
        showToast(res.error);
      }
    } finally {
      setInstallingDriver(false);
    }
  };

  const handleUninstallDriver = async () => {
    if (!window.phonecam || installingDriver) return;
    setInstallingDriver(true);
    try {
      const res = await window.phonecam.uninstallPhoneCamDriver();
      setVcamStatus(res.status);
      if (res.error) showToast(res.error);
    } finally {
      setInstallingDriver(false);
    }
  };

  const handleToggleVcam = async () => {
    if (!window.phonecam) return;
    if (vcamStatus.active) {
      await window.phonecam.stopVcam();
    } else {
      const st = await window.phonecam.startVcam({
        ...vcamTarget,
        mirrorH: settings?.mirrorH,
        mirrorV: settings?.mirrorV,
        rotation: settings?.rotation,
      });
      if (st.error) showToast(st.error);
    }
  };

  const handleToggleRecord = async () => {
    if (!window.phonecam) return;
    if (recordingStatus.recording) {
      const st = await window.phonecam.stopRecording();
      if (st.filePath) showToast(`${t.savedToast}: ${st.filePath}`);
    } else {
      const st = await window.phonecam.startRecording();
      if (st.error) showToast(st.error);
    }
  };

  const handleSnapshot = async () => {
    if (!canvasRef.current || !window.phonecam) return;
    if (!decodedDimensions || !previewEnabled || !settings?.videoEnabled) {
      showToast(t.noFrameSnapshot);
      return;
    }
    const dataUrl = canvasRef.current.toDataURL('image/png');
    const res = await window.phonecam.saveSnapshot(dataUrl);
    if (res.ok && res.filePath) {
      showToast(`${t.photoSavedToast}: ${res.filePath}`);
    } else if (res.error) {
      showToast(res.error);
    }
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
        onToggleLang={() => setLang((l) => (l === 'tr' ? 'en' : 'tr'))}
        connection={connection}
        capabilities={capabilities}
        settings={settings}
        telemetry={telemetry}
        vcamStatus={vcamStatus}
        recordingStatus={recordingStatus}
        previewEnabled={previewEnabled}
        onToggleCamera={() => settings && handleUpdateParams({ videoEnabled: !settings.videoEnabled })}
        onToggleMic={() => settings && handleUpdateParams({ audioEnabled: !settings.audioEnabled })}
        onTogglePreview={handleTogglePreview}
        onToggleVcam={handleToggleVcam}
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
          qrInfo={qrInfo}
          vcamStatus={vcamStatus}
          installingDriver={installingDriver}
          onRefresh={() => void window.phonecam?.refreshDevices().then(setDevices)}
          onSelectQrIp={(ip) => void window.phonecam?.setQrIp(ip).then(setQrInfo)}
          onRegenerateQr={() => void window.phonecam?.regenerateQrToken().then(setQrInfo)}
          onAllowFirewall={async () => {
            const res = await window.phonecam?.allowQrFirewall();
            if (res?.ok) {
              showToast(t.qrFirewallSuccess);
            } else if (res?.error) {
              showToast(res.error);
            }
          }}
          onInstallDriver={handleInstallDriver}
          onConnectUsb={(serial, pin) => void window.phonecam?.connectUsb(serial, pin)}
          onConnectWifi={(host, port, pin) => void window.phonecam?.connectWifi(host, port, pin)}
          onSubmitPin={(pin) => void window.phonecam?.submitPin(pin)}
          onLoadDemo={(profile) => void window.phonecam?.loadDemoProfile(profile)}
        />
      ) : (
        <main className="flex-1 flex min-h-0 overflow-hidden">
          <VideoCanvas
            lang={lang}
            canvasRef={canvasRef}
            activeCamera={activeCamera}
            settings={settings}
            telemetry={telemetry}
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
            detectedVirtualCable={audioPlayer.detectedVirtualCable}
            onActivateVirtualCable={() => {
              void audioPlayer.activateVirtualCable().then((ok) => {
                if (ok) showToast(t.virtualCableActivated);
              });
            }}
            selectedAudioDeviceId={audioPlayer.selectedDeviceId}
            onSelectAudioDevice={(id) => void audioPlayer.selectOutputDevice(id)}
            onOpenVbCableDownload={() => void window.phonecam?.openExternalUrl('https://vb-audio.com/Cable/')}
            vcamStatus={vcamStatus}
            vcamTarget={vcamTarget}
            onChangeVcamTarget={setVcamTarget}
            onToggleVcam={handleToggleVcam}
            installingDriver={installingDriver}
            onInstallDriver={handleInstallDriver}
            onUninstallDriver={handleUninstallDriver}
            onOpenMediaFolder={() => void window.phonecam?.openMediaFolder()}
          />
        </main>
      )}

      {toast && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl bg-[#182133] border border-sky-400/40 text-xs text-sky-100 shadow-2xl z-50">
          {toast}
        </div>
      )}
    </div>
  );
}
