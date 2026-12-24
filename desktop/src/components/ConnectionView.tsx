import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  History,
  Lock,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Usb,
  Wifi,
  Wrench,
} from 'lucide-react';
import {
  AppSettings,
  ConnectionStatus,
  DiscoveredDevice,
  QrPairingInfo,
  ToolDownloadProgress,
  ToolsStatus,
  VirtualCamStatus,
} from '../types';
import { Lang, translateError, translations } from '../i18n';

interface ConnectionViewProps {
  lang: Lang;
  devices: DiscoveredDevice[];
  connection: ConnectionStatus;
  vcamStatus: VirtualCamStatus;
  toolsStatus: ToolsStatus | null;
  toolProgress: ToolDownloadProgress | null;
  appSettings: AppSettings | null;
  qrInfo: QrPairingInfo | null;
  installingDriver: boolean;
  onRefresh: () => void;
  onInstallDriver: () => void;
  onDownloadTool: (tool: 'adb' | 'ffmpeg') => void;
  onOpenDiagnostics: () => void;
  onSelectQrIp: (ip: string) => void;
  onRegenerateQr: () => void;
  onUpdateAppSettings: (patch: Partial<AppSettings>) => void;
  onConnectUsb: (serial: string, pin?: string) => void;
  onConnectWifi: (host: string, port: number, pin?: string, expectedFingerprint?: string) => void;
  onSubmitPin: (pin: string) => void;
  onCancelAuth: () => void;
  onCancelReconnect: () => void;
}

export const ConnectionView: React.FC<ConnectionViewProps> = ({
  lang,
  devices,
  connection,
  vcamStatus,
  toolsStatus,
  toolProgress,
  appSettings,
  qrInfo,
  installingDriver,
  onRefresh,
  onInstallDriver,
  onDownloadTool,
  onOpenDiagnostics,
  onSelectQrIp,
  onRegenerateQr,
  onUpdateAppSettings,
  onConnectUsb,
  onConnectWifi,
  onSubmitPin,
  onCancelAuth,
  onCancelReconnect,
}) => {
  const t = translations[lang];
  const [manualHost, setManualHost] = useState('');
  const [manualPin, setManualPin] = useState('');
  const [authPin, setAuthPin] = useState('');

  useEffect(() => {
    if (connection.state !== 'auth_required') {
      setAuthPin('');
    }
  }, [connection.state]);

  const usbDevices = devices.filter((d) => d.transport === 'usb');
  const wifiDevices = devices.filter((d) => d.transport === 'wifi');

  const handleManualConnect = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = manualHost.trim();
    if (!raw) return;

    const hostPortMatch = /^([^:\s]+):(\d{1,5})$/.exec(raw);
    if (hostPortMatch) {
      const parsedHost = hostPortMatch[1];
      const parsedPort = Number(hostPortMatch[2]);
      if (parsedPort >= 1 && parsedPort <= 65535) {
        onConnectWifi(parsedHost, parsedPort, manualPin.trim());
        return;
      }
    }

    onConnectWifi(raw, 9876, manualPin.trim());
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 md:p-10 flex flex-col items-center">
      <div className="w-full max-w-4xl space-y-6 my-auto">
        {/* Clean Consumer Hero */}
        <div className="text-center space-y-2">
          <h1 className="text-2xl md:text-3xl font-bold text-white tracking-tight">
            {t.connectTitle}
          </h1>
          <p className="text-sm text-slate-400 max-w-xl mx-auto">
            {t.connectSubtitle}
          </p>
        </div>

        {/* Reconnecting Banner */}
        {connection.state === 'reconnecting' && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/35 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <RefreshCw className="w-5 h-5 text-amber-400 animate-spin shrink-0" />
              <div>
                <div className="font-semibold text-sm text-amber-200">
                  {t.reconnectingTitle} ({connection.targetLabel || ''})
                </div>
                <div className="text-xs text-amber-300/80">
                  {t.reconnectingHint} {connection.reconnectAttempt || 1} / {connection.reconnectMaxAttempts || 5}
                </div>
              </div>
            </div>
            <button
              onClick={onCancelReconnect}
              className="h-9 px-4 rounded-xl bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-200 text-xs font-semibold shrink-0"
            >
              {t.cancel}
            </button>
          </div>
        )}

        {/* PIN Prompt */}
        {connection.state === 'auth_required' && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Lock className="w-5 h-5 text-amber-400 shrink-0" />
              <div>
                <div className="font-semibold text-sm text-amber-200">{t.pinRequiredTitle}</div>
                <div className="text-xs text-amber-300/80">
                  {translateError(lang, connection.errorCode, connection.error) || t.pinRequiredHint}
                </div>
              </div>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (authPin.trim()) onSubmitPin(authPin.trim());
              }}
              className="flex items-center gap-2 w-full sm:w-auto"
            >
              <input
                type="text"
                value={authPin}
                onChange={(e) => setAuthPin(e.target.value)}
                placeholder={t.pinDigitsPlaceholder}
                className="h-9 px-3 rounded-lg bg-[#090D16] border border-amber-500/40 text-sm font-mono text-white w-36 focus:outline-none focus:border-amber-400"
              />
              <button
                type="submit"
                className="h-9 px-4 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold"
              >
                {t.pinSubmit}
              </button>
              <button
                type="button"
                onClick={onCancelAuth}
                className="h-9 px-3 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-300 text-xs font-semibold"
              >
                {t.cancel}
              </button>
            </form>
          </div>
        )}

        {(connection.errorCode || connection.error) &&
          connection.state !== 'auth_required' &&
          connection.state !== 'reconnecting' && (
            <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{translateError(lang, connection.errorCode, connection.error)}</span>
            </div>
          )}

        {/* Missing Helper Tools Banner (ADB / FFmpeg 1-Click SHA-256 Installer) */}
        {toolsStatus && (!toolsStatus.adb.installed || !toolsStatus.ffmpeg.installed) && (
          <div className="rounded-2xl p-4 border bg-amber-500/10 border-amber-500/30 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-3 text-xs">
              <Wrench className="w-5 h-5 text-amber-400 shrink-0" />
              <div>
                <div className="font-semibold text-white text-sm">{t.missingToolsTitle}</div>
                <div className="text-slate-300 mt-0.5">{t.missingToolsHint}</div>
                {toolProgress && toolProgress.stage !== 'done' && toolProgress.stage !== 'error' && (
                  <div className="mt-1.5 text-[11px] font-mono text-sky-300">
                    {toolProgress.tool.toUpperCase()}:{' '}
                    {toolProgress.stage === 'verifying'
                      ? t.stageVerifying
                      : toolProgress.stage === 'extracting'
                        ? t.stageExtracting
                        : `${t.stageDownloading} ${toolProgress.percent}%`}
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {!toolsStatus.adb.installed && (
                <button
                  disabled={Boolean(toolsStatus.downloading)}
                  onClick={() => onDownloadTool('adb')}
                  className="h-8 px-3 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{t.installAdb}</span>
                </button>
              )}
              {!toolsStatus.ffmpeg.installed && (
                <button
                  disabled={Boolean(toolsStatus.downloading)}
                  onClick={() => onDownloadTool('ffmpeg')}
                  className="h-8 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{t.installFfmpeg}</span>
                </button>
              )}
              <button
                onClick={onOpenDiagnostics}
                className="h-8 px-3 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-200 text-xs font-semibold"
              >
                {t.diagnosticsBtn}
              </button>
            </div>
          </div>
        )}

        {/* Last Connected Device Quick Bar */}
        {appSettings?.lastDevice && (
          <div className="rounded-2xl p-3.5 border bg-[#111827] border-[#243047] flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-400/30 flex items-center justify-center shrink-0">
                <History className="w-4 h-4 text-sky-400" />
              </div>
              <div className="min-w-0">
                <div className="text-[11px] text-slate-400">{t.lastDeviceTitle}</div>
                <div className="text-xs font-semibold text-white truncate">
                  {appSettings.lastDevice.name} ·{' '}
                  <span className="font-mono text-slate-400">
                    {appSettings.lastDevice.transport === 'usb'
                      ? `USB (${appSettings.lastDevice.serial})`
                      : `${appSettings.lastDevice.host}:${appSettings.lastDevice.port || 9876}`}
                  </span>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={appSettings.autoConnectLastDevice}
                  onChange={(e) => onUpdateAppSettings({ autoConnectLastDevice: e.target.checked })}
                  className="accent-sky-400 rounded"
                />
                <span>{t.autoConnectLaunch}</span>
              </label>
              <button
                disabled={connection.state === 'connecting' || connection.state === 'reconnecting'}
                onClick={() => {
                  const last = appSettings.lastDevice!;
                  if (last.transport === 'usb' && last.serial) {
                    onConnectUsb(last.serial);
                  } else if (last.transport === 'wifi' && last.host) {
                    onConnectWifi(last.host, last.port || 9876, undefined, last.certFingerprint);
                  }
                }}
                className="h-8 px-3.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold"
              >
                {t.connect}
              </button>
            </div>
          </div>
        )}

        {/* Driver Status Banner */}
        <div
          className={`rounded-2xl p-4 border flex flex-col sm:flex-row items-center justify-between gap-3 ${
            vcamStatus.driverInstalled && !vcamStatus.driverNeedsUpdate
              ? 'bg-emerald-500/10 border-emerald-500/25'
              : vcamStatus.driverNeedsUpdate
                ? 'bg-amber-500/10 border-amber-500/35'
                : 'bg-sky-500/10 border-sky-500/30'
          }`}
        >
          <div className="flex items-center gap-3 text-xs">
            <CheckCircle2
              className={`w-5 h-5 shrink-0 ${
                vcamStatus.driverInstalled && !vcamStatus.driverNeedsUpdate
                  ? 'text-emerald-400'
                  : vcamStatus.driverNeedsUpdate
                    ? 'text-amber-400'
                    : 'text-sky-400'
              }`}
            />
            <div>
              <div className="font-semibold text-white text-sm">{t.driverCardTitle}</div>
              <div className="text-slate-300 mt-0.5">
                {vcamStatus.driverNeedsUpdate
                  ? t.driverNeedsUpdateMsg
                  : vcamStatus.driverInstalled
                    ? t.driverInstalled
                    : t.driverNotInstalled}
              </div>
            </div>
          </div>
          {(!vcamStatus.driverInstalled || vcamStatus.driverNeedsUpdate) && (
            <button
              disabled={installingDriver}
              onClick={onInstallDriver}
              className={`h-9 px-4 rounded-xl disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center gap-2 shrink-0 transition ${
                vcamStatus.driverNeedsUpdate
                  ? 'bg-amber-400 hover:bg-amber-300'
                  : 'bg-sky-500 hover:bg-sky-400'
              }`}
            >
              <Download className="w-4 h-4" />
              <span>
                {installingDriver
                  ? t.installingDriver
                  : vcamStatus.driverNeedsUpdate
                    ? t.updateDriver
                    : t.installDriver}
              </span>
            </button>
          )}
        </div>

        {/* 2-Column Connection Grid: USB Cable | Wi-Fi */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* USB Cable Card */}
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-6 flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                  <Usb className="w-4 h-4 text-emerald-400" />
                </div>
                <h2 className="font-semibold text-base text-white">{t.usbDevices}</h2>
              </div>
              <button
                onClick={onRefresh}
                className="p-2 rounded-lg hover:bg-[#182133] text-slate-400 hover:text-white transition"
                title={t.refresh}
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </div>

            {usbDevices.length === 0 ? (
              <div className="flex-1 rounded-xl bg-[#090D16]/70 border border-dashed border-[#243047] p-5 flex flex-col justify-center gap-2">
                <div className="text-sm font-medium text-slate-200">{t.noUsbFound}</div>
                <div className="text-xs text-slate-400 leading-relaxed">{t.usbHint}</div>
              </div>
            ) : (
              <div className="space-y-2.5 flex-1">
                {usbDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="p-3.5 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <Smartphone className="w-5 h-5 text-emerald-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-white truncate">{dev.name}</div>
                        <div className="text-[11px] font-mono text-slate-400 truncate">
                          ADB · {dev.serial || dev.id}
                        </div>
                        {dev.usbStatus === 'unauthorized' && (
                          <div className="text-xs text-amber-400 mt-0.5">{t.unauthorizedHint}</div>
                        )}
                      </div>
                    </div>
                    <button
                      disabled={dev.usbStatus !== 'device' || connection.state === 'connecting'}
                      onClick={() => dev.serial && onConnectUsb(dev.serial)}
                      className="h-9 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 text-xs font-bold shrink-0 transition"
                    >
                      {connection.state === 'connecting' ? t.connecting : t.connect}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Wi-Fi Card */}
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-6 flex flex-col gap-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
                <Wifi className="w-4 h-4 text-sky-400" />
              </div>
              <h2 className="font-semibold text-base text-white">{t.wifiDevices}</h2>
            </div>

            {wifiDevices.length === 0 ? (
              <div className="rounded-xl bg-[#090D16]/70 border border-dashed border-[#243047] p-4 space-y-1.5">
                <div className="text-sm font-medium text-slate-200">{t.noWifiFound}</div>
                <div className="text-xs text-slate-400 leading-relaxed">{t.wifiHint}</div>
              </div>
            ) : (
              <div className="space-y-2">
                {wifiDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="p-3.5 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white flex items-center gap-1.5 truncate">
                        <span>{dev.name}</span>
                        {dev.pinRequired && <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                        {dev.tlsSupported && <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                      </div>
                      <div className="text-xs font-mono text-slate-400">
                        {dev.host}:{dev.port || 9876} · mDNS{dev.tlsSupported ? ' · TLS' : ''}
                      </div>
                    </div>
                    <button
                      disabled={connection.state === 'connecting'}
                      onClick={() => dev.host && onConnectWifi(dev.host, dev.port || 9876, undefined, dev.certFingerprint)}
                      className="h-9 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold shrink-0 transition"
                    >
                      {t.connect}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Simple Manual IP Connect */}
            <form onSubmit={handleManualConnect} className="pt-3 border-t border-[#243047] space-y-2.5 mt-auto">
              <div className="text-xs font-semibold text-slate-300">{t.manualWifi}</div>
              <input
                type="text"
                value={manualHost}
                onChange={(e) => setManualHost(e.target.value)}
                placeholder={t.ipPlaceholder}
                className="w-full h-9 px-3 rounded-xl bg-[#090D16] border border-[#243047] text-xs text-white focus:outline-none focus:border-sky-400"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualPin}
                  onChange={(e) => setManualPin(e.target.value)}
                  placeholder={t.pinPlaceholder}
                  className="flex-1 h-9 px-3 rounded-xl bg-[#090D16] border border-[#243047] text-xs text-white focus:outline-none focus:border-sky-400"
                />
                <button
                  type="submit"
                  disabled={!manualHost.trim() || connection.state === 'connecting'}
                  className="h-9 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 text-xs font-bold transition"
                >
                  {connection.state === 'connecting' ? t.connecting : t.connect}
                </button>
              </div>
            </form>
          </div>
        </div>

        {/* Reverse QR Wi-Fi Pairing Card (PC displays encrypted QR -> Phone scans & connects) */}
        {qrInfo && (
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-5 flex flex-col sm:flex-row items-center gap-5">
            <div className="bg-white p-2.5 rounded-xl shadow-lg shrink-0">
              {qrInfo.qrDataUrl ? (
                <img
                  src={qrInfo.qrDataUrl}
                  alt="PhoneCam QR Pairing"
                  className="w-36 h-36 block"
                />
              ) : (
                <div className="w-36 h-36 flex items-center justify-center text-slate-900">
                  <QrCode className="w-12 h-12" />
                </div>
              )}
            </div>
            <div className="flex-1 space-y-2.5 min-w-0 w-full">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <QrCode className="w-4 h-4 text-sky-400 shrink-0" />
                  <h2 className="font-semibold text-sm text-white">{t.qrTitle}</h2>
                </div>
                <span
                  className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-mono font-semibold flex items-center gap-1 shrink-0"
                  title={qrInfo.certFingerprint}
                >
                  <ShieldCheck className="w-3 h-3" />
                  TLS · {qrInfo.shortFingerprint.slice(0, 8)}
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">{t.qrSubtitle}</p>
              <div className="flex flex-wrap items-center gap-2">
                {qrInfo.ips.length > 1 ? (
                  <select
                    value={qrInfo.selectedIp}
                    onChange={(e) => onSelectQrIp(e.target.value)}
                    aria-label={t.qrAdapterLabel}
                    className="h-8 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-sky-300 focus:outline-none focus:border-sky-400"
                  >
                    {qrInfo.ips.map((ip) => (
                      <option key={ip} value={ip}>
                        {ip}:{qrInfo.port}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="h-8 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-sky-300 inline-flex items-center">
                    {qrInfo.selectedIp}:{qrInfo.port}
                  </span>
                )}
                <button
                  type="button"
                  onClick={onRegenerateQr}
                  className="h-8 px-3 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-slate-200 text-xs font-semibold flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t.qrRefresh}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
