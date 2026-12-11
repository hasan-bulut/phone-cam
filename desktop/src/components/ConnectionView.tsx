import React, { useState } from 'react';
import {
  AlertTriangle,
  FlaskConical,
  Lock,
  RefreshCw,
  Smartphone,
  Usb,
  Wifi,
} from 'lucide-react';
import { ConnectionStatus, DiscoveredDevice } from '../types';
import { Lang, translations } from '../i18n';

interface ConnectionViewProps {
  lang: Lang;
  devices: DiscoveredDevice[];
  connection: ConnectionStatus;
  onRefresh: () => void;
  onConnectUsb: (serial: string, pin?: string) => void;
  onConnectWifi: (host: string, port: number, pin?: string) => void;
  onSubmitPin: (pin: string) => void;
  onLoadDemo: (profile: 'flagship' | 'midrange') => void;
}

export const ConnectionView: React.FC<ConnectionViewProps> = ({
  lang,
  devices,
  connection,
  onRefresh,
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

  const usbDevices = devices.filter((d) => d.transport === 'usb');
  const wifiDevices = devices.filter((d) => d.transport === 'wifi');

  const handleManualConnect = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualHost.trim()) return;
    onConnectWifi(manualHost.trim(), Number(manualPort) || 9876, manualPin.trim());
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 md:p-10 flex flex-col items-center justify-center">
      <div className="w-full max-w-4xl space-y-6">
        {/* Hero */}
        <div className="text-center space-y-2">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-sky-500/10 border border-sky-500/25 text-sky-300 text-xs font-medium">
            <Smartphone className="w-3.5 h-3.5" />
            <span>Universal Android Camera2 · USB & Wi-Fi · 4K60</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold text-white tracking-tight">
            {t.connectTitle}
          </h1>
          <p className="text-sm text-slate-400 max-w-2xl mx-auto">
            {t.connectSubtitle}
          </p>
        </div>

        {/* Auth PIN prompt modal card */}
        {connection.state === 'auth_required' && (
          <div className="p-5 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row items-center justify-between gap-4">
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
                placeholder="6 haneli PIN"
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
          <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{connection.error}</span>
          </div>
        )}

        {/* Two-column USB + Wi-Fi Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* USB Card */}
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
              <div className="space-y-2.5">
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

          {/* Wi-Fi Card */}
          <div className="rounded-2xl bg-[#111827] border border-[#243047] p-5 flex flex-col gap-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
                <Wifi className="w-4 h-4 text-sky-400" />
              </div>
              <h2 className="font-semibold text-sm text-white">{t.wifiDevices}</h2>
            </div>

            {wifiDevices.length === 0 ? (
              <div className="rounded-xl bg-[#090D16]/70 border border-dashed border-[#243047] p-4 space-y-1.5">
                <div className="text-xs font-medium text-slate-300">{t.noWifiFound}</div>
                <div className="text-[11px] text-slate-500 leading-relaxed">{t.wifiHint}</div>
              </div>
            ) : (
              <div className="space-y-2.5">
                {wifiDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="p-3 rounded-xl bg-[#182133] border border-[#243047] flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white flex items-center gap-1.5 truncate">
                        <span>{dev.name}</span>
                        {dev.pinRequired && <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {dev.host}:{dev.port}
                      </div>
                    </div>
                    <button
                      disabled={connection.state === 'connecting'}
                      onClick={() => dev.host && onConnectWifi(dev.host, dev.port || 9876)}
                      className="h-8 px-3.5 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold shrink-0 transition"
                    >
                      {t.connect}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Manual IP form */}
            <form onSubmit={handleManualConnect} className="pt-2 border-t border-[#243047] space-y-2.5">
              <div className="text-xs font-semibold text-slate-300">{t.manualWifi}</div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualHost}
                  onChange={(e) => setManualHost(e.target.value)}
                  placeholder={t.ipPlaceholder}
                  className="flex-1 h-9 px-3 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
                <input
                  type="text"
                  value={manualPort}
                  onChange={(e) => setManualPort(e.target.value)}
                  placeholder={t.portPlaceholder}
                  className="w-20 h-9 px-2.5 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualPin}
                  onChange={(e) => setManualPin(e.target.value)}
                  placeholder={t.pinPlaceholder}
                  className="flex-1 h-9 px-3 rounded-lg bg-[#090D16] border border-[#243047] text-xs font-mono text-white focus:outline-none focus:border-sky-400"
                />
                <button
                  type="submit"
                  disabled={connection.state === 'connecting'}
                  className="h-9 px-4 rounded-lg bg-sky-500 hover:bg-sky-400 disabled:bg-slate-700 text-slate-950 text-xs font-bold"
                >
                  {connection.state === 'connecting' ? t.connecting : t.connect}
                </button>
              </div>
            </form>
          </div>
        </div>

        {/* Universal Compatibility Demo Bar */}
        <div className="rounded-2xl bg-[#111827]/70 border border-[#243047] p-4 flex flex-col sm:flex-row items-center justify-between gap-3">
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
