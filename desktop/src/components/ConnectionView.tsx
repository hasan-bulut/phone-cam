import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FlaskConical,
  Lock,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Usb,
  Wifi,
} from 'lucide-react';
import { ConnectionStatus, DiscoveredDevice, QrPairingInfo, VirtualCamStatus } from '../types';
import { Lang, translations } from '../i18n';

interface ConnectionViewProps {
  lang: Lang;
  devices: DiscoveredDevice[];
  connection: ConnectionStatus;
  qrInfo: QrPairingInfo | null;
  vcamStatus: VirtualCamStatus;
  installingDriver: boolean;
  onRefresh: () => void;
  onSelectQrIp: (ip: string) => void;
  onRegenerateQr: () => void;
  onAllowFirewall: () => void;
  onInstallDriver: () => void;
  onConnectUsb: (serial: string, pin?: string) => void;
  onConnectWifi: (host: string, port: number, pin?: string) => void;
  onSubmitPin: (pin: string) => void;
  onLoadDemo: (profile: 'flagship' | 'midrange') => void;
}

export const ConnectionView: React.FC<ConnectionViewProps> = ({
  lang,
  devices,
  connection,
  qrInfo,
  vcamStatus,
  installingDriver,
  onRefresh,
  onSelectQrIp,
  onRegenerateQr,
  onAllowFirewall,
  onInstallDriver,
  onConnectUsb,
  onConnectWifi,
  onSubmitPin,
  onLoadDemo,
}) => {
  const t = translations[lang];
  const [manualHost, setManualHost] = useState('192.168.1.');
  const [manualPort, setManualPort] = useState('9876');
  const [manualPin, setManualPin] = useState('');
  const [authPin, setAuthPin] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!qrInfo?.uri) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(qrInfo.uri, {
      width: 260,
      margin: 4,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#FFFFFF' },
    }).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    }).catch(() => {
      if (!cancelled) setQrDataUrl(null);
    });
    return () => {
      cancelled = true;
    };
  }, [qrInfo?.uri]);

  const usbDevices = devices.filter((d) => d.transport === 'usb');
  const wifiDevices = devices.filter((d) => d.transport === 'wifi');

  const handleManualConnect = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = manualHost.trim();
    if (!raw) return;

    if (raw.startsWith('phonecam://')) {
      try {
        const parsed = new URL(raw);
        const parsedHost = parsed.hostname;
        const parsedPort = Number(parsed.port) || 9876;
        const parsedPin = parsed.searchParams.get('pin') || manualPin.trim();
        if (parsedHost) {
          onConnectWifi(parsedHost, parsedPort, parsedPin);
          return;
        }
      } catch {
        // fall through
      }
    }

    onConnectWifi(raw, Number(manualPort) || 9876, manualPin.trim());
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 md:p-8 flex flex-col items-center">
      <div className="w-full max-w-5xl space-y-5 my-auto">
        {/* Hero */}
        <div className="text-center space-y-1.5">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-sky-500/10 border border-sky-500/25 text-sky-300 text-xs font-medium">
            <Smartphone className="w-3.5 h-3.5" />
            <span>Universal Android Camera2 · USB & Wi-Fi QR · 4K60</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold text-white tracking-tight">
            {t.connectTitle}
          </h1>
          <p className="text-xs md:text-sm text-slate-400 max-w-2xl mx-auto">
            {t.connectSubtitle}
          </p>
        </div>

        {/* Auth PIN prompt */}
        {connection.state === 'auth_required' && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Lock className="w-6 h-6 text-amber-400 shrink-0" />
              <div>
                <div className="font-semibold text-amber-200">{t.pinRequiredTitle}</div>
                {connection.error && <div className="text-xs text-amber-300/80">{connection.error}</div>}
              </div>
            </div>
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <input
                type="text"
                value={authPin}
                onChange={(e) => setAuthPin(e.target.value)}
                placeholder={t.pinDigitsPlaceholder}
                className="h-9 px-3 rounded-lg bg-[#090D16] border border-amber-500/40 text-sm font-mono text-white w-36 focus:outline-none focus:border-amber-400"
              />
              <button
                onClick={() => onSubmitPin(authPin.trim())}
                className="h-9 px-4 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold"
              >
                {t.pinSubmit}
              </button>
            </div>
          </div>
        )}

        {connection.error && connection.state !== 'auth_required' && (
          <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{connection.error}</span>
          </div>
        )}

        {/* Standalone PhoneCam Driver Quick Status Banner */}
        <div
          className={`rounded-2xl p-3.5 border flex flex-col sm:flex-row items-center justify-between gap-3 ${
            vcamStatus.phonecamDriverInstalled
              ? 'bg-emerald-500/10 border-emerald-500/25'
              : 'bg-sky-500/10 border-sky-500/25'
          }`}
        >
          <div className="flex items-center gap-2.5 text-xs">
            <CheckCircle2
              className={`w-4 h-4 shrink-0 ${
                vcamStatus.phonecamDriverInstalled ? 'text-emerald-400' : 'text-sky-400'
              }`}
            />
            <div>
              <span className="font-semibold text-white mr-1.5">{t.driverCardTitle}:</span>
              <span className="text-slate-300">
                {vcamStatus.phonecamDriverInstalled ? t.driverInstalled : t.driverNotInstalled}
              </span>
            </div>
          </div>
          {!vcamStatus.phonecamDriverInstalled && (
            <button
              disabled={installingDriver}
              onClick={onInstallDriver}
              className="h-8 px-3.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold flex items-center gap-1.5 shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{installingDriver ? t.installingDriver : t.installDriver}</span>
            </button>
          )}
        </div>

        {/* 3-Column Connection Grid: PC QR Code | USB Cable | Wi-Fi List & Manual IP */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Column 1: PC QR Code (Scan with Phone!) */}
          <div className="rounded-2xl bg-[#111827] border border-sky-500/30 p-5 flex flex-col items-center gap-3.5">
            <div className="w-full flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
                  <QrCode className="w-4 h-4 text-sky-400" />
                </div>
                <h2 className="font-semibold text-sm text-white">{t.qrCardTitle}</h2>
              </div>
              <button
                onClick={onRegenerateQr}
                className="p-1.5 rounded-lg hover:bg-[#182133] text-slate-400 hover:text-white transition"
                title={t.qrRegenerate}
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>

            {qrDataUrl ? (
              <div className="p-2 rounded-2xl bg-white shadow-lg shadow-sky-500/10">
                <img
                  src={qrDataUrl}
                  alt="PhoneCam PC QR"
                  className="w-52 h-52 block rounded-lg"
                  style={{ imageRendering: 'pixelated' }}
                />
              </div>
            ) : (
              <div className="w-52 h-52 rounded-2xl bg-[#090D16] border border-[#243047] flex items-center justify-center text-xs text-slate-500">
                QR...
              </div>
            )}

            <p className="text-[11px] text-slate-400 text-center leading-relaxed">
              {t.qrCardHint}
            </p>

            {qrInfo && qrInfo.ips.length > 0 && (
              <div className="w-full pt-1 border-t border-[#243047]">
                <label className="text-[10px] uppercase tracking-wider text-slate-500 block mb-1">
                  {t.qrIpLabel}
                </label>
                {qrInfo.ips.length > 1 ? (
                  <select
                    value={qrInfo.selectedIp}
                    onChange={(e) => onSelectQrIp(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-sky-300"
                  >
                    {qrInfo.ips.map((ip) => (
                      <option key={ip} value={ip}>{ip}:{qrInfo.port}</option>
                    ))}
                  </select>
                ) : (
                  <div className="text-xs font-mono text-sky-300 text-center bg-[#090D16] py-1.5 rounded-lg border border-[#243047]">
                    {qrInfo.selectedIp}:{qrInfo.port}
                  </div>
                )}
                <button
                  onClick={onAllowFirewall}
                  className="mt-2 w-full h-7 px-2.5 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-[#243047] text-[11px] text-slate-300 flex items-center justify-center gap-1.5 transition"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-sky-400" />
                  <span>{t.qrFirewallBtn}</span>
                </button>
              </div>
            )}
          </div>

          {/* Column 2: USB Cable */}
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                  <Usb className="w-4 h-4 text-emerald-400" />
                </div>
                <h2 className="font-semibold text-sm text-white">{t.usbDevices}</h2>
              </div>
              <button
                onClick={onRefresh}
                className="p-1.5 rounded-lg hover:bg-[#182133] text-slate-400 hover:text-white transition"
                title={t.refresh}
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </div>

            {usbDevices.length === 0 ? (
              <div className="flex-1 rounded-xl bg-[#090D16]/70 border border-dashed border-[#243047] p-4 flex flex-col justify-center gap-2">
                <div className="text-xs font-medium text-slate-300">{t.noUsbFound}</div>
                <div className="text-[11px] text-slate-500 leading-relaxed">{t.usbHint}</div>
              </div>
            ) : (
              <div className="space-y-2.5 flex-1">
                {usbDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="p-3 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white truncate">{dev.name}</div>
                      <div className="text-[11px] font-mono text-slate-400 truncate">
                        {dev.serial}
                      </div>
                      {dev.usbStatus === 'unauthorized' && (
                        <div className="text-[11px] text-amber-400 mt-1">{t.unauthorizedHint}</div>
                      )}
                    </div>
                    <button
                      disabled={dev.usbStatus !== 'device' || connection.state === 'connecting'}
                      onClick={() => dev.serial && onConnectUsb(dev.serial)}
                      className="h-8 px-3.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 text-xs font-bold shrink-0 transition"
                    >
                      {t.connect}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Column 3: Wi-Fi Discovery + Manual IP */}
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-5 flex flex-col gap-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
                <Wifi className="w-4 h-4 text-sky-400" />
              </div>
              <h2 className="font-semibold text-sm text-white">{t.wifiDevices}</h2>
            </div>

            {wifiDevices.length === 0 ? (
              <div className="rounded-xl bg-[#090D16]/70 border border-dashed border-[#243047] p-3.5 space-y-1">
                <div className="text-xs font-medium text-slate-300">{t.noWifiFound}</div>
                <div className="text-[11px] text-slate-500 leading-relaxed">{t.wifiHint}</div>
              </div>
            ) : (
              <div className="space-y-2">
                {wifiDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="p-2.5 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white flex items-center gap-1.5 truncate">
                        <span>{dev.name}</span>
                        {dev.pinRequired && <Lock className="w-3 h-3 text-amber-400 shrink-0" />}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {dev.host}:{dev.port}
                      </div>
                    </div>
                    <button
                      disabled={connection.state === 'connecting'}
                      onClick={() => dev.host && onConnectWifi(dev.host, dev.port || 9876)}
                      className="h-7 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold shrink-0 transition"
                    >
                      {t.connect}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Manual IP form */}
            <form onSubmit={handleManualConnect} className="pt-2 border-t border-[#243047] space-y-2 mt-auto">
              <div className="text-xs font-semibold text-slate-300">{t.manualWifi}</div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualHost}
                  onChange={(e) => setManualHost(e.target.value)}
                  placeholder={t.ipPlaceholder}
                  className="flex-1 h-8 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
                <input
                  type="text"
                  value={manualPort}
                  onChange={(e) => setManualPort(e.target.value)}
                  placeholder={t.portPlaceholder}
                  className="w-16 h-8 px-2 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualPin}
                  onChange={(e) => setManualPin(e.target.value)}
                  placeholder={t.pinPlaceholder}
                  className="flex-1 h-8 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
                <button
                  type="submit"
                  disabled={connection.state === 'connecting'}
                  className="h-8 px-3.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold"
                >
                  {connection.state === 'connecting' ? t.connecting : t.connect}
                </button>
              </div>
            </form>
          </div>
        </div>

        {/* Universal Compatibility Demo Bar */}
        <div className="rounded-2xl bg-[#111827]/70 border border-[#243047] p-3.5 flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs text-slate-300">
            <FlaskConical className="w-4 h-4 text-sky-400 shrink-0" />
            <span>{t.demoTitle}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => onLoadDemo('flagship')}
              className="h-8 px-3 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-sky-500/30 text-sky-300 text-xs font-medium"
            >
              {t.demoFlagship}
            </button>
            <button
              onClick={() => onLoadDemo('midrange')}
              className="h-8 px-3 rounded-lg bg-[#182133] hover:bg-[#22304a] border border-slate-600/50 text-slate-300 text-xs font-medium"
            >
              {t.demoMidrange}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
