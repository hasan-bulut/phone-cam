import React from 'react';
import {
  Activity,
  BatteryCharging,
  BatteryMedium,
  Camera,
  CircleDot,
  Eye,
  EyeOff,
  Gauge,
  Globe,
  Mic,
  MicOff,
  MonitorPlay,
  Moon,
  Power,
  ShieldCheck,
  Thermometer,
  Usb,
  Video,
  VideoOff,
  Wifi,
  Wrench,
} from 'lucide-react';
import {
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  RecordingStatus,
  TelemetryData,
  ToolsStatus,
  VirtualCamStatus,
} from '../types';
import { Lang, translations } from '../i18n';

interface TopBarProps {
  lang: Lang;
  onToggleLang: () => void;
  connection: ConnectionStatus;
  capabilities: DeviceCapabilities | null;
  settings: CameraSettings | null;
  telemetry: TelemetryData | null;
  vcamStatus: VirtualCamStatus;
  recordingStatus: RecordingStatus;
  toolsStatus: ToolsStatus | null;
  previewEnabled: boolean;
  onOpenDiagnostics: () => void;
  onToggleCamera: () => void;
  onToggleMic: () => void;
  onTogglePreview: () => void;
  onToggleVcam: () => void;
  onToggleRecord: () => void;
  onSnapshot: () => void;
  onToggleScreenDim: () => void;
  onDisconnect: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  lang,
  onToggleLang,
  connection,
  capabilities,
  settings,
  telemetry,
  vcamStatus,
  recordingStatus,
  toolsStatus,
  previewEnabled,
  onOpenDiagnostics,
  onToggleCamera,
  onToggleMic,
  onTogglePreview,
  onToggleVcam,
  onToggleRecord,
  onSnapshot,
  onToggleScreenDim,
  onDisconnect,
}) => {
  const t = translations[lang];
  const isConnected = connection.state === 'connected' || connection.state === 'streaming';

  const formatDuration = (sec: number) => {
    const m = Math.floor(sec / 60).toString().padStart(2, '0');
    const s = (sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  const formatSizeMb = (bytes: number) => {
    if (bytes <= 0) return '';
    const mb = bytes / (1024 * 1024);
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  };

  const tempColor =
    telemetry && telemetry.batteryTempC >= 44
      ? 'text-rose-400'
      : telemetry && telemetry.batteryTempC >= 40
        ? 'text-amber-300'
        : 'text-slate-300';

  return (
    <header className="h-14 shrink-0 bg-[#111827] border-b border-[#243047] px-4 flex items-center justify-between gap-2 overflow-x-auto">
      {/* Left: Brand + Device + Live Technical Telemetry Pills */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
          <Video className="w-4 h-4 text-sky-400" />
        </div>
        <div className="flex flex-col leading-tight min-w-0 mr-1">
          <span className="font-bold text-sm tracking-tight text-white">{t.appTitle}</span>
          <span className="text-[11px] text-slate-400 truncate max-w-[190px]">
            {capabilities
              ? `${capabilities.device.displayName} · Android ${capabilities.device.androidVersion}`
              : connection.targetLabel || t.disconnected}
          </span>
        </div>

        {isConnected && (
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold font-mono shrink-0">
            {connection.transport === 'usb' ? <Usb className="w-3.5 h-3.5" /> : <Wifi className="w-3.5 h-3.5" />}
            <span>{connection.transport === 'usb' ? 'USB' : 'Wi-Fi'}</span>
            {connection.encrypted && (
              <span
                className="inline-flex items-center gap-0.5 text-emerald-200"
                title={
                  connection.tlsFingerprint
                    ? `${t.tlsEncrypted} (${connection.tlsFingerprint.slice(0, 16)})`
                    : t.tlsEncrypted
                }
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              </span>
            )}
            {typeof telemetry?.latencyMs === 'number' && (
              <span className="text-emerald-200/90">· {Math.round(telemetry.latencyMs)} ms</span>
            )}
          </div>
        )}

        {isConnected && settings && (
          <div className="hidden lg:flex items-center gap-1.5">
            {/* Resolution & Codec Pill */}
            <div className="px-2.5 py-1 rounded-full bg-[#182133] border border-[#243047] text-[11px] font-mono text-sky-300 font-semibold shrink-0">
              {settings.videoEnabled
                ? `${settings.width}×${settings.height} · ${settings.codec.toUpperCase()}`
                : settings.audioEnabled
                  ? '48 kHz PCM'
                  : t.cameraOff}
            </div>

            {/* Live / Target FPS Pill */}
            {settings.videoEnabled && (
              <div className="px-2.5 py-1 rounded-full bg-[#182133] border border-[#243047] text-[11px] font-mono text-slate-200 flex items-center gap-1 shrink-0">
                <Activity className="w-3 h-3 text-emerald-400" />
                <span>
                  {telemetry ? telemetry.actualFps.toFixed(1) : settings.fps} / {settings.fps} FPS
                </span>
              </div>
            )}

            {/* Live Bitrate Pill */}
            {settings.videoEnabled && (
              <div className="px-2.5 py-1 rounded-full bg-[#182133] border border-[#243047] text-[11px] font-mono text-slate-200 flex items-center gap-1 shrink-0">
                <Gauge className="w-3 h-3 text-sky-400" />
                <span>
                  {telemetry && telemetry.bitrateMbps > 0
                    ? `${telemetry.bitrateMbps.toFixed(1)} Mbps`
                    : `${settings.bitrateMbps} Mbps`}
                </span>
              </div>
            )}
          </div>
        )}

        {isConnected && telemetry && (
          <div className="hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#182133] border border-[#243047] text-[11px] font-mono text-slate-300 shrink-0">
            {telemetry.batteryCharging ? (
              <BatteryCharging className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <BatteryMedium className="w-3.5 h-3.5 text-amber-300" />
            )}
            <span>{lang === 'tr' ? `%${telemetry.batteryPercent}` : `${telemetry.batteryPercent}%`}</span>
            {telemetry.batteryTempC > 0 && (
              <>
                <span className="text-slate-600">·</span>
                <Thermometer className={`w-3 h-3 ${tempColor}`} />
                <span className={tempColor}>{telemetry.batteryTempC.toFixed(1)}°C</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Right: Studio Quick Actions */}
      <div className="flex items-center gap-1.5 shrink-0">
        {isConnected && settings && (
          <>
            <button
              onClick={onToggleCamera}
              title={settings.videoEnabled ? t.cameraOn : t.cameraOff}
              className={`h-8 px-2.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition ${
                settings.videoEnabled
                  ? 'bg-[#182133] hover:bg-[#22304a] text-emerald-300 border-emerald-500/35'
                  : 'bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border-rose-500/40'
              }`}
            >
              {settings.videoEnabled ? <Video className="w-3.5 h-3.5" /> : <VideoOff className="w-3.5 h-3.5" />}
            </button>

            <button
              onClick={onToggleMic}
              title={settings.audioEnabled ? t.micActive : t.micOff}
              className={`h-8 px-2.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition ${
                settings.audioEnabled
                  ? 'bg-[#182133] hover:bg-[#223047] text-emerald-300 border-emerald-500/35'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-400 border-[#243047]'
              }`}
            >
              {settings.audioEnabled ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
            </button>

            <button
              onClick={onTogglePreview}
              title={previewEnabled ? t.previewOn : t.previewOff}
              className={`h-8 px-2.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition ${
                previewEnabled
                  ? 'bg-[#182133] hover:bg-[#22304a] text-slate-200 border-[#243047]'
                  : 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border-amber-500/40'
              }`}
            >
              {previewEnabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            </button>

            <div className="w-px h-5 bg-[#243047] mx-0.5" />

            <button
              onClick={onToggleVcam}
              disabled={!vcamStatus.driverInstalled && !vcamStatus.active}
              title={
                !vcamStatus.driverInstalled && !vcamStatus.active
                  ? t.vcamNeedDriver
                  : vcamStatus.active
                    ? `${t.stopVirtualCam} (${vcamStatus.width}×${vcamStatus.height}@${vcamStatus.fps})`
                    : t.startVirtualCam
              }
              className={`h-8 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition whitespace-nowrap shrink-0 disabled:opacity-40 ${
                vcamStatus.active
                  ? 'bg-sky-500 hover:bg-sky-400 text-slate-950 border-sky-400 shadow-sm shadow-sky-500/30'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-200 border-[#243047]'
              }`}
            >
              <MonitorPlay className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden lg:inline">
                {vcamStatus.active ? t.virtualCamOn : t.virtualCam}
              </span>
            </button>

            <button
              onClick={onToggleRecord}
              disabled={!settings.videoEnabled && !recordingStatus.recording}
              title={recordingStatus.recording ? t.stopRecord : t.record}
              className={`h-8 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition disabled:opacity-40 ${
                recordingStatus.recording
                  ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse font-mono'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-200 border border-[#243047]'
              }`}
            >
              <CircleDot className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">
                {recordingStatus.recording
                  ? `${formatDuration(recordingStatus.durationSec)}${
                      recordingStatus.sizeBytes > 0 ? ` · ${formatSizeMb(recordingStatus.sizeBytes)}` : ''
                    }`
                  : t.record}
              </span>
            </button>

            <button
              onClick={onSnapshot}
              disabled={!settings.videoEnabled || !previewEnabled}
              title={t.snapshot}
              className="h-8 px-2.5 rounded-lg bg-[#182133] hover:bg-[#22304a] disabled:opacity-40 text-slate-200 border border-[#243047] text-xs flex items-center gap-1.5"
            >
              <Camera className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={onToggleScreenDim}
              title={t.screenDim}
              className={`h-8 px-2.5 rounded-lg text-xs flex items-center gap-1.5 border transition ${
                settings.screenDim
                  ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-300'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-300 border-[#243047]'
              }`}
            >
              <Moon className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={onDisconnect}
              title={t.disconnect}
              className="h-8 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 text-xs flex items-center gap-1"
            >
              <Power className="w-3.5 h-3.5" />
            </button>
          </>
        )}

        <button
          onClick={onOpenDiagnostics}
          className="relative h-8 px-2.5 rounded-lg bg-[#182133] hover:bg-[#22304a] text-slate-300 border border-[#243047] text-xs font-semibold flex items-center gap-1"
          title={t.diagnosticsTitle}
        >
          <Wrench className="w-3.5 h-3.5 text-sky-400" />
          {toolsStatus && (!toolsStatus.adb.installed || !toolsStatus.ffmpeg.installed) && (
            <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-400 border-2 border-[#111827]" />
          )}
        </button>

        <button
          onClick={onToggleLang}
          className="h-8 px-2.5 rounded-lg bg-[#182133] hover:bg-[#22304a] text-slate-300 border border-[#243047] text-xs font-semibold flex items-center gap-1"
          title="Dil / Language"
        >
          <Globe className="w-3.5 h-3.5 text-sky-400" />
          <span>{lang.toUpperCase()}</span>
        </button>
      </div>
    </header>
  );
};
