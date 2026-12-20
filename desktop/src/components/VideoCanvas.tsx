import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Mic, Video, VideoOff } from 'lucide-react';
import { CameraCapability, CameraSettings, TelemetryData } from '../types';
import { Lang, translations } from '../i18n';

interface VideoCanvasProps {
  lang: Lang;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  activeCamera: CameraCapability | null;
  settings: CameraSettings;
  telemetry: TelemetryData | null;
  decodedDimensions: { width: number; height: number } | null;
  decoderError: string | null;
  hasFrames: boolean;
  previewEnabled: boolean;
  audioVuLevel: number;
  onEnableCamera: () => void;
  onTogglePreview: () => void;
  onTapFocus: (x: number, y: number) => void;
}

function formatShutterNs(ns: number): string {
  if (!ns || ns <= 0) return '-';
  const sec = ns / 1_000_000_000;
  if (sec >= 0.4) return `${sec.toFixed(1)}s`;
  const denom = Math.max(1, Math.round(1 / sec));
  return `1/${denom}s`;
}

function formatAfShort(afState: string | undefined, settings: CameraSettings): string {
  if (settings.focusMode === 'manual') {
    return `MF ${settings.manualFocusDistance.toFixed(2)}D`;
  }
  if (settings.afLock) return 'AF-L';
  switch (afState) {
    case 'FOCUSED_LOCKED':
    case 'PASSIVE_FOCUSED':
      return 'AF OK';
    case 'SCANNING':
    case 'ACTIVE_SCAN':
      return 'AF...';
    case 'NOT_FOCUSED':
      return 'AF !';
    default:
      return 'AF';
  }
}

export const VideoCanvas: React.FC<VideoCanvasProps> = ({
  lang,
  canvasRef,
  activeCamera,
  settings,
  telemetry,
  decodedDimensions,
  decoderError,
  hasFrames,
  previewEnabled,
  audioVuLevel,
  onEnableCamera,
  onTogglePreview,
  onTapFocus,
}) => {
  const t = translations[lang];
  const reticleTimerRef = useRef<number | null>(null);
  const [focusReticle, setFocusReticle] = useState<{ xPct: number; yPct: number; id: number } | null>(null);

  useEffect(() => {
    return () => {
      if (reticleTimerRef.current !== null) {
        window.clearTimeout(reticleTimerRef.current);
      }
    };
  }, []);

  const canTapFocus = Boolean(
    settings.videoEnabled &&
      previewEnabled &&
      activeCamera?.focus.tapToFocusSupported &&
      settings.focusMode === 'auto'
  );

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canTapFocus) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    setFocusReticle({ xPct: nx * 100, yPct: ny * 100, id: Date.now() });
    onTapFocus(nx, ny);
    if (reticleTimerRef.current !== null) {
      window.clearTimeout(reticleTimerRef.current);
    }
    reticleTimerRef.current = window.setTimeout(() => {
      setFocusReticle(null);
      reticleTimerRef.current = null;
    }, 1400);
  };

  const rotated90 = settings.rotation === 90 || settings.rotation === 270;
  const displayW = rotated90 ? settings.height : settings.width;
  const displayH = rotated90 ? settings.width : settings.height;

  const formatQualityShort = (w: number, h: number) => {
    const maxDim = Math.max(w, h);
    if (maxDim >= 7680) return '8K';
    if (maxDim >= 5760) return '6K';
    if (maxDim >= 5120) return '5K';
    if (maxDim === 4096) return '4K DCI';
    if (maxDim >= 3840) return '4K';
    if (maxDim >= 2560) return '2K';
    if (maxDim >= 1920) return '1080p';
    if (maxDim >= 1280) return '720p';
    return `${Math.min(w, h)}p`;
  };

  const liveIso =
    settings.exposureMode === 'manual'
      ? settings.iso
      : telemetry && telemetry.activeIso > 0
        ? telemetry.activeIso
        : 0;

  const liveExpNs =
    settings.exposureMode === 'manual'
      ? settings.exposureTimeNs
      : telemetry && telemetry.activeExposureTimeNs > 0
        ? telemetry.activeExposureTimeNs
        : 0;

  const activeAperture =
    settings.aperture && settings.aperture > 0
      ? settings.aperture
      : activeCamera?.apertures && activeCamera.apertures.length > 0
        ? activeCamera.apertures[0]
        : null;

  const actualW = decodedDimensions?.width || displayW;
  const actualH = decodedDimensions?.height || displayH;

  return (
    <div className="flex-1 relative bg-[#05070D] flex items-center justify-center overflow-hidden p-4">
      {/* Mode A: Phone Camera Off (Audio / Flashlight Only Mode) */}
      {!settings.videoEnabled ? (
        <div className="max-w-md w-full rounded-2xl bg-[#111827] border border-[#243047] p-8 flex flex-col items-center text-center gap-4 shadow-2xl">
          <div className="w-16 h-16 rounded-2xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center">
            <VideoOff className="w-8 h-8 text-rose-400" />
          </div>
          <div className="space-y-1">
            <div className="text-base font-bold text-white">{t.cameraOffTitle}</div>
            <div className="text-xs text-slate-400 leading-relaxed">{t.cameraOffSubtitle}</div>
          </div>

          {settings.audioEnabled && (
            <div className="w-full space-y-2 pt-2">
              <div className="flex items-center justify-center gap-2 text-xs text-emerald-300 font-semibold">
                <Mic className="w-4 h-4" />
                <span>{t.micActive} · 48 kHz {settings.audioChannels === 2 ? 'Stereo' : 'Mono'}</span>
              </div>
              <div className="h-2.5 rounded-full bg-[#090D16] overflow-hidden border border-[#243047]">
                <div
                  className="h-full bg-gradient-to-r from-emerald-400 via-sky-400 to-amber-400 transition-all duration-75"
                  style={{ width: `${audioVuLevel}%` }}
                />
              </div>
            </div>
          )}

          <button
            onClick={onEnableCamera}
            className="mt-2 h-9 px-5 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold flex items-center gap-2 transition"
          >
            <Video className="w-4 h-4" />
            <span>{t.enableCamera}</span>
          </button>
        </div>
      ) : !previewEnabled ? (
        /* Mode B: Desktop Preview Hidden */
        <div className="max-w-md w-full rounded-2xl bg-[#111827] border border-[#243047] p-8 flex flex-col items-center text-center gap-4 shadow-2xl">
          <div className="w-16 h-16 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center">
            <EyeOff className="w-8 h-8 text-amber-400" />
          </div>
          <div className="space-y-1">
            <div className="text-base font-bold text-white">{t.previewOffTitle}</div>
            <div className="text-xs text-slate-400 leading-relaxed">{t.previewOffSubtitle}</div>
          </div>
          <button
            onClick={onTogglePreview}
            className="mt-1 h-9 px-5 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold flex items-center gap-2 transition"
          >
            <Eye className="w-4 h-4" />
            <span>{t.enablePreview}</span>
          </button>
        </div>
      ) : (
        /* Mode C: Live Video Canvas */
        <div className="relative max-w-full max-h-full flex items-center justify-center">
          <canvas
            ref={canvasRef}
            onClick={handleCanvasClick}
            className={`max-w-full max-h-[calc(100vh-110px)] rounded-xl bg-black shadow-2xl border border-[#1E293B] block ${
              canTapFocus ? 'cursor-crosshair' : 'cursor-default'
            }`}
            style={{
              aspectRatio: `${displayW} / ${displayH}`,
              ...(hasFrames ? {} : { minWidth: rotated90 ? 220 : 420 }),
            }}
          />

          {!hasFrames && (
            <div className="absolute inset-0 rounded-xl bg-gradient-to-br from-[#0F172A] via-[#090D16] to-[#0C192C] flex flex-col items-center justify-center gap-2.5 pointer-events-none border border-[#243047]">
              <Video className="w-9 h-9 text-sky-400/70 animate-pulse" />
              <div className="text-sm font-semibold text-slate-200 font-mono">
                {formatQualityShort(settings.width, settings.height)} ({settings.width}×{settings.height}) · {settings.fps} FPS · {settings.codec.toUpperCase()}
              </div>
              {decoderError && (
                <div className="text-xs text-rose-400 bg-rose-950/60 px-3 py-1.5 rounded-lg border border-rose-500/30 max-w-md text-center">
                  {decoderError}
                </div>
              )}
            </div>
          )}

          {focusReticle && (
            <div
              key={focusReticle.id}
              style={{ left: `${focusReticle.xPct}%`, top: `${focusReticle.yPct}%` }}
              className="absolute -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-lg border-2 border-amber-400 shadow-lg shadow-amber-400/30 pointer-events-none animate-ping"
            />
          )}
        </div>
      )}

      {/* Live Technical Camera HUD */}
      {settings.videoEnabled && (
        <div className="absolute bottom-5 left-5 right-5 flex items-center pointer-events-none">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-1.5 rounded-lg bg-black/70 backdrop-blur-md border border-white/10 text-[11px] font-mono text-slate-200">
            <span className="font-bold text-sky-300">
              {formatQualityShort(actualW, actualH)} {actualW}×{actualH}
            </span>
            <span className="text-slate-500">·</span>
            <span className="text-white font-semibold">{settings.codec.toUpperCase()}</span>
            <span className="text-slate-500">·</span>
            <span>{settings.zoom.toFixed(1)}x</span>
            {activeAperture && (
              <>
                <span className="text-slate-500">·</span>
                <span className="text-slate-300">f/{activeAperture.toFixed(1)}</span>
              </>
            )}
            {liveIso > 0 && (
              <>
                <span className="text-slate-500">·</span>
                <span>ISO {liveIso}</span>
              </>
            )}
            {liveExpNs > 0 && (
              <>
                <span className="text-slate-500">·</span>
                <span>{formatShutterNs(liveExpNs)}</span>
              </>
            )}
            <span className="text-slate-500">·</span>
            <span className="text-amber-200/90">
              {settings.awbMode === 'manual' ? `${settings.kelvin}K` : `WB:${settings.awbMode.toUpperCase()}`}
              {settings.awbLock ? ' (L)' : ''}
            </span>
            <span className="text-slate-500">·</span>
            <span className="text-emerald-300">{formatAfShort(telemetry?.afState, settings)}</span>
            {telemetry && telemetry.droppedFrames > 0 && (
              <>
                <span className="text-slate-500">·</span>
                <span className="text-amber-400 font-semibold">DROP:{telemetry.droppedFrames}</span>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
