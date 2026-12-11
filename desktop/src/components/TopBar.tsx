import React from 'react';
import {
  BatteryCharging,
  BatteryMedium,
  Camera,
  CircleDot,
  Globe,
  MonitorPlay,
  Moon,
  Power,
  Thermometer,
  Video,
  Wifi,
  Usb,
} from 'lucide-react';
import {
  CameraSettings,
  ConnectionStatus,
  DeviceCapabilities,
  RecordingStatus,
  TelemetryData,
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

  return (
    <header className="h-14 shrink-0 bg-[#111827] border-b border-[#243047] px-4 flex items-center justify-between gap-3">
      {/* Left: Brand & Active Device */}
      <div className="flex items-center gap-3 min-w-0">
        <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center">
          <Video className="w-4 h-4 text-sky-400" />
        </div>
        <div className="flex flex-col leading-tight">
          <span className="font-bold text-sm tracking-tight text-white">{t.appTitle}</span>
          <span className="text-[11px] text-slate-400 truncate max-w-[220px]">
            {capabilities?.device.displayName || connection.targetLabel || t.disconnected}
          </span>
        </div>

        {isConnected && (
          <div className="flex items-center gap-1.5 ml-2 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-semibold">
            {connection.transport === 'usb' ? <Usb className="w-3.5 h-3.5" /> : <Wifi className="w-3.5 h-3.5" />}
            <span>{connection.state === 'streaming' ? t.streaming : t.connected}</span>
          </div>
        )}
      </div>

      {/* Center: Live Telemetry Pills */}
      {isConnected && settings && (
        <div className="hidden xl:flex items-center gap-2 text-xs font-mono">
          <div className="px-2.5 py-1 rounded-md bg-[#182133] border border-[#243047] text-sky-300">
            {settings.width}×{settings.height}
          </div>
          <div className="px-2.5 py-1 rounded-md bg-[#182133] border border-[#243047] text-slate-200">
            {telemetry ? `${telemetry.actualFps.toFixed(0)} / ${settings.fps} FPS` : `${settings.fps} FPS`}
          </div>
          {telemetry && (
            <>
              <div className="px-2.5 py-1 rounded-md bg-[#182133] border border-[#243047] text-slate-200">
                {telemetry.bitrateMbps.toFixed(1)} Mbps
              </div>
              {telemetry.latencyMs !== undefined && (
                <div className="px-2.5 py-1 rounded-md bg-[#182133] border border-[#243047] text-emerald-300">
                  {telemetry.latencyMs} ms
                </div>
              )}
              <div className="px-2.5 py-1 rounded-md bg-[#182133] border border-[#243047] text-slate-300 flex items-center gap-1.5">
                {telemetry.batteryCharging ? (
                  <BatteryCharging className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <BatteryMedium className="w-3.5 h-3.5 text-amber-300" />
                )}
                <span>{telemetry.batteryPercent}%</span>
                <Thermometer className="w-3.5 h-3.5 text-slate-400 ml-1" />
                <span>{telemetry.batteryTempC.toFixed(0)}°C</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Right: Studio Quick Actions */}
      <div className="flex items-center gap-2">
        {isConnected && (
          <>
            <button
              onClick={onToggleVcam}
              className={`h-8 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                vcamStatus.active
                  ? 'bg-sky-500 text-slate-950 shadow-sm shadow-sky-500/30'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-200 border border-[#243047]'
              }`}
            >
              <MonitorPlay className="w-3.5 h-3.5" />
              <span>{vcamStatus.active ? t.virtualCamOn : t.virtualCam}</span>
            </button>

            <button
              onClick={onToggleRecord}
              className={`h-8 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                recordingStatus.recording
                  ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse'
                  : 'bg-[#182133] hover:bg-[#22304a] text-slate-200 border border-[#243047]'
              }`}
            >
              <CircleDot className="w-3.5 h-3.5" />
              <span>
                {recordingStatus.recording
                  ? `${t.stopRecord} (${formatDuration(recordingStatus.durationSec)})`
                  : t.record}
              </span>
            </button>

            <button
              onClick={onSnapshot}
              title={t.snapshot}
              className="h-8 px-2.5 rounded-lg bg-[#182133] hover:bg-[#22304a] text-slate-200 border border-[#243047] text-xs flex items-center gap-1.5"
            >
              <Camera className="w-3.5 h-3.5" />
              <span className="hidden md:inline">{t.snapshot}</span>
            </button>

            <button
              onClick={onToggleScreenDim}
              title={t.screenDim}
              className={`h-8 px-2.5 rounded-lg text-xs flex items-center gap-1.5 border transition ${
                settings?.screenDim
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
