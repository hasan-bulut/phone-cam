import React, { useRef, useState } from 'react';
import { Crosshair, Grid3x3, Maximize2, Minimize2 } from 'lucide-react';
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
  onTapFocus,
}) => {
  const t = translations[lang];
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [showGrid, setShowGrid] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [focusReticle, setFocusReticle] = useState<{ xPct: number; yPct: number; id: number } | null>(null);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!activeCamera?.focus.tapToFocusSupported) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    setFocusReticle({ xPct: nx * 100, yPct: ny * 100, id: Date.now() });
    onTapFocus(nx, ny);
    setTimeout(() => {
      setFocusReticle((prev) => (prev && Date.now() - prev.id >= 1400 ? null : prev));
    }, 1500);
  };

  const toggleFullscreen = () => {
    if (!stageRef.current) return;
    if (!document.fullscreenElement) {
      void stageRef.current.requestFullscreen();
      setIsFullscreen(true);
    } else {
      void document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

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
      {/* Live Video Canvas Container */}
      <div className="relative max-w-full max-h-full flex items-center justify-center">
        <canvas
          ref={canvasRef}
          onClick={handleCanvasClick}
          className={`max-w-full max-h-[calc(100vh-110px)] rounded-xl bg-black shadow-2xl border border-[#1E293B] object-contain ${
            activeCamera?.focus.tapToFocusSupported ? 'cursor-crosshair' : 'cursor-default'
          }`}
          style={{ aspectRatio: `${settings.width} / ${settings.height}`, minWidth: 420 }}
        />

        {/* Waiting for first video frame / Demo preview overlay */}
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

        {/* Rule of Thirds Grid Overlay */}
        {showGrid && (
          <div className="absolute inset-0 pointer-events-none rounded-xl overflow-hidden">
            <div className="w-full h-full grid grid-cols-3 grid-rows-3">
              {Array.from({ length: 9 }).map((_, idx) => (
                <div key={idx} className="border border-white/15" />
              ))}
            </div>
          </div>
        )}

        {/* Tap-to-Focus Reticle */}
        {focusReticle && (
          <div
            key={focusReticle.id}
            style={{ left: `${focusReticle.xPct}%`, top: `${focusReticle.yPct}%` }}
            className="absolute -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-lg border-2 border-amber-400 shadow-lg shadow-amber-400/30 pointer-events-none animate-ping"
          />
        )}
      </div>

      {/* Bottom HUD Bar */}
      <div className="absolute bottom-5 left-5 right-5 flex items-center justify-between pointer-events-none">
        {/* Live Sensor Readout */}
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

        {/* Stage Controls */}
        <div className="flex items-center gap-1.5 pointer-events-auto">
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
        </div>
      </div>
    </div>
  );
};
