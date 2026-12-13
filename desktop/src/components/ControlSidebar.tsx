import React, { useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  Download,
  ExternalLink,
  Flashlight,
  FlipHorizontal2,
  FlipVertical2,
  FolderOpen,
  Lock,
  Mic,
  MicOff,
  MonitorPlay,
  RotateCw,
  Save,
  Sliders,
  Sparkles,
  Trash2,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react';
import {
  CameraCapability,
  CameraPreset,
  CameraSettings,
  DeviceCapabilities,
  VirtualCamStatus,
} from '../types';
import { AudioOutputDevice } from '../hooks/useAudioPlayer';
import { Lang, translations } from '../i18n';

interface ControlSidebarProps {
  lang: Lang;
  capabilities: DeviceCapabilities;
  activeCamera: CameraCapability;
  settings: CameraSettings;
  onUpdateParams: (patch: Partial<CameraSettings>) => void;
  presets: CameraPreset[];
  onSavePreset: (name: string) => void;
  onDeletePreset: (id: string) => void;
  onApplyPreset: (preset: CameraPreset) => void;
  // Audio monitoring & Virtual Mic
  audioMonitorEnabled: boolean;
  onToggleAudioMonitor: (v: boolean) => void;
  audioGain: number;
  onUpdateAudioGain: (v: number) => void;
  audioVuLevel: number;
  audioOutputDevices: AudioOutputDevice[];
  detectedVirtualCable: AudioOutputDevice | null;
  onActivateVirtualCable: () => void;
  selectedAudioDeviceId: string;
  onSelectAudioDevice: (id: string) => void;
  onOpenVbCableDownload: () => void;
  // Virtual cam & standalone driver
  vcamStatus: VirtualCamStatus;
  vcamTarget: { width: number; height: number; fps: number; backend: 'phonecam' | 'obs' | 'unity' };
  onChangeVcamTarget: (next: { width: number; height: number; fps: number; backend: 'phonecam' | 'obs' | 'unity' }) => void;
  onToggleVcam: () => void;
  installingDriver: boolean;
  onInstallDriver: () => void;
  onUninstallDriver: () => void;
  onOpenMediaFolder: () => void;
}

type TabKey = 'video' | 'pro' | 'audio' | 'presets';

const SHUTTER_PRESETS_NS = [
  { label: '1/4000', ns: 250_000 },
  { label: '1/2000', ns: 500_000 },
  { label: '1/1000', ns: 1_000_000 },
  { label: '1/500', ns: 2_000_000 },
  { label: '1/250', ns: 4_000_000 },
  { label: '1/120', ns: 8_333_333 },
  { label: '1/60', ns: 16_666_666 },
  { label: '1/30', ns: 33_333_333 },
  { label: '1/15', ns: 66_666_666 },
  { label: '1/8', ns: 125_000_000 },
  { label: '1/4', ns: 250_000_000 },
];

export const ControlSidebar: React.FC<ControlSidebarProps> = ({
  lang,
  capabilities,
  activeCamera,
  settings,
  onUpdateParams,
  presets,
  onSavePreset,
  onDeletePreset,
  onApplyPreset,
  audioMonitorEnabled,
  onToggleAudioMonitor,
  audioGain,
  onUpdateAudioGain,
  audioVuLevel,
  audioOutputDevices,
  detectedVirtualCable,
  onActivateVirtualCable,
  selectedAudioDeviceId,
  onSelectAudioDevice,
  onOpenVbCableDownload,
  vcamStatus,
  vcamTarget,
  onChangeVcamTarget,
  onToggleVcam,
  installingDriver,
  onInstallDriver,
  onUninstallDriver,
  onOpenMediaFolder,
}) => {
  const t = translations[lang];
  const [tab, setTab] = useState<TabKey>('video');
  const [presetName, setPresetName] = useState('');

  const currentProfile =
    activeCamera.videoProfiles.find((p) => p.width === settings.width && p.height === settings.height) ||
    activeCamera.videoProfiles[0];

  const getFpsListForCodec = (prof: typeof currentProfile, codec: string): number[] => {
    if (!prof) return [30];
    const perCodec = prof.fpsByCodec?.[codec];
    return perCodec && perCodec.length > 0 ? perCodec : prof.fpsList;
  };

  const activeCodecFpsList = getFpsListForCodec(currentProfile, settings.codec);

  const formatMaxResShort = (prof?: { width: number; height: number }) => {
    if (!prof) return '—';
    if (prof.width >= 3840) return '4K';
    if (prof.width >= 2560) return '2K';
    return `${prof.height}p`;
  };

  const handleCameraSwitch = (cameraId: string) => {
    const cam = capabilities.cameras.find((c) => c.id === cameraId);
    if (!cam) return;
    const matchedProfile =
      cam.videoProfiles.find((p) => p.width === settings.width && p.height === settings.height) ||
      cam.videoProfiles[0];
    const nextCodec = matchedProfile?.codecs.includes(settings.codec)
      ? settings.codec
      : matchedProfile?.codecs[0] || 'h264';
    const codecFps = getFpsListForCodec(matchedProfile, nextCodec);
    const nextFps = codecFps.includes(settings.fps)
      ? settings.fps
      : codecFps[codecFps.length - 1] || 30;

    onUpdateParams({
      cameraId: cam.id,
      width: matchedProfile?.width || settings.width,
      height: matchedProfile?.height || settings.height,
      fps: nextFps,
      codec: nextCodec,
      zoom: Math.max(cam.zoom.min, Math.min(cam.zoom.max, 1.0)),
      focusMode: settings.focusMode === 'manual' && cam.focus.manualSupported ? 'manual' : 'auto',
      afLock: cam.focus.autoSupported ? settings.afLock : false,
      exposureMode: settings.exposureMode === 'manual' && cam.exposure.manualSupported ? 'manual' : 'auto',
      evCompensation: cam.exposure.compensationSupported
        ? Math.max(cam.exposure.evMin, Math.min(cam.exposure.evMax, settings.evCompensation))
        : 0,
      aeLock: cam.exposure.aeLockSupported ? settings.aeLock : false,
      awbMode: cam.whiteBalance.modes.includes(settings.awbMode)
        ? settings.awbMode
        : cam.whiteBalance.modes[0] || 'auto',
      torchEnabled: false,
      torchStrength: cam.flash.defaultStrength || 1,
      oisEnabled: cam.stabilization.oisSupported ? settings.oisEnabled : false,
      eisEnabled: cam.stabilization.eisSupported ? settings.eisEnabled : false,
    });
  };

  const handleResolutionChange = (val: string) => {
    const [w, h] = val.split('x').map(Number);
    const prof = activeCamera.videoProfiles.find((p) => p.width === w && p.height === h);
    if (!prof) return;
    const nextCodec = prof.codecs.includes(settings.codec) ? settings.codec : prof.codecs[0] || 'h264';
    const codecFps = getFpsListForCodec(prof, nextCodec);
    const nextFps = codecFps.includes(settings.fps)
      ? settings.fps
      : codecFps[codecFps.length - 1] || 30;
    const suggestedBitrate = w >= 3840 ? Math.max(settings.bitrateMbps, 35) : settings.bitrateMbps;
    onUpdateParams({ width: w, height: h, fps: nextFps, codec: nextCodec, bitrateMbps: suggestedBitrate });
  };

  const handleCodecChange = (codec: string) => {
    const codecFps = getFpsListForCodec(currentProfile, codec);
    const nextFps = codecFps.includes(settings.fps)
      ? settings.fps
      : codecFps[codecFps.length - 1] || 30;
    onUpdateParams({ codec, fps: nextFps });
  };

  const validShutters = SHUTTER_PRESETS_NS.filter(
    (s) => s.ns >= activeCamera.exposure.exposureTimeNsMin && s.ns <= activeCamera.exposure.exposureTimeNsMax
  );

  return (
    <aside className="w-[340px] shrink-0 bg-[#111827] border-l border-[#243047] flex flex-col h-full">
      {/* Tab Navigation */}
      <div className="grid grid-cols-4 border-b border-[#243047] bg-[#0D1321] p-1 gap-1">
        {(
          [
            { key: 'video', label: t.tabVideo, icon: Video },
            { key: 'pro', label: t.tabPro, icon: Sliders },
            { key: 'audio', label: t.tabAudio, icon: Volume2 },
            { key: 'presets', label: t.tabPresets, icon: Bookmark },
          ] as const
        ).map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`py-2 px-1 rounded-lg text-[11px] font-semibold flex flex-col items-center gap-1 transition ${
              tab === key
                ? 'bg-[#182133] text-sky-400 border border-[#243047]'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div className="flex-1 overflow-y-auto p-4 space-y-5">
        {/* ==================== TAB 1: VIDEO & LENS ==================== */}
        {tab === 'video' && (
          <>
            {/* Independent Camera On/Off (enables Audio-Only Mic Mode) */}
            <Section title={t.cameraTransmission}>
              <ToggleRow
                label={settings.videoEnabled ? t.cameraOn : t.cameraOff}
                checked={settings.videoEnabled}
                onChange={(v) => onUpdateParams({ videoEnabled: v })}
                icon={
                  settings.videoEnabled ? (
                    <Video className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <VideoOff className="w-4 h-4 text-rose-400" />
                  )
                }
              />
            </Section>

            {/* Camera / Lens Selector */}
            <Section title={t.lens} badge={activeCamera.hardwareLevel}>
              <div className="grid grid-cols-1 gap-1.5">
                {capabilities.cameras.map((cam) => (
                  <button
                    key={cam.id}
                    onClick={() => handleCameraSwitch(cam.id)}
                    className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-between border transition ${
                      cam.id === activeCamera.id
                        ? 'bg-sky-500/15 border-sky-400/50 text-sky-200'
                        : 'bg-[#182133] border-[#243047] text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    <span className="truncate">{cam.label}</span>
                    <span className="text-[10px] font-mono text-slate-400 ml-2 shrink-0">
                      {formatMaxResShort(cam.videoProfiles[0])} · {cam.zoom.max.toFixed(0)}x
                    </span>
                  </button>
                ))}
              </div>
            </Section>

            {/* Resolution + FPS + Codec (strictly from phone's hardware intersection!) */}
            <Section title={t.resolution}>
              <select
                value={`${settings.width}x${settings.height}`}
                onChange={(e) => handleResolutionChange(e.target.value)}
                className="w-full h-9 px-3 rounded-lg bg-[#182133] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
              >
                {activeCamera.videoProfiles.map((p) => {
                  const tag =
                    p.width >= 3840 ? '4K UHD' : p.width >= 2560 ? '2K QHD' : p.width >= 1920 ? '1080p FHD' : `${p.height}p`;
                  return (
                    <option key={`${p.width}x${p.height}`} value={`${p.width}x${p.height}`}>
                      {tag} ({p.width}×{p.height}) — max {Math.max(...p.fpsList)}fps
                    </option>
                  );
                })}
              </select>

              <div className="grid grid-cols-2 gap-2.5 mt-3">
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.fps}</label>
                  <div className="flex flex-wrap gap-1">
                    {activeCodecFpsList.map((fps) => (
                      <button
                        key={fps}
                        onClick={() => onUpdateParams({ fps })}
                        className={`px-2.5 py-1.5 rounded-md text-xs font-mono font-semibold border transition ${
                          settings.fps === fps
                            ? 'bg-sky-500 text-slate-950 border-sky-400'
                            : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                        }`}
                      >
                        {fps}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.codec}</label>
                  <div className="flex gap-1">
                    {(currentProfile?.codecs || ['h264']).map((codec) => (
                      <button
                        key={codec}
                        onClick={() => handleCodecChange(codec)}
                        className={`flex-1 py-1.5 rounded-md text-xs font-mono font-semibold uppercase border transition ${
                          settings.codec === codec
                            ? 'bg-sky-500 text-slate-950 border-sky-400'
                            : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                        }`}
                      >
                        {codec}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </Section>

            {/* Live Zoom */}
            {activeCamera.zoom.supported && (
              <Section title={t.zoom} badge={`${settings.zoom.toFixed(1)}x`}>
                <input
                  type="range"
                  min={activeCamera.zoom.min}
                  max={activeCamera.zoom.max}
                  step={0.1}
                  value={settings.zoom}
                  onChange={(e) => onUpdateParams({ zoom: parseFloat(e.target.value) })}
                  className="w-full"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {activeCamera.zoom.presets.map((z) => (
                    <button
                      key={z}
                      onClick={() => onUpdateParams({ zoom: z })}
                      className={`px-2 py-1 rounded-md text-[11px] font-mono border transition ${
                        Math.abs(settings.zoom - z) < 0.08
                          ? 'bg-sky-500 text-slate-950 border-sky-400 font-bold'
                          : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                      }`}
                    >
                      {z < 1 ? z.toFixed(1) : Number.isInteger(z) ? z : z.toFixed(1)}x
                    </button>
                  ))}
                </div>
              </Section>
            )}

            {/* Live Bitrate */}
            <Section title={t.bitrate} badge={`${settings.bitrateMbps.toFixed(0)} Mbps`}>
              <input
                type="range"
                min={2}
                max={80}
                step={1}
                value={settings.bitrateMbps}
                onChange={(e) => onUpdateParams({ bitrateMbps: parseFloat(e.target.value) })}
                className="w-full"
              />
              <div className="flex justify-between text-[10px] font-mono text-slate-500 mt-1">
                <span>2 Mbps</span>
                <span>20 Mbps</span>
                <span>50 Mbps</span>
                <span>80 Mbps</span>
              </div>
            </Section>

            {/* Torch / Flash */}
            {activeCamera.flash.supported && (
              <Section title={t.torch}>
                <div className="flex items-center justify-between gap-2">
                  <button
                    onClick={() => onUpdateParams({ torchEnabled: !settings.torchEnabled })}
                    className={`flex-1 h-9 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 border transition ${
                      settings.torchEnabled
                        ? 'bg-amber-400 text-slate-950 border-amber-300'
                        : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                    }`}
                  >
                    <Flashlight className="w-4 h-4" />
                    <span>{settings.torchEnabled ? 'ON' : 'OFF'}</span>
                  </button>
                </div>
                {settings.torchEnabled && activeCamera.flash.strengthControlSupported && (
                  <div className="mt-2.5">
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>{t.torchStrength}</span>
                      <span className="font-mono text-amber-300">
                        {settings.torchStrength} / {activeCamera.flash.maxStrength}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={activeCamera.flash.maxStrength}
                      step={1}
                      value={settings.torchStrength}
                      onChange={(e) => onUpdateParams({ torchStrength: parseInt(e.target.value, 10) })}
                      className="w-full"
                    />
                  </div>
                )}
              </Section>
            )}

            {/* Orientation & Mirror */}
            <Section title={t.transform}>
              <div className="grid grid-cols-3 gap-2">
                <button
                  onClick={() => onUpdateParams({ rotation: (settings.rotation + 90) % 360 })}
                  className="h-9 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-xs text-slate-200 flex items-center justify-center gap-1.5"
                >
                  <RotateCw className="w-3.5 h-3.5 text-sky-400" />
                  <span>{settings.rotation}°</span>
                </button>
                <button
                  onClick={() => onUpdateParams({ mirrorH: !settings.mirrorH })}
                  className={`h-9 rounded-lg border text-xs flex items-center justify-center gap-1.5 ${
                    settings.mirrorH
                      ? 'bg-sky-500/20 border-sky-400 text-sky-300'
                      : 'bg-[#182133] border-[#243047] text-slate-300'
                  }`}
                >
                  <FlipHorizontal2 className="w-3.5 h-3.5" />
                  <span>H</span>
                </button>
                <button
                  onClick={() => onUpdateParams({ mirrorV: !settings.mirrorV })}
                  className={`h-9 rounded-lg border text-xs flex items-center justify-center gap-1.5 ${
                    settings.mirrorV
                      ? 'bg-sky-500/20 border-sky-400 text-sky-300'
                      : 'bg-[#182133] border-[#243047] text-slate-300'
                  }`}
                >
                  <FlipVertical2 className="w-3.5 h-3.5" />
                  <span>V</span>
                </button>
              </div>
            </Section>
          </>
        )}

        {/* ==================== TAB 2: PRO / MANUAL ==================== */}
        {tab === 'pro' && (
          <>
            <div className="text-[11px] text-slate-400 bg-[#182133]/70 border border-[#243047] rounded-lg px-3 py-2">
              {t.unsupportedNotice} ({t.hwLevel}: <span className="text-sky-300 font-mono">{activeCamera.hardwareLevel}</span>)
            </div>

            {/* Focus Controls */}
            {(activeCamera.focus.autoSupported || activeCamera.focus.manualSupported) && (
              <Section title={t.focus}>
                <div className="flex gap-1.5">
                  {activeCamera.focus.autoSupported && (
                    <button
                      onClick={() => onUpdateParams({ focusMode: 'auto' })}
                      className={`flex-1 py-1.5 rounded-lg text-xs font-semibold border ${
                        settings.focusMode === 'auto'
                          ? 'bg-sky-500 text-slate-950 border-sky-400'
                          : 'bg-[#182133] text-slate-300 border-[#243047]'
                      }`}
                    >
                      {t.auto}
                    </button>
                  )}
                  {activeCamera.focus.manualSupported && (
                    <button
                      onClick={() => onUpdateParams({ focusMode: 'manual' })}
                      className={`flex-1 py-1.5 rounded-lg text-xs font-semibold border ${
                        settings.focusMode === 'manual'
                          ? 'bg-sky-500 text-slate-950 border-sky-400'
                          : 'bg-[#182133] text-slate-300 border-[#243047]'
                      }`}
                    >
                      {t.manual}
                    </button>
                  )}
                </div>

                {settings.focusMode === 'auto' && (
                  <div className="mt-2.5 space-y-2">
                    <button
                      onClick={() => onUpdateParams({ afLock: !settings.afLock })}
                      className={`w-full h-8 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border ${
                        settings.afLock
                          ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                          : 'bg-[#182133] border-[#243047] text-slate-300'
                      }`}
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>{t.afLock}</span>
                    </button>
                    {activeCamera.focus.tapToFocusSupported && (
                      <div className="text-[11px] text-slate-500">{t.tapFocusHint}</div>
                    )}
                  </div>
                )}

                {settings.focusMode === 'manual' && activeCamera.focus.manualSupported && (
                  <div className="mt-2.5">
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>{t.manualFocus}</span>
                      <span className="font-mono text-sky-300">{settings.manualFocusDistance.toFixed(2)} D</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={activeCamera.focus.minFocusDistance}
                      step={0.05}
                      value={settings.manualFocusDistance}
                      onChange={(e) => onUpdateParams({ manualFocusDistance: parseFloat(e.target.value) })}
                      className="w-full"
                    />
                  </div>
                )}
              </Section>
            )}

            {/* Exposure Controls */}
            <Section title={t.exposure}>
              {activeCamera.exposure.manualSupported && (
                <div className="flex gap-1.5 mb-2.5">
                  <button
                    onClick={() => onUpdateParams({ exposureMode: 'auto' })}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-semibold border ${
                      settings.exposureMode === 'auto'
                        ? 'bg-sky-500 text-slate-950 border-sky-400'
                        : 'bg-[#182133] text-slate-300 border-[#243047]'
                    }`}
                  >
                    {t.auto}
                  </button>
                  <button
                    onClick={() => onUpdateParams({ exposureMode: 'manual' })}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-semibold border ${
                      settings.exposureMode === 'manual'
                        ? 'bg-sky-500 text-slate-950 border-sky-400'
                        : 'bg-[#182133] text-slate-300 border-[#243047]'
                    }`}
                  >
                    {t.manual} (ISO / Shutter)
                  </button>
                </div>
              )}

              {settings.exposureMode === 'auto' ? (
                <div className="space-y-2.5">
                  {activeCamera.exposure.compensationSupported && (
                    <div>
                      <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                        <span>{t.evComp}</span>
                        <span className="font-mono text-sky-300">
                          {(settings.evCompensation * activeCamera.exposure.evStep).toFixed(1)} EV
                        </span>
                      </div>
                      <input
                        type="range"
                        min={activeCamera.exposure.evMin}
                        max={activeCamera.exposure.evMax}
                        step={1}
                        value={settings.evCompensation}
                        onChange={(e) => onUpdateParams({ evCompensation: parseInt(e.target.value, 10) })}
                        className="w-full"
                      />
                    </div>
                  )}
                  {activeCamera.exposure.aeLockSupported && (
                    <button
                      onClick={() => onUpdateParams({ aeLock: !settings.aeLock })}
                      className={`w-full h-8 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border ${
                        settings.aeLock
                          ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                          : 'bg-[#182133] border-[#243047] text-slate-300'
                      }`}
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>{t.aeLock}</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <div>
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>{t.iso}</span>
                      <span className="font-mono text-sky-300">ISO {settings.iso}</span>
                    </div>
                    <input
                      type="range"
                      min={activeCamera.exposure.isoMin}
                      max={activeCamera.exposure.isoMax}
                      step={10}
                      value={settings.iso}
                      onChange={(e) => onUpdateParams({ iso: parseInt(e.target.value, 10) })}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1.5">{t.shutter}</label>
                    <div className="flex flex-wrap gap-1">
                      {validShutters.map((sh) => (
                        <button
                          key={sh.label}
                          onClick={() => onUpdateParams({ exposureTimeNs: sh.ns })}
                          className={`px-2 py-1 rounded text-[11px] font-mono border ${
                            Math.abs(settings.exposureTimeNs - sh.ns) < sh.ns * 0.15
                              ? 'bg-sky-500 text-slate-950 border-sky-400 font-bold'
                              : 'bg-[#182133] text-slate-300 border-[#243047]'
                          }`}
                        >
                          {sh.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </Section>

            {/* White Balance */}
            <Section title={t.whiteBalance}>
              <div className="flex flex-wrap gap-1.5">
                {activeCamera.whiteBalance.modes.map((mode) => (
                  <button
                    key={mode}
                    onClick={() => onUpdateParams({ awbMode: mode })}
                    className={`px-2.5 py-1 rounded-md text-[11px] capitalize border ${
                      settings.awbMode === mode
                        ? 'bg-sky-500 text-slate-950 border-sky-400 font-semibold'
                        : 'bg-[#182133] text-slate-300 border-[#243047]'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              {settings.awbMode === 'manual' && activeCamera.whiteBalance.manualKelvinSupported && (
                <div className="mt-2.5">
                  <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                    <span>{t.kelvin}</span>
                    <span className="font-mono text-amber-300">{settings.kelvin} K</span>
                  </div>
                  <input
                    type="range"
                    min={activeCamera.whiteBalance.kelvinMin}
                    max={activeCamera.whiteBalance.kelvinMax}
                    step={100}
                    value={settings.kelvin}
                    onChange={(e) => onUpdateParams({ kelvin: parseInt(e.target.value, 10) })}
                    className="w-full"
                  />
                </div>
              )}
            </Section>

            {/* Stabilization */}
            {(activeCamera.stabilization.oisSupported || activeCamera.stabilization.eisSupported) && (
              <Section title={t.stabilization}>
                <div className="space-y-2">
                  {activeCamera.stabilization.oisSupported && (
                    <ToggleRow
                      label={t.ois}
                      checked={settings.oisEnabled}
                      onChange={(v) => onUpdateParams({ oisEnabled: v })}
                    />
                  )}
                  {activeCamera.stabilization.eisSupported && (
                    <ToggleRow
                      label={t.eis}
                      checked={settings.eisEnabled}
                      onChange={(v) => onUpdateParams({ eisEnabled: v })}
                    />
                  )}
                </div>
              </Section>
            )}

            {/* Image Tuning */}
            <Section title={t.imageTuning}>
              <div className="space-y-2.5">
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.antiBanding}</label>
                  <div className="flex gap-1">
                    {activeCamera.antiBandingModes.map((m) => (
                      <button
                        key={m}
                        onClick={() => onUpdateParams({ antiBanding: m })}
                        className={`flex-1 py-1 rounded text-[11px] uppercase border ${
                          settings.antiBanding === m
                            ? 'bg-sky-500 text-slate-950 border-sky-400 font-semibold'
                            : 'bg-[#182133] text-slate-300 border-[#243047]'
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1">{t.noiseReduction}</label>
                    <select
                      value={settings.noiseReduction}
                      onChange={(e) => onUpdateParams({ noiseReduction: e.target.value })}
                      className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                    >
                      {activeCamera.noiseReductionModes.map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1">{t.edgeMode}</label>
                    <select
                      value={settings.edgeMode}
                      onChange={(e) => onUpdateParams({ edgeMode: e.target.value })}
                      className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                    >
                      {activeCamera.edgeModes.map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </Section>
          </>
        )}

        {/* ==================== TAB 3: AUDIO & OUTPUT ==================== */}
        {tab === 'audio' && (
          <>
            {/* Phone Mic Capture */}
            <Section title={t.audioStream}>
              <ToggleRow
                label={settings.audioEnabled ? t.micActive : t.micOff}
                checked={settings.audioEnabled}
                onChange={(v) => onUpdateParams({ audioEnabled: v })}
                icon={settings.audioEnabled ? <Mic className="w-4 h-4 text-emerald-400" /> : <MicOff className="w-4 h-4 text-slate-500" />}
              />

              {settings.audioEnabled && (
                <div className="space-y-3 mt-3">
                  {/* Live VU Meter */}
                  <div className="h-2.5 rounded-full bg-[#090D16] overflow-hidden border border-[#243047]">
                    <div
                      className="h-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500 transition-all duration-75"
                      style={{ width: `${audioVuLevel}%` }}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] text-slate-400 block mb-1">{t.audioSource}</label>
                      <select
                        value={settings.audioSource}
                        onChange={(e) => onUpdateParams({ audioSource: e.target.value })}
                        className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                      >
                        {capabilities.audioSources.map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400 block mb-1">{t.audioChannels}</label>
                      <div className="flex gap-1">
                        <button
                          onClick={() => onUpdateParams({ audioChannels: 1 })}
                          className={`flex-1 h-8 rounded-lg text-xs border ${
                            settings.audioChannels === 1
                              ? 'bg-sky-500 text-slate-950 border-sky-400 font-semibold'
                              : 'bg-[#182133] text-slate-300 border-[#243047]'
                          }`}
                        >
                          {t.mono}
                        </button>
                        <button
                          onClick={() => onUpdateParams({ audioChannels: 2 })}
                          className={`flex-1 h-8 rounded-lg text-xs border ${
                            settings.audioChannels === 2
                              ? 'bg-sky-500 text-slate-950 border-sky-400 font-semibold'
                              : 'bg-[#182133] text-slate-300 border-[#243047]'
                          }`}
                        >
                          {t.stereo}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </Section>

            {/* PC Audio Output / Virtual Mic */}
            <Section title={t.pcAudioMonitor}>
              <ToggleRow
                label={t.enableMonitor}
                checked={audioMonitorEnabled}
                onChange={onToggleAudioMonitor}
              />
              <div className="mt-3 space-y-2.5">
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.outputDevice}</label>
                  <select
                    value={selectedAudioDeviceId}
                    onChange={(e) => onSelectAudioDevice(e.target.value)}
                    className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                  >
                    {audioOutputDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                    <span>{t.gain}</span>
                    <span className="font-mono text-sky-300">{Math.round(audioGain * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={audioGain}
                    onChange={(e) => onUpdateAudioGain(parseFloat(e.target.value))}
                    className="w-full"
                  />
                </div>

                {detectedVirtualCable ? (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-2">
                    <div className="text-[11px] text-emerald-200 leading-relaxed">
                      <span className="font-semibold">{t.virtualCableFound}:</span> {detectedVirtualCable.label}
                    </div>
                    {(!audioMonitorEnabled || selectedAudioDeviceId !== detectedVirtualCable.deviceId) && (
                      <button
                        onClick={onActivateVirtualCable}
                        className="w-full h-8 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        <span>{t.activateVirtualCable}</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-300 bg-sky-500/10 border border-sky-500/20 rounded-lg p-2.5 space-y-2 leading-relaxed">
                    <div>{t.virtualMicTip}</div>
                    <button
                      onClick={onOpenVbCableDownload}
                      className="w-full h-8 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-sky-500/30 text-sky-300 text-xs font-semibold flex items-center justify-center gap-1.5"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>{t.downloadVbCable}</span>
                    </button>
                  </div>
                )}
              </div>
            </Section>

            {/* Standalone PhoneCam Device Driver Card */}
            <Section title={t.driverCardTitle}>
              <div className="p-3 rounded-xl bg-[#182133] border border-[#243047] space-y-2.5">
                <div className="flex items-start gap-2 text-xs">
                  <CheckCircle2
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      vcamStatus.phonecamDriverInstalled ? 'text-emerald-400' : 'text-amber-400'
                    }`}
                  />
                  <span className="text-slate-200 leading-relaxed">
                    {vcamStatus.phonecamDriverInstalled ? t.driverInstalled : t.driverNotInstalled}
                  </span>
                </div>
                <div className="flex gap-2">
                  {!vcamStatus.phonecamDriverInstalled ? (
                    <button
                      disabled={installingDriver}
                      onClick={onInstallDriver}
                      className="flex-1 h-8 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{installingDriver ? t.installingDriver : t.installDriver}</span>
                    </button>
                  ) : (
                    <button
                      disabled={installingDriver}
                      onClick={onUninstallDriver}
                      className="flex-1 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-semibold"
                    >
                      {t.uninstallDriver}
                    </button>
                  )}
                </div>
              </div>
            </Section>

            {/* Virtual Camera Output Settings */}
            <Section title={t.vcamSettings}>
              <div className="space-y-2.5">
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.vcamBackend}</label>
                  <select
                    value={vcamTarget.backend}
                    onChange={(e) =>
                      onChangeVcamTarget({
                        ...vcamTarget,
                        backend: e.target.value as 'phonecam' | 'obs' | 'unity',
                      })
                    }
                    className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                  >
                    <option value="phonecam">
                      PhoneCam Camera (Standalone) {vcamStatus.phonecamDriverInstalled ? '✓' : `(${t.notInstalled})`}
                    </option>
                    <option value="obs">
                      OBS Virtual Camera {vcamStatus.availableBackends.includes('obs') ? '✓' : `(${t.notDetected})`}
                    </option>
                    <option value="unity">
                      UnityCapture {vcamStatus.availableBackends.includes('unity') ? '✓' : `(${t.notInstalled})`}
                    </option>
                  </select>
                </div>

                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.vcamResolution}</label>
                  <select
                    value={`${vcamTarget.width}x${vcamTarget.height}@${vcamTarget.fps}`}
                    onChange={(e) => {
                      const [res, fpsStr] = e.target.value.split('@');
                      const [w, h] = res.split('x').map(Number);
                      onChangeVcamTarget({ ...vcamTarget, width: w, height: h, fps: Number(fpsStr) });
                    }}
                    className="w-full h-8 px-2 rounded-lg bg-[#182133] border border-[#243047] text-xs font-mono text-white"
                  >
                    <option value="3840x2160@60">4K UHD (3840×2160) @ 60fps</option>
                    <option value="3840x2160@30">4K UHD (3840×2160) @ 30fps</option>
                    <option value="1920x1080@60">1080p FHD (1920×1080) @ 60fps</option>
                    <option value="1920x1080@30">1080p FHD (1920×1080) @ 30fps</option>
                    <option value="1280x720@60">720p HD (1280×720) @ 60fps</option>
                    <option value="1280x720@30">720p HD (1280×720) @ 30fps</option>
                  </select>
                </div>

                <button
                  onClick={onToggleVcam}
                  className={`w-full h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition ${
                    vcamStatus.active
                      ? 'bg-sky-500 text-slate-950'
                      : 'bg-[#182133] hover:bg-[#22304a] text-white border border-sky-500/40'
                  }`}
                >
                  <MonitorPlay className="w-4 h-4" />
                  <span>{vcamStatus.active ? t.virtualCamOn : t.virtualCam}</span>
                </button>

                {vcamStatus.error && (
                  <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg p-2">
                    {vcamStatus.error}
                  </div>
                )}

                <div className="text-[11px] text-slate-400">
                  {vcamStatus.availableBackends.length === 0 ? t.vcamNoDriver : t.vcamReadyHint}
                </div>
              </div>
            </Section>

            <button
              onClick={onOpenMediaFolder}
              className="w-full h-9 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-xs font-medium text-slate-200 flex items-center justify-center gap-2"
            >
              <FolderOpen className="w-4 h-4 text-sky-400" />
              <span>{t.recordingFolder}</span>
            </button>
          </>
        )}

        {/* ==================== TAB 4: PRESETS ==================== */}
        {tab === 'presets' && (
          <>
            <Section title={t.savePreset}>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder={t.presetNamePlaceholder}
                  className="flex-1 h-9 px-3 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white focus:outline-none focus:border-sky-400"
                />
                <button
                  onClick={() => {
                    if (!presetName.trim()) return;
                    onSavePreset(presetName.trim());
                    setPresetName('');
                  }}
                  className="h-9 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold flex items-center gap-1"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{t.save}</span>
                </button>
              </div>
            </Section>

            <div className="space-y-2">
              {presets.map((p) => (
                <div
                  key={p.id}
                  className="p-3 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white truncate flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                      <span>{p.name}</span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                      {p.settings.width}×{p.settings.height} @ {p.settings.fps}fps · {p.settings.bitrateMbps}Mbps
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => onApplyPreset(p)}
                      className="h-7 px-2.5 rounded-md bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 text-[11px] font-semibold"
                    >
                      {t.apply}
                    </button>
                    <button
                      onClick={() => onDeletePreset(p.id)}
                      className="h-7 w-7 rounded-md hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 flex items-center justify-center"
                      title={t.delete}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};

const Section: React.FC<{ title: string; badge?: string; children: React.ReactNode }> = ({
  title,
  badge,
  children,
}) => (
  <div className="space-y-2">
    <div className="flex items-center justify-between">
      <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{title}</h3>
      {badge && (
        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300">
          {badge}
        </span>
      )}
    </div>
    {children}
  </div>
);

const ToggleRow: React.FC<{
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  icon?: React.ReactNode;
}> = ({ label, checked, onChange, icon }) => (
  <button
    onClick={() => onChange(!checked)}
    className="w-full px-3 py-2 rounded-lg bg-[#182133] border border-[#243047] flex items-center justify-between text-xs text-slate-200 hover:border-slate-500 transition"
  >
    <span className="flex items-center gap-2">
      {icon}
      <span>{label}</span>
    </span>
    <span
      className={`w-9 h-5 rounded-full p-0.5 transition flex items-center ${
        checked ? 'bg-sky-500 justify-end' : 'bg-slate-700 justify-start'
      }`}
    >
      <span className="w-4 h-4 rounded-full bg-white shadow" />
    </span>
  </button>
);
