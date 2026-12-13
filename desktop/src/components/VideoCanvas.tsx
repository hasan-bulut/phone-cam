import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, Eye, EyeOff, Grid3x3, Maximize2, Mic, Minimize2, Video, VideoOff } from 'lucide-react';
import { CameraCapability, CameraSettings, TelemetryData } from '../types';
import { Lang, translations } from '../i18n';

interface VideoCanvasProps {
  lang: Lang;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  activeCamera: CameraCapability | null;
  settings: CameraSettings;
  telemetry: TelemetryData | null;
  decoderError: string | null;
  hasFrames: boolean;
  previewEnabled: boolean;
  audioVuLevel: number;
  onEnableCamera: () => void;
  onTogglePreview: () => void;
  onTapFocus: (x: number, y: number) => void;
}

export const VideoCanvas: React.FC<VideoCanvasProps> = ({
  lang,
  canvasRef,
  activeCamera,
  settings,
  telemetry,
  decoderError,
  hasFrames,
  previewEnabled,
  audioVuLevel,
  onEnableCamera,
  onTogglePreview,
  onTapFocus,
}) => {
  const t = translations[lang];
  const stageRef = useRef<HTMLDivElement | null>(null);
  const reticleTimerRef = useRef<number | null>(null);
  const [showGrid, setShowGrid] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [focusReticle, setFocusReticle] = useState<{ xPct: number; yPct: number; id: number } | null>(null);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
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
    }, 1500);
  };

  const toggleFullscreen = () => {
    if (!stageRef.current) return;
    if (!document.fullscreenElement) {
      void stageRef.current.requestFullscreen();
    } else {
      void document.exitFullscreen();
    }
  };

  const rotated90 = settings.rotation === 90 || settings.rotation === 270;
  const displayW = rotated90 ? settings.height : settings.width;
  const displayH = rotated90 ? settings.width : settings.height;

  const formatShutter = (ns: number) => {
    if (!ns || ns <= 0) return '—';
    const sec = ns / 1_000_000_000;
    return sec >= 0.5 ? `${sec.toFixed(1)}s` : `1/${Math.round(1 / sec)}`;
  };

  return (
    <div
      ref={stageRef}
      className="flex-1 relative bg-[#05070D] flex items-center justify-center overflow-hidden p-4"
    >
      {/* Mode A: Phone Camera Transmission is OFF (Audio-Only Mic Mode) */}
      {!settings.videoEnabled ? (
        <div className="max-w-md w-full rounded-2xl bg-[#111827] border border-[#243047] p-8 flex flex-col items-center text-center gap-4 shadow-2xl">
          <div className="w-16 h-16 rounded-2xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center">
            <VideoOff className="w-8 h-8 text-rose-400" />
          </div>
          <div className="space-y-1">
            <div className="text-base font-bold text-white">{t.cameraOffTitle}</div>
            <div className="text-xs text-slate-400">{t.cameraOffSubtitle}</div>
          </div>

          {settings.audioEnabled && (
            <div className="w-full space-y-2 pt-2">
              <div className="flex items-center justify-center gap-2 text-xs text-emerald-300 font-semibold">
                <Mic className="w-4 h-4" />
                <span>{t.micActive} (48 kHz)</span>
              </div>
              <div className="h-3 rounded-full bg-[#090D16] overflow-hidden border border-[#243047]">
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
        /* Mode B: Desktop Preview Hidden (GPU Saver while streaming continues) */
        <div className="max-w-md w-full rounded-2xl bg-[#111827] border border-[#243047] p-8 flex flex-col items-center text-center gap-4 shadow-2xl">
          <div className="w-16 h-16 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center">
            <EyeOff className="w-8 h-8 text-amber-400" />
          </div>
          <div className="space-y-1">
            <div className="text-base font-bold text-white">{t.previewOffTitle}</div>
            <div className="text-xs text-slate-400">{t.previewOffSubtitle}</div>
          </div>
          <div className="text-xs font-mono text-sky-300 bg-[#090D16] px-3 py-1.5 rounded-lg border border-[#243047]">
            {settings.width}×{settings.height} @ {telemetry ? telemetry.actualFps.toFixed(0) : settings.fps} FPS
            {telemetry ? ` · ${telemetry.bitrateMbps.toFixed(1)} Mbps` : ''}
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
        /* Mode C: Live GPU Canvas */
        <div className="relative max-w-full max-h-full flex items-center justify-center">
          <canvas
            ref={canvasRef}
            onClick={handleCanvasClick}
            className={`max-w-full max-h-[calc(100vh-110px)] rounded-xl bg-black shadow-2xl border border-[#1E293B] object-contain ${
              canTapFocus ? 'cursor-crosshair' : 'cursor-default'
            }`}
            style={{
              aspectRatio: `${displayW} / ${displayH}`,
              minWidth: rotated90 ? 220 : 420,
            }}
          />

          {!hasFrames && (
            <div className="absolute inset-0 rounded-xl bg-gradient-to-br from-[#0F172A] via-[#090D16] to-[#0C192C] flex flex-col items-center justify-center gap-3 pointer-events-none border border-[#243047]">
              <Crosshair className="w-10 h-10 text-sky-400/60" />
              <div className="text-sm font-semibold text-slate-200">
                {settings.width}×{settings.height} @ {settings.fps} FPS · {settings.codec.toUpperCase()}
              </div>
              <div className="text-xs text-slate-400">
                {activeCamera?.label} · {settings.zoom.toFixed(1)}x Zoom
              </div>
              {decoderError && (
                <div className="text-xs text-rose-400 bg-rose-950/60 px-3 py-1.5 rounded-lg border border-rose-500/30 max-w-md text-center">
                  {decoderError}
                </div>
              )}
            </div>
          )}

          {showGrid && (
            <div className="absolute inset-0 pointer-events-none rounded-xl overflow-hidden">
              <div className="w-full h-full grid grid-cols-3 grid-rows-3">
                {Array.from({ length: 9 }).map((_, idx) => (
                  <div key={idx} className="border border-white/15" />
                ))}
              </div>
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

      {/* Bottom HUD Bar */}
      {settings.videoEnabled && (
        <div className="absolute bottom-5 left-5 right-5 flex items-center justify-between pointer-events-none">
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-black/65 backdrop-blur-md border border-white/10 text-[11px] font-mono text-slate-200">
            <span className="text-sky-400 font-bold">{settings.zoom.toFixed(1)}x</span>
            <span className="text-slate-600">|</span>
            <span>ISO {telemetry?.activeIso || settings.iso}</span>
            <span className="text-slate-600">|</span>
            <span>{formatShutter(telemetry?.activeExposureTimeNs || settings.exposureTimeNs)}</span>
            <span className="text-slate-600">|</span>
            <span>{settings.awbMode === 'manual' ? `${settings.kelvin}K` : settings.awbMode.toUpperCase()}</span>
            {telemetry?.afState && (
              <>
                <span className="text-slate-600">|</span>
                <span className="text-emerald-300">{telemetry.afState}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 pointer-events-auto">
            <button
              onClick={onTogglePreview}
              title={previewEnabled ? t.previewOn : t.previewOff}
              className={`h-8 px-2.5 rounded-lg text-xs flex items-center gap-1.5 backdrop-blur-md border transition ${
                !previewEnabled
                  ? 'bg-amber-500/25 border-amber-400/50 text-amber-300'
                  : 'bg-black/65 border-white/10 text-slate-300 hover:text-white'
              }`}
            >
              {previewEnabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            </button>
            {previewEnabled && (
              <>
                <button
                  onClick={() => setShowGrid((g) => !g)}
                  title={t.grid}
                  className={`h-8 px-2.5 rounded-lg text-xs flex items-center gap-1.5 backdrop-blur-md border transition ${
                    showGrid
                      ? 'bg-sky-500/25 border-sky-400/50 text-sky-300'
                      : 'bg-black/65 border-white/10 text-slate-300 hover:text-white'
                  }`}
                >
                  <Grid3x3 className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={toggleFullscreen}
                  title={t.fullscreen}
                  className="h-8 px-2.5 rounded-lg bg-black/65 hover:bg-black/80 border border-white/10 text-slate-300 hover:text-white text-xs flex items-center"
                >
                  {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
