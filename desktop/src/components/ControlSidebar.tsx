import React, { useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  Cpu,
  Download,
  Flashlight,
  FlipHorizontal2,
  FolderOpen,
  Info,
  Lock,
  Mic,
  MicOff,
  MonitorPlay,
  RotateCw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Video,
  Volume2,
} from 'lucide-react';
import {
  AppSettings,
  CameraCapability,
  CameraPreset,
  CameraSettings,
  DeviceCapabilities,
  VideoProfile,
  VirtualCamStatus,
} from '../types';
import { AudioOutputDevice } from '../hooks/useAudioPlayer';
import { Lang, translateError, translations } from '../i18n';

export type VcamResolutionPreset =
  | 'auto'
  | '3840x2160'
  | '1920x1080'
  | '1280x720';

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
  // Audio Routing & Gain (Item 7)
  audioMonitorEnabled: boolean;
  onToggleAudioMonitor: (v: boolean) => void;
  audioGain: number;
  onUpdateAudioGain: (v: number) => void;
  audioVuLevel: number;
  audioOutputDevices: AudioOutputDevice[];
  selectedAudioDeviceId: string;
  onSelectAudioDevice: (id: string) => void;
  // Virtual Camera & Driver
  vcamStatus: VirtualCamStatus;
  vcamPreset: VcamResolutionPreset;
  onChangeVcamPreset: (preset: VcamResolutionPreset) => void;
  onToggleVcam: () => void;
  installingDriver: boolean;
  onInstallDriver: () => void;
  onUninstallDriver: () => void;
  appSettings: AppSettings | null;
  onUpdateAppSettings: (patch: Partial<AppSettings>) => void;
  // Media Folder (Item 8)
  onOpenMediaFolder: () => void;
}

type TabKey = 'video' | 'image' | 'audio' | 'presets';

const ALLOWED_WB_MODES = new Set([
  'auto',
  'daylight',
  'cloudy',
  'incandescent',
  'fluorescent',
  'manual',
]);

const SHUTTER_PRESETS_NS = [
  { label: '1/8000', ns: 125_000 },
  { label: '1/4000', ns: 250_000 },
  { label: '1/2000', ns: 500_000 },
  { label: '1/1000', ns: 1_000_000 },
  { label: '1/500', ns: 2_000_000 },
  { label: '1/250', ns: 4_000_000 },
  { label: '1/120', ns: 8_333_333 },
  { label: '1/60', ns: 16_666_666 },
  { label: '1/50', ns: 20_000_000 },
  { label: '1/30', ns: 33_333_333 },
  { label: '1/24', ns: 41_666_666 },
  { label: '1/15', ns: 66_666_666 },
  { label: '1/8', ns: 125_000_000 },
  { label: '1/4', ns: 250_000_000 },
];

function pickBestCodecForFps(prof: VideoProfile | undefined, fps: number, preferredCodec: string): string {
  if (!prof || prof.codecs.length === 0) return preferredCodec || 'h264';
  const supportsFps = (codec: string) => {
    const list = prof.fpsByCodec?.[codec];
    return list && list.length > 0 ? list.includes(fps) : prof.fpsList.includes(fps);
  };
  if (prof.codecs.includes(preferredCodec) && supportsFps(preferredCodec)) {
    return preferredCodec;
  }
  return prof.codecs.find(supportsFps) || prof.codecs[0] || 'h264';
}

function computeRecommendedBitrate(width: number, fps: number): number {
  const highFpsFactor = fps >= 120 ? 1.65 : fps >= 60 ? 1.35 : 1.0;
  const base =
    width >= 7680
      ? 80
      : width >= 5120
        ? 55
        : width >= 3840
          ? 40
          : width >= 2560
            ? 24
            : width >= 1920
              ? 16
              : 9;
  return Math.min(160, Math.round(base * highFpsFactor));
}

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
  selectedAudioDeviceId,
  onSelectAudioDevice,
  vcamStatus,
  vcamPreset,
  onChangeVcamPreset,
  onToggleVcam,
  installingDriver,
  onInstallDriver,
  onUninstallDriver,
  appSettings,
  onUpdateAppSettings,
  onOpenMediaFolder,
}) => {
  const t = translations[lang];
  const [tab, setTab] = useState<TabKey>('video');
  const [presetName, setPresetName] = useState('');

  const currentProfile =
    activeCamera.videoProfiles.find((p) => p.width === settings.width && p.height === settings.height) ||
    activeCamera.videoProfiles[0];

  const availableFpsList = currentProfile?.fpsList?.length ? currentProfile.fpsList : [30];
  const availableCodecs = currentProfile?.codecs?.length ? currentProfile.codecs : capabilities.supportedCodecs;

  const formatPct = (pct: number) => (lang === 'tr' ? `%${pct}` : `${pct}%`);

  const formatCameraFriendlyName = (cam: CameraCapability, idx: number, frontRank: number): string => {
    const raw = cam.label.toLowerCase();
    let base: string;
    if (cam.facing === 'front') {
      base = frontRank > 0 ? `${t.lensFrontMain} ${frontRank + 1}` : t.lensFrontMain;
    } else if (cam.facing === 'external') {
      base = t.lensExternal;
    } else if (raw.includes('ultra wide')) {
      base = t.lensBackUltraWide;
    } else if (raw.includes('periscope')) {
      base = t.lensBackPeriscope;
    } else if (raw.includes('telephoto')) {
      base = t.lensBackTele;
    } else if (raw.includes('main')) {
      base = cam.isLogicalMultiCamera ? `${t.lensBackMain} (Multi)` : t.lensBackMain;
    } else if (raw.includes('wide')) {
      base = t.lensBackWide;
    } else {
      base = `${t.lensBackWide} ${idx + 1}`;
    }

    const specs: string[] = [];
    if (cam.equivFocalMm) specs.push(`${cam.equivFocalMm}mm`);
    if (cam.apertures && cam.apertures.length > 0) specs.push(`f/${cam.apertures[0].toFixed(1)}`);
    return specs.length > 0 ? `${base} (${specs.join(' · ')})` : base;
  };

  const formatMaxResShort = (prof?: { width: number; height: number }) => {
    if (!prof) return '';
    if (prof.width >= 7680) return '8K';
    if (prof.width >= 5760) return '6K';
    if (prof.width >= 5120) return '5K';
    if (prof.width === 4096) return '4K DCI';
    if (prof.width >= 3840) return '4K';
    if (prof.width >= 2560) return '2K';
    return `${prof.height}p`;
  };

  const formatResolutionLabel = (p: VideoProfile) => {
    const tag =
      p.width === 8192
        ? '8K DCI'
        : p.width >= 7680
          ? '8K Ultra HD'
          : p.width >= 5760
            ? '6K UHD'
            : p.width >= 5120
              ? '5K UHD'
              : p.width === 4096
                ? '4K DCI'
                : p.width >= 3840
                  ? '4K Ultra HD'
                  : p.width >= 2560
                    ? '2K QHD'
                    : p.width >= 1920
                      ? '1080p Full HD'
                      : p.width >= 1280
                        ? '720p HD'
                        : `${p.height}p`;
    const maxFps = p.fpsList.length ? Math.max(...p.fpsList) : 30;
    return `${tag} (${p.width}×${p.height} · max ${maxFps}fps)`;
  };

  const handleCameraSwitch = (cameraId: string) => {
    const cam = capabilities.cameras.find((c) => c.id === cameraId);
    if (!cam) return;
    const matchedProfile =
      cam.videoProfiles.find((p) => p.width === settings.width && p.height === settings.height) ||
      cam.videoProfiles.find((p) => p.width === 1920 && p.height === 1080) ||
      cam.videoProfiles[0];
    const fpsPool = matchedProfile?.fpsList?.length ? matchedProfile.fpsList : [30];
    const nextFps = fpsPool.includes(settings.fps)
      ? settings.fps
      : fpsPool.includes(30)
        ? 30
        : fpsPool[fpsPool.length - 1] || 30;
    const nextCodec = pickBestCodecForFps(matchedProfile, nextFps, settings.codec);
    const nextW = matchedProfile?.width || settings.width;
    const nextWbModes = cam.whiteBalance.modes.filter((m) => ALLOWED_WB_MODES.has(m));
    const camSupportsStab = cam.stabilization.oisSupported || cam.stabilization.eisSupported;

    onUpdateParams({
      cameraId: cam.id,
      width: nextW,
      height: matchedProfile?.height || settings.height,
      fps: nextFps,
      codec: nextCodec,
      bitrateMbps: computeRecommendedBitrate(nextW, nextFps),
      zoom: Math.max(cam.zoom.min, Math.min(cam.zoom.max, 1.0)),
      aperture: cam.apertures && cam.apertures.length > 0 ? cam.apertures[0] : 0,
      focusMode: settings.focusMode === 'manual' && cam.focus.manualSupported ? 'manual' : 'auto',
      afLock: cam.focus.autoSupported ? settings.afLock : false,
      exposureMode: settings.exposureMode === 'manual' && cam.exposure.manualSupported ? 'manual' : 'auto',
      evCompensation: cam.exposure.compensationSupported
        ? Math.max(cam.exposure.evMin, Math.min(cam.exposure.evMax, settings.evCompensation))
        : 0,
      aeLock: cam.exposure.aeLockSupported ? settings.aeLock : false,
      awbMode: nextWbModes.includes(settings.awbMode) ? settings.awbMode : nextWbModes[0] || 'auto',
      awbLock: cam.whiteBalance.awbLockSupported ? Boolean(settings.awbLock) : false,
      torchEnabled: false,
      torchStrength: cam.flash.defaultStrength || 1,
      stabilizationEnabled: camSupportsStab ? Boolean(settings.stabilizationEnabled) : false,
    });
  };

  const handleResolutionChange = (val: string) => {
    const [w, h] = val.split('x').map(Number);
    const prof = activeCamera.videoProfiles.find((p) => p.width === w && p.height === h);
    if (!prof) return;
    const fpsPool = prof.fpsList.length ? prof.fpsList : [30];
    const nextFps = fpsPool.includes(settings.fps)
      ? settings.fps
      : fpsPool.includes(30)
        ? 30
        : fpsPool[fpsPool.length - 1] || 30;
    const nextCodec = pickBestCodecForFps(prof, nextFps, settings.codec);
    onUpdateParams({
      width: w,
      height: h,
      fps: nextFps,
      codec: nextCodec,
      bitrateMbps: computeRecommendedBitrate(w, nextFps),
    });
  };

  const handleFpsChange = (fps: number) => {
    const nextCodec = pickBestCodecForFps(currentProfile, fps, settings.codec);
    onUpdateParams({
      fps,
      codec: nextCodec,
      bitrateMbps: computeRecommendedBitrate(settings.width, fps),
    });
  };

  const handleCodecChange = (codec: string) => {
    if (!currentProfile) {
      onUpdateParams({ codec });
      return;
    }
    const codecFps = currentProfile.fpsByCodec?.[codec] || currentProfile.fpsList;
    const nextFps = codecFps.includes(settings.fps)
      ? settings.fps
      : codecFps[codecFps.length - 1] || settings.fps;
    onUpdateParams({ codec, fps: nextFps });
  };

  const formatWbLabel = (mode: string): string => {
    switch (mode) {
      case 'auto': return t.wbAuto;
      case 'daylight': return t.wbDaylight;
      case 'cloudy': return t.wbCloudy;
      case 'incandescent': return t.wbIncandescent;
      case 'fluorescent': return t.wbFluorescent;
      case 'manual': return t.wbManual;
      default: return mode;
    }
  };

  const formatAudioSourceLabel = (src: string): string => {
    switch (src) {
      case 'camcorder': return t.srcCamcorder;
      case 'mic': return t.srcMic;
      case 'voice_communication': return t.srcVoice;
      case 'unprocessed': return t.srcUnprocessed;
      default: return src;
    }
  };

  const coreWbModes = activeCamera.whiteBalance.modes.filter((m) => ALLOWED_WB_MODES.has(m));
  const validShutters = SHUTTER_PRESETS_NS.filter(
    (s) => s.ns >= activeCamera.exposure.exposureTimeNsMin && s.ns <= activeCamera.exposure.exposureTimeNsMax
  );

  const focusPercent = activeCamera.focus.minFocusDistance > 0
    ? Math.round((settings.manualFocusDistance / activeCamera.focus.minFocusDistance) * 100)
    : 0;

  const torchPercent = activeCamera.flash.maxStrength > 1
    ? Math.round((settings.torchStrength / activeCamera.flash.maxStrength) * 100)
    : 100;

  const stabSupported = activeCamera.stabilization.oisSupported || activeCamera.stabilization.eisSupported;
  const stabBadge =
    activeCamera.stabilization.oisSupported && activeCamera.stabilization.eisSupported
      ? 'OIS + EIS'
      : activeCamera.stabilization.oisSupported
        ? 'OIS'
        : 'EIS';

  return (
    <aside className="w-[356px] shrink-0 bg-[#111827] border-l border-[#243047] flex flex-col h-full">
      {/* Tab Navigation */}
      <div className="grid grid-cols-4 border-b border-[#243047] bg-[#0D1321] p-1 gap-1">
        {(
          [
            { key: 'video', label: t.tabVideo, icon: Video },
            { key: 'image', label: t.tabImage, icon: Sliders },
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
        {/* ==================== TAB 1: CAMERA ==================== */}
        {tab === 'video' && (
          <>
            {/* Camera & Physical Lens Selector + Hardware Specs */}
            <Section title={t.lens} badge={`HAL: ${activeCamera.hardwareLevel}`}>
              <div className="grid grid-cols-1 gap-1.5">
                {capabilities.cameras.map((cam, idx) => {
                  const frontRank =
                    cam.facing === 'front'
                      ? capabilities.cameras.slice(0, idx).filter((c) => c.facing === 'front').length
                      : 0;
                  const allFps = cam.videoProfiles.flatMap((p) => p.fpsList);
                  const maxFps = allFps.length ? Math.max(...allFps) : 30;
                  return (
                    <button
                      key={cam.id}
                      onClick={() => handleCameraSwitch(cam.id)}
                      className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-between border transition ${
                        cam.id === activeCamera.id
                          ? 'bg-sky-500/15 border-sky-400/50 text-sky-200'
                          : 'bg-[#182133] border-[#243047] text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      <span className="truncate">{formatCameraFriendlyName(cam, idx, frontRank)}</span>
                      <span className="text-[11px] font-mono text-slate-400 ml-2 shrink-0">
                        {formatMaxResShort(cam.videoProfiles[0])} · {maxFps}fps
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Active Sensor Technical Summary */}
              <div className="mt-2 px-2.5 py-2 rounded-lg bg-[#0B101B] border border-[#1F2A3E] flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono text-slate-400">
                <Cpu className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>ID:{activeCamera.id}</span>
                {activeCamera.focalLengths.length > 0 && (
                  <span>
                    · {activeCamera.focalLengths[0].toFixed(2)}mm
                    {activeCamera.equivFocalMm ? ` (${activeCamera.equivFocalMm}mm)` : ''}
                  </span>
                )}
                {activeCamera.apertures && activeCamera.apertures.length > 0 && (
                  <span>· f/{activeCamera.apertures[0].toFixed(1)}</span>
                )}
                {activeCamera.sensorMp && <span>· {activeCamera.sensorMp}MP</span>}
                <span>· {activeCamera.sensorOrientation}°</span>
              </div>
            </Section>

            {/* Resolution + Full FPS List */}
            <Section title={t.resolution}>
              <select
                value={currentProfile ? `${currentProfile.width}x${currentProfile.height}` : `${settings.width}x${settings.height}`}
                onChange={(e) => handleResolutionChange(e.target.value)}
                className="w-full h-9 px-3 rounded-lg bg-[#182133] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
              >
                {activeCamera.videoProfiles.map((p) => (
                  <option key={`${p.width}x${p.height}`} value={`${p.width}x${p.height}`}>
                    {formatResolutionLabel(p)}
                  </option>
                ))}
              </select>

              <div className="mt-3">
                <label className="text-[11px] text-slate-400 block mb-1.5">{t.fps}</label>
                <div className="flex flex-wrap gap-1.5">
                  {availableFpsList.map((fps) => (
                    <button
                      key={fps}
                      onClick={() => handleFpsChange(fps)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold border transition ${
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
            </Section>

            {/* Codec & Bitrate Slider (2-160 Mbps) */}
            <Section title={t.encodingSection} badge={`${Math.round(settings.bitrateMbps)} Mbps`}>
              <div className="grid grid-cols-2 gap-1.5">
                {(['h264', 'hevc'] as const).map((c) => {
                  const supported = availableCodecs.includes(c);
                  return (
                    <button
                      key={c}
                      disabled={!supported}
                      onClick={() => handleCodecChange(c)}
                      className={`py-1.5 rounded-lg text-xs font-mono font-semibold border transition disabled:opacity-35 ${
                        settings.codec === c
                          ? 'bg-sky-500 text-slate-950 border-sky-400'
                          : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                      }`}
                    >
                      {c === 'hevc' ? 'H.265 / HEVC' : 'H.264 / AVC'}
                    </button>
                  );
                })}
              </div>

              <div className="mt-2.5">
                <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                  <span>{t.bitrate}</span>
                  <span className="text-sky-300 font-mono font-semibold">{Math.round(settings.bitrateMbps)} Mbps</span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={160}
                  step={1}
                  value={Math.round(settings.bitrateMbps)}
                  onChange={(e) => onUpdateParams({ bitrateMbps: parseInt(e.target.value, 10) })}
                  className="w-full"
                />
              </div>
            </Section>

            {/* Zoom */}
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
                      className={`px-2.5 py-1 rounded-md text-xs font-mono border transition ${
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

            {/* Flashlight + Smooth Range Slider Control */}
            {activeCamera.flash.supported && (
              <Section
                title={t.torch}
                badge={
                  activeCamera.flash.strengthControlSupported && settings.torchEnabled
                    ? `${settings.torchStrength} / ${activeCamera.flash.maxStrength}`
                    : undefined
                }
              >
                <button
                  onClick={() => onUpdateParams({ torchEnabled: !settings.torchEnabled })}
                  className={`w-full h-9 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 border transition ${
                    settings.torchEnabled
                      ? 'bg-amber-400 text-slate-950 border-amber-300'
                      : 'bg-[#182133] text-slate-300 border-[#243047] hover:border-slate-500'
                  }`}
                >
                  <Flashlight className="w-4 h-4" />
                  <span>{settings.torchEnabled ? t.torchOn : t.torchOff}</span>
                </button>

                {activeCamera.flash.strengthControlSupported && activeCamera.flash.maxStrength > 1 && (
                  <div className="mt-2.5 space-y-1.5">
                    <div className="flex justify-between text-[11px] text-slate-400">
                      <span>{t.torchStrength}</span>
                      <span className="text-amber-300 font-mono font-semibold">
                        {settings.torchStrength} / {activeCamera.flash.maxStrength} ({formatPct(torchPercent)})
                      </span>
                    </div>

                    <input
                      type="range"
                      min={1}
                      max={activeCamera.flash.maxStrength}
                      step={1}
                      value={settings.torchStrength}
                      onChange={(e) => {
                        const nextLvl = parseInt(e.target.value, 10);
                        if (!settings.torchEnabled) {
                          onUpdateParams({ torchEnabled: true, torchStrength: nextLvl });
                        } else {
                          onUpdateParams({ torchStrength: nextLvl });
                        }
                      }}
                      className="w-full"
                    />

                    {activeCamera.flash.inSessionStrengthSupported === false && settings.videoEnabled && (
                      <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200/90 leading-relaxed flex items-start gap-1.5">
                        <Info className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        <span>{t.torchHalNote}</span>
                      </div>
                    )}
                  </div>
                )}
              </Section>
            )}

            {/* Rotate & Horizontal Mirror */}
            <Section title={t.transform}>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => onUpdateParams({ rotation: (settings.rotation + 90) % 360 })}
                  className="h-9 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-xs font-mono text-slate-200 flex items-center justify-center gap-1.5"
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
                  <span>{t.mirrorH}</span>
                </button>
              </div>
            </Section>
          </>
        )}

        {/* ==================== TAB 2: IMAGE ==================== */}
        {tab === 'image' && (
          <>
            {/* Focus Controls */}
            {(activeCamera.focus.autoSupported || activeCamera.focus.manualSupported) && (
              <Section
                title={t.focus}
                badge={
                  settings.focusMode === 'manual'
                    ? `${settings.manualFocusDistance.toFixed(2)} D`
                    : undefined
                }
              >
                {activeCamera.focus.autoSupported && activeCamera.focus.manualSupported && (
                  <div className="flex gap-1.5 mb-2.5">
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
                  </div>
                )}

                {settings.focusMode === 'auto' && activeCamera.focus.autoSupported && (
                  <div className="space-y-2">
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
                      <div className="text-[11px] text-slate-400">{t.tapFocusHint}</div>
                    )}
                  </div>
                )}

                {settings.focusMode === 'manual' && activeCamera.focus.manualSupported && (
                  <div>
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>{t.manualFocus}</span>
                      <span className="text-sky-300 font-mono font-semibold">
                        {settings.manualFocusDistance.toFixed(2)} D ({formatPct(focusPercent)})
                      </span>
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
                    <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                      <span>{t.focusFar}</span>
                      <span>
                        {t.focusNear} ({activeCamera.focus.minFocusDistance.toFixed(1)} D)
                      </span>
                    </div>
                  </div>
                )}
              </Section>
            )}

            {/* Physical Variable Aperture (when device exposes multiple f-stops) */}
            {activeCamera.apertures && activeCamera.apertures.length > 1 && (
              <Section title={t.aperture}>
                <div className="flex flex-wrap gap-1.5">
                  {activeCamera.apertures.map((ap) => (
                    <button
                      key={ap}
                      onClick={() => onUpdateParams({ aperture: ap })}
                      className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold border ${
                        Math.abs((settings.aperture || activeCamera.apertures![0]) - ap) < 0.05
                          ? 'bg-sky-500 text-slate-950 border-sky-400'
                          : 'bg-[#182133] text-slate-300 border-[#243047]'
                      }`}
                    >
                      f/{ap.toFixed(1)}
                    </button>
                  ))}
                </div>
              </Section>
            )}

            {/* Exposure (Auto EV / Manual ISO + Shutter) */}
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
                    {t.manual}
                  </button>
                </div>
              )}

              {settings.exposureMode === 'auto' ? (
                <div className="space-y-2.5">
                  {activeCamera.exposure.compensationSupported && (
                    <div>
                      <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                        <span>{t.evComp}</span>
                        <span className="text-sky-300 font-mono font-semibold">
                          {settings.evCompensation > 0 ? '+' : ''}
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
                      <span className="text-sky-300 font-mono font-semibold">ISO {settings.iso}</span>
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
                    <div className="flex justify-between text-[10px] font-mono text-slate-500 mt-0.5">
                      <span>{activeCamera.exposure.isoMin}</span>
                      <span>{activeCamera.exposure.isoMax}</span>
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400 block mb-1.5">{t.shutter}</label>
                    <div className="flex flex-wrap gap-1">
                      {validShutters.map((sh) => (
                        <button
                          key={sh.label}
                          onClick={() => onUpdateParams({ exposureTimeNs: sh.ns })}
                          className={`px-2 py-1 rounded-md text-[11px] font-mono border ${
                            Math.abs(settings.exposureTimeNs - sh.ns) < sh.ns * 0.14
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

            {/* Core White Balance + AWB Lock + Manual Kelvin */}
            <Section title={t.whiteBalance}>
              <div className="flex flex-wrap gap-1.5">
                {coreWbModes.map((mode) => (
                  <button
                    key={mode}
                    onClick={() => onUpdateParams({ awbMode: mode })}
                    className={`px-2.5 py-1 rounded-md text-xs border ${
                      settings.awbMode === mode
                        ? 'bg-sky-500 text-slate-950 border-sky-400 font-semibold'
                        : 'bg-[#182133] text-slate-300 border-[#243047]'
                    }`}
                  >
                    {formatWbLabel(mode)}
                  </button>
                ))}
              </div>

              {settings.awbMode !== 'manual' && activeCamera.whiteBalance.awbLockSupported && (
                <button
                  onClick={() => onUpdateParams({ awbLock: !settings.awbLock })}
                  className={`mt-2 w-full h-8 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border ${
                    settings.awbLock
                      ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                      : 'bg-[#182133] border-[#243047] text-slate-300'
                  }`}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>{t.awbLock}</span>
                </button>
              )}

              {settings.awbMode === 'manual' && activeCamera.whiteBalance.manualKelvinSupported && (
                <div className="mt-2.5">
                  <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                    <span>{t.kelvin}</span>
                    <span className="text-amber-300 font-mono font-semibold">{settings.kelvin} K</span>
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
                  <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                    <span>{t.cool}</span>
                    <span>{t.warm}</span>
                  </div>
                </div>
              )}
            </Section>

            {/* Unified Stabilization (OIS / EIS combined into one switch) */}
            {stabSupported && (
              <Section title={t.stabilizationSection} badge={stabBadge}>
                <ToggleRow
                  label={t.stabilizationToggle}
                  checked={Boolean(settings.stabilizationEnabled)}
                  onChange={(v) => onUpdateParams({ stabilizationEnabled: v })}
                  icon={<ShieldCheck className="w-4 h-4 text-sky-400" />}
                />
              </Section>
            )}
          </>
        )}

        {/* ==================== TAB 3: AUDIO & DRIVER ==================== */}
        {tab === 'audio' && (
          <>
            {/* Built-in PhoneCam Windows 11 MF + DirectShow 32/64-bit Camera Driver */}
            <Section title={t.driverCardTitle}>
              <div className="p-3 rounded-xl bg-[#182133] border border-[#243047] space-y-2.5">
                <div className="flex items-start gap-2 text-xs">
                  <CheckCircle2
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      vcamStatus.driverInstalled && !vcamStatus.driverNeedsUpdate
                        ? 'text-emerald-400'
                        : 'text-amber-400'
                    }`}
                  />
                  <span className="text-slate-200 leading-relaxed">
                    {vcamStatus.driverNeedsUpdate
                      ? t.driverNeedsUpdateMsg
                      : vcamStatus.driverInstalled
                        ? t.driverInstalled
                        : t.driverNotInstalled}
                  </span>
                </div>

                {vcamStatus.driverInstalled && (
                  <div className="flex flex-wrap gap-1 text-[10px] font-mono">
                    <span
                      className={`px-2 py-0.5 rounded border ${
                        vcamStatus.mfCameraInstalled
                          ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                          : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                      }`}
                    >
                      Win11 FrameServer (WhatsApp): {vcamStatus.mfCameraInstalled ? 'OK' : t.updateShort}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded border ${
                        vcamStatus.driver32Installed
                          ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                          : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                      }`}
                    >
                      DShow 64/32-bit: {vcamStatus.driver32Installed ? 'OK' : '64-bit'}
                    </span>
                  </div>
                )}

                <div className="flex gap-2">
                  {!vcamStatus.driverInstalled || vcamStatus.driverNeedsUpdate ? (
                    <button
                      disabled={installingDriver}
                      onClick={onInstallDriver}
                      className={`flex-1 h-8 rounded-lg disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5 ${
                        vcamStatus.driverNeedsUpdate
                          ? 'bg-amber-400 hover:bg-amber-300'
                          : 'bg-sky-500 hover:bg-sky-400'
                      }`}
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>
                        {installingDriver
                          ? t.installingDriver
                          : vcamStatus.driverNeedsUpdate
                            ? t.updateDriver
                            : t.installDriver}
                      </span>
                    </button>
                  ) : null}

                  {vcamStatus.driverInstalled && (
                    <button
                      disabled={installingDriver}
                      onClick={onUninstallDriver}
                      className="px-3 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-semibold"
                    >
                      {t.uninstallDriver}
                    </button>
                  )}
                </div>
              </div>
            </Section>

            {/* Virtual Camera (PhoneCam Camera Driver) */}
            <Section
              title={t.vcamSection}
              badge={
                vcamStatus.active
                  ? `${vcamStatus.width}×${vcamStatus.height}@${vcamStatus.fps} · ${
                      vcamStatus.hwAccelActive ? t.vcamHwAccelBadgeGpu : t.vcamHwAccelBadgeCpu
                    }`
                  : undefined
              }
            >
              <div className="space-y-2.5">
                <div>
                  <label className="text-[11px] text-slate-400 block mb-1">{t.vcamResolution}</label>
                  <select
                    value={vcamPreset}
                    onChange={(e) => onChangeVcamPreset(e.target.value as VcamResolutionPreset)}
                    className="w-full h-8 px-2.5 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white"
                  >
                    <option value="auto">{t.vcamMatchSource}</option>
                    <option value="3840x2160">4K Ultra HD (3840×2160)</option>
                    <option value="1920x1080">1080p Full HD (1920×1080)</option>
                    <option value="1280x720">720p HD (1280×720)</option>
                  </select>
                </div>

                {appSettings && (
                  <ToggleRow
                    label={t.vcamHwAccelToggle}
                    checked={appSettings.vcamHardwareDecode}
                    onChange={(v) => onUpdateAppSettings({ vcamHardwareDecode: v })}
                    icon={<Cpu className="w-3.5 h-3.5 text-sky-400" />}
                  />
                )}

                <button
                  onClick={onToggleVcam}
                  disabled={!vcamStatus.driverInstalled && !vcamStatus.active}
                  className={`w-full h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition disabled:opacity-40 ${
                    vcamStatus.active
                      ? 'bg-sky-500 text-slate-950'
                      : 'bg-[#182133] hover:bg-[#22304a] text-white border border-sky-500/40'
                  }`}
                >
                  <MonitorPlay className="w-4 h-4" />
                  <span>{vcamStatus.active ? t.stopVirtualCam : t.startVirtualCam}</span>
                </button>

                {(vcamStatus.errorCode || vcamStatus.error) && (
                  <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg p-2">
                    {translateError(lang, vcamStatus.errorCode, vcamStatus.error)}
                  </div>
                )}

                <div className="text-[11px] text-slate-400 leading-relaxed">
                  {vcamStatus.driverInstalled ? t.vcamReadyHint : t.vcamNeedDriver}
                </div>
              </div>
            </Section>

            {/* Phone Microphone & PC Audio Output Routing (Item 7) */}
            <Section
              title={t.audioStream}
              badge={
                settings.audioEnabled
                  ? `48 kHz ${settings.audioChannels === 2 ? 'Stereo' : 'Mono'}`
                  : undefined
              }
            >
              {!settings.audioEnabled ? (
                <div className="p-3 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <MicOff className="w-4 h-4 text-slate-500 shrink-0" />
                    <span>{t.micMutedHint}</span>
                  </div>
                  <button
                    onClick={() => onUpdateParams({ audioEnabled: true })}
                    className="h-7 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold flex items-center gap-1 shrink-0"
                  >
                    <Mic className="w-3.5 h-3.5" />
                    <span>{t.enableMic}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Live VU Meter */}
                  <div className="h-2.5 rounded-full bg-[#090D16] overflow-hidden border border-[#243047]">
                    <div
                      className="h-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500 transition-all duration-75"
                      style={{ width: `${audioVuLevel}%` }}
                    />
                  </div>

                  {/* Audio Gain */}
                  <div>
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>{t.micVolume}</span>
                      <span className="text-sky-300 font-mono font-semibold">{formatPct(Math.round(audioGain * 100))}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={2.5}
                      step={0.05}
                      value={audioGain}
                      onChange={(e) => onUpdateAudioGain(parseFloat(e.target.value))}
                      className="w-full"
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
                          <option key={s} value={s}>{formatAudioSourceLabel(s)}</option>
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

                  {/* PC Audio Output Routing (Speakers / Line Out via setSinkId — Item 7) */}
                  <div className="pt-2 border-t border-[#243047] space-y-2">
                    {appSettings && (
                      <ToggleRow
                        label={t.recordAudioToggle}
                        checked={appSettings.recordAudio}
                        onChange={(v) => onUpdateAppSettings({ recordAudio: v })}
                      />
                    )}
                    <ToggleRow
                      label={t.speakerTest}
                      checked={audioMonitorEnabled}
                      onChange={onToggleAudioMonitor}
                    />
                    {audioOutputDevices.length > 0 && (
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
                    )}
                  </div>
                </div>
              )}
            </Section>

            {/* App Preferences: Tray, Startup, Auto-Reconnect, Global Hotkeys */}
            {appSettings && (
              <Section title={t.appPrefsSection}>
                <div className="space-y-1.5">
                  <ToggleRow
                    label={t.prefAutoReconnect}
                    checked={appSettings.autoReconnect}
                    onChange={(v) => onUpdateAppSettings({ autoReconnect: v })}
                  />
                  <ToggleRow
                    label={t.prefMinimizeToTray}
                    checked={appSettings.minimizeToTray}
                    onChange={(v) => onUpdateAppSettings({ minimizeToTray: v })}
                  />
                  <ToggleRow
                    label={t.prefStartWithWindows}
                    checked={appSettings.startWithWindows}
                    onChange={(v) => onUpdateAppSettings({ startWithWindows: v })}
                  />
                  <ToggleRow
                    label={t.prefHotkeys}
                    checked={appSettings.hotkeysEnabled}
                    onChange={(v) => onUpdateAppSettings({ hotkeysEnabled: v })}
                  />
                  {appSettings.hotkeysEnabled && (
                    <div className="px-2.5 py-1.5 rounded-lg bg-[#0B101B] border border-[#1F2A3E] text-[10px] font-mono text-slate-400">
                      {t.hotkeysSummary}
                    </div>
                  )}
                </div>
              </Section>
            )}

            {/* Open Media Folder (Item 8) */}
            <button
              onClick={onOpenMediaFolder}
              className="w-full h-9 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-xs font-medium text-slate-200 flex items-center justify-center gap-2"
            >
              <FolderOpen className="w-4 h-4 text-sky-400" />
              <span>{t.recordingFolder}</span>
            </button>
          </>
        )}

        {/* ==================== TAB 4: SAVED PRESETS ==================== */}
        {tab === 'presets' && (
          <>
            <Section title={t.savePreset}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!presetName.trim()) return;
                  onSavePreset(presetName.trim());
                  setPresetName('');
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder={t.presetNamePlaceholder}
                  className="flex-1 h-9 px-3 rounded-lg bg-[#182133] border border-[#243047] text-xs text-white focus:outline-none focus:border-sky-400"
                />
                <button
                  type="submit"
                  className="h-9 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold flex items-center gap-1"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{t.save}</span>
                </button>
              </form>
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
                    {p.settings.width && p.settings.height && (
                      <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                        {formatMaxResShort({ width: p.settings.width, height: p.settings.height })} ({p.settings.width}×{p.settings.height})
                        {p.settings.fps ? ` · ${p.settings.fps}fps` : ''}
                        {p.settings.codec ? ` · ${p.settings.codec.toUpperCase()}` : ''}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => onApplyPreset(p)}
                      className="h-7 px-3 rounded-md bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 text-xs font-semibold"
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
        <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-sky-500/15 text-sky-300">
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
    className="w-full px-3 py-2 rounded-lg bg-[#182133] border border-[#243047] flex items-center justify-between text-xs text-slate-200 hover:border-slate-500 transition text-left"
  >
    <span className="flex items-center gap-2 pr-2">
      {icon}
      <span>{label}</span>
    </span>
    <span
      className={`w-9 h-5 shrink-0 rounded-full p-0.5 transition flex items-center ${
        checked ? 'bg-sky-500 justify-end' : 'bg-slate-700 justify-start'
      }`}
    >
      <span className="w-4 h-4 rounded-full bg-white shadow" />
    </span>
  </button>
);
