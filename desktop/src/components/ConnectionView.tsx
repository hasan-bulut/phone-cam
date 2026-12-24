import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Lock,
  RefreshCw,
  Smartphone,
  Usb,
  Wifi,
} from 'lucide-react';
import { ConnectionStatus, DiscoveredDevice, VirtualCamStatus } from '../types';
import { Lang, translations } from '../i18n';

interface ConnectionViewProps {
  lang: Lang;
  devices: DiscoveredDevice[];
  connection: ConnectionStatus;
  vcamStatus: VirtualCamStatus;
  installingDriver: boolean;
  onRefresh: () => void;
  onInstallDriver: () => void;
  onConnectUsb: (serial: string, pin?: string) => void;
  onConnectWifi: (host: string, port: number, pin?: string) => void;
  onSubmitPin: (pin: string) => void;
  onCancelAuth: () => void;
}

export const ConnectionView: React.FC<ConnectionViewProps> = ({
  lang,
  devices,
  connection,
  vcamStatus,
  installingDriver,
  onRefresh,
  onInstallDriver,
  onConnectUsb,
  onConnectWifi,
  onSubmitPin,
  onCancelAuth,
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

        {/* PIN Prompt */}
        {connection.state === 'auth_required' && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Lock className="w-5 h-5 text-amber-400 shrink-0" />
              <div>
                <div className="font-semibold text-sm text-amber-200">{t.pinRequiredTitle}</div>
                <div className="text-xs text-amber-300/80">{connection.error || t.pinRequiredHint}</div>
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

        {connection.error && connection.state !== 'auth_required' && (
          <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{connection.error}</span>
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
                      </div>
                      <div className="text-xs font-mono text-slate-400">
                        {dev.host}:{dev.port || 9876} · mDNS
                      </div>
                    </div>
                    <button
                      disabled={connection.state === 'connecting'}
                      onClick={() => dev.host && onConnectWifi(dev.host, dev.port || 9876)}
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
      </div>
    </div>
  );
};
