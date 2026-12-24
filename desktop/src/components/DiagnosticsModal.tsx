import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FileDown,
  RefreshCw,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react';
import { DiagnosticsReport, ToolDownloadProgress, ToolsStatus } from '../types';
import { Lang, translateError, translations } from '../i18n';

interface DiagnosticsModalProps {
  lang: Lang;
  open: boolean;
  toolsStatus: ToolsStatus | null;
  toolProgress: ToolDownloadProgress | null;
  onClose: () => void;
  onDownloadTool: (tool: 'adb' | 'ffmpeg') => void;
  onExportSuccess: (filePath: string) => void;
  onErrorToast: (msg: string) => void;
}

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  lang,
  open,
  toolsStatus,
  toolProgress,
  onClose,
  onDownloadTool,
  onExportSuccess,
  onErrorToast,
}) => {
  const t = translations[lang];
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadReport = async () => {
    if (!window.phonecam) return;
    setLoading(true);
    try {
      const r = await window.phonecam.runDiagnostics();
      setReport(r);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadReport();
    }
  }, [open, toolsStatus?.adb.installed, toolsStatus?.ffmpeg.installed]);

  if (!open) return null;

  const adbInfo = report?.adb || toolsStatus?.adb;
  const ffmpegInfo = report?.ffmpeg || toolsStatus?.ffmpeg;
  const busyTool = toolsStatus?.downloading || null;

  const renderProgress = (tool: 'adb' | 'ffmpeg') => {
    if (!toolProgress || toolProgress.tool !== tool || toolProgress.stage === 'done') return null;
    if (toolProgress.stage === 'error') {
      return (
        <div className="mt-2 text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
          {translateError(lang, toolProgress.errorCode, toolProgress.error)}
        </div>
      );
    }
    const label =
      toolProgress.stage === 'verifying'
        ? t.stageVerifying
        : toolProgress.stage === 'extracting'
          ? t.stageExtracting
          : `${t.stageDownloading} ${toolProgress.percent}%`;
    return (
      <div className="mt-2 space-y-1">
        <div className="flex justify-between text-[11px] text-sky-300 font-mono">
          <span>{label}</span>
          <span>{toolProgress.percent}%</span>
        </div>
        <div className="h-1.5 rounded-full bg-[#090D16] overflow-hidden border border-[#243047]">
          <div
            className="h-full bg-sky-400 transition-all duration-150"
            style={{ width: `${Math.max(5, toolProgress.percent)}%` }}
          />
        </div>
      </div>
    );
  };

  const handleExport = async () => {
    if (!window.phonecam || exporting) return;
    setExporting(true);
    try {
      const res = await window.phonecam.exportDiagnosticsLog();
      if (res.ok && res.filePath) {
        onExportSuccess(res.filePath);
      } else if (res.error) {
        onErrorToast(res.error);
      }
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[85vh] rounded-2xl bg-[#111827] border border-[#243047] shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#243047] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center">
              <Wrench className="w-4 h-4 text-sky-400" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">{t.diagnosticsTitle}</h2>
              {report && (
                <div className="text-[11px] text-slate-400 font-mono">
                  v{report.appVersion} · {report.osPlatform} {report.osRelease}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => void loadReport()}
              disabled={loading}
              className="p-2 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-300"
              title={t.refresh}
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-300"
              title={t.diagClose}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Helper Binaries (ADB & FFmpeg) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {/* ADB Card */}
            <div className="p-3.5 rounded-xl bg-[#182133] border border-[#243047] flex flex-col justify-between gap-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-white">ADB (USB)</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      adbInfo?.installed
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    }`}
                  >
                    {adbInfo?.installed ? t.diagInstalled : t.diagMissing}
                  </span>
                </div>
                {adbInfo?.installed ? (
                  <>
                    <div className="text-[11px] text-slate-400 font-mono truncate" title={adbInfo.path || ''}>
                      {adbInfo.path}
                    </div>
                    <div className="text-[10px] text-emerald-300/90 flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3" />
                      <span>{adbInfo.managed ? t.diagManaged : t.diagSystem}</span>
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    Android Platform-Tools (`adb.exe`) · SHA-256
                  </div>
                )}
              </div>
              {renderProgress('adb')}
              {!adbInfo?.installed && (
                <button
                  disabled={Boolean(busyTool)}
                  onClick={() => onDownloadTool('adb')}
                  className="mt-1 h-8 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 font-bold flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{t.installAdb}</span>
                </button>
              )}
            </div>

            {/* FFmpeg Card */}
            <div className="p-3.5 rounded-xl bg-[#182133] border border-[#243047] flex flex-col justify-between gap-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-white">FFmpeg (VCam & MP4)</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      ffmpegInfo?.installed
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    }`}
                  >
                    {ffmpegInfo?.installed ? t.diagInstalled : t.diagMissing}
                  </span>
                </div>
                {ffmpegInfo?.installed ? (
                  <>
                    <div className="text-[11px] text-slate-400 font-mono truncate" title={ffmpegInfo.path || ''}>
                      {ffmpegInfo.path}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      <span className="text-emerald-300/90 flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3" />
                        {ffmpegInfo.managed ? t.diagManaged : t.diagSystem}
                      </span>
                      {ffmpegInfo.hwAccels?.includes('d3d11va') && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-400/30 font-mono flex items-center gap-1">
                          <Cpu className="w-3 h-3" />
                          D3D11VA
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    FFmpeg 7.1.1 Essentials (`ffmpeg.exe`) · SHA-256
                  </div>
                )}
              </div>
              {renderProgress('ffmpeg')}
              {!ffmpegInfo?.installed && (
                <button
                  disabled={Boolean(busyTool)}
                  onClick={() => onDownloadTool('ffmpeg')}
                  className="mt-1 h-8 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 font-bold flex items-center justify-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{t.installFfmpeg}</span>
                </button>
              )}
            </div>
          </div>

          {/* System Health Rows */}
          {report && (
            <div className="rounded-xl bg-[#0B101B] border border-[#243047] divide-y divide-[#1E293B]">
              <HealthRow
                label={t.driverCardTitle}
                ok={report.driver.driverInstalled && !report.driver.driverNeedsUpdate}
                value={
                  report.driver.driverInstalled
                    ? `64-bit: OK · 32-bit: ${report.driver.driver32Installed ? 'OK' : '-'} · Win11 MF: ${report.driver.mfCameraInstalled ? 'OK' : '-'}`
                    : t.diagMissing
                }
              />
              <HealthRow
                label={t.diagFrameServer}
                ok={report.frameServerRunning !== false}
                value={
                  report.frameServerRunning === true
                    ? t.diagRunning
                    : report.frameServerRunning === false
                      ? t.diagStopped
                      : 'N/A'
                }
              />
              <HealthRow
                label={t.diagFirewallRule}
                ok={report.firewallRulePresent === true}
                value={report.firewallRulePresent ? t.diagActive : t.diagNotConfigured}
              />
              <HealthRow
                label={t.diagHwAccels}
                ok={Boolean(report.ffmpeg.hwAccels?.includes('d3d11va'))}
                value={(report.ffmpeg.hwAccels || []).join(', ') || '-'}
              />
              <HealthRow
                label={t.diagLanIps}
                ok={report.lanIps.length > 0}
                value={report.lanIps.join(', ') || '-'}
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#243047] bg-[#0D1321] flex items-center justify-between gap-2">
          <button
            disabled={exporting}
            onClick={() => void handleExport()}
            className="h-9 px-3.5 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-200 text-xs font-semibold flex items-center gap-2"
          >
            <FileDown className="w-4 h-4 text-sky-400" />
            <span>{t.diagnosticsExport}</span>
          </button>
          <button
            onClick={onClose}
            className="h-9 px-4 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold"
          >
            {t.diagClose}
          </button>
        </div>
      </div>
    </div>
  );
};

const HealthRow: React.FC<{ label: string; ok: boolean; value: string }> = ({ label, ok, value }) => (
  <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
    <div className="flex items-center gap-2 text-slate-300">
      {ok ? (
        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
      ) : (
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
      )}
      <span>{label}</span>
    </div>
    <span className="text-[11px] font-mono text-slate-400 truncate max-w-[300px]" title={value}>
      {value}
    </span>
  </div>
);
