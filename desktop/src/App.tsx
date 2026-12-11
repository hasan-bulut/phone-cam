import React, { useEffect, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { ConnectionView } from './components/ConnectionView';
import { VideoCanvas } from './components/VideoCanvas';
import { ControlSidebar } from './components/ControlSidebar';
import { useVideoDecoder } from './hooks/useVideoDecoder';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import { Lang } from './i18n';
import {
  CameraPreset,
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  DiscoveredDevice,
  RecordingStatus,
  TelemetryData,
  VirtualCamStatus,
} from './types';

export default function App() {
  const [lang, setLang] = useState<Lang>('tr');
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus>({ state: 'disconnected' });
  const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
  const [settings, setSettings] = useState<CameraSettings | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [presets, setPresets] = useState<CameraPreset[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const [vcamStatus, setVcamStatus] = useState<VirtualCamStatus>({
    active: false,
    backend: 'none',
    availableBackends: [],
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const [vcamTarget, setVcamTarget] = useState<{
    width: number;
    height: number;
    fps: number;
    backend: 'obs' | 'unity';
  }>({
    width: 1920,
    height: 1080,
    fps: 60,
    backend: 'obs',
  });
  const [recordingStatus, setRecordingStatus] = useState<RecordingStatus>({
    recording: false,
    durationSec: 0,
    sizeBytes: 0,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const { feedPacket, resetDecoder, decodedDimensions, decoderError } = useVideoDecoder(canvasRef, {
    rotation: settings?.rotation || 0,
    mirrorH: settings?.mirrorH || false,
    mirrorV: settings?.mirrorV || false,
  });

  const audioPlayer = useAudioPlayer();

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  };

  useEffect(() => {
    if (!window.phonecam) return;

    void window.phonecam.getDevices().then(setDevices);
    void window.phonecam.listPresets().then(setPresets);
    void window.phonecam.getVcamStatus().then((st) => {
      setVcamStatus(st);
      if (st.availableBackends.length > 0) {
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
        }
      }),
      window.phonecam.onCapabilities((caps) => {
        setCapabilities(caps);
        if (caps.currentState) {
          setSettings(caps.currentState);
        }
      }),
      window.phonecam.onStateSync(({ settings: s }) => {
        setSettings(s);
      }),
      window.phonecam.onTelemetry(setTelemetry),
      window.phonecam.onPhoneError((err) => {
        showToast(`${err.code}: ${err.message}`);
      }),
      window.phonecam.onVcamStatus(setVcamStatus),
      window.phonecam.onRecordingStatus(setRecordingStatus),
      window.phonecam.onVideoPacket(feedPacket),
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
    void window.phonecam?.setParams(patch);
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
      if (st.filePath) showToast(`Kaydedildi: ${st.filePath}`);
    } else {
      const st = await window.phonecam.startRecording();
      if (st.error) showToast(st.error);
    }
  };

  const handleSnapshot = async () => {
    if (!canvasRef.current || !window.phonecam) return;
    const dataUrl = canvasRef.current.toDataURL('image/png');
    const res = await window.phonecam.saveSnapshot(dataUrl);
    if (res.ok && res.filePath) {
      showToast(`Fotoğraf kaydedildi: ${res.filePath}`);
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
          onRefresh={() => void window.phonecam?.refreshDevices().then(setDevices)}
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
            vcamTarget={vcamTarget}
            onChangeVcamTarget={setVcamTarget}
            onToggleVcam={handleToggleVcam}
            onOpenMediaFolder={() => void window.phonecam?.openMediaFolder()}
          />
        </main>
      )}

      {/* Subtle Toast Banner */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl bg-[#182133] border border-sky-400/40 text-xs text-sky-100 shadow-2xl z-50">
          {toast}
        </div>
      )}
    </div>
  );
}
