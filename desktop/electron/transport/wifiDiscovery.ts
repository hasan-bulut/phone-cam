import { EventEmitter } from 'events';
import Bonjour, { Browser, Service } from 'bonjour-service';
import { DiscoveredDevice } from '../sharedTypes';

interface TrackedWifiDevice {
  serviceKey: string;
  device: DiscoveredDevice;
}

export class WifiDiscovery extends EventEmitter {
  private bonjour: Bonjour | null = null;
  private browser: Browser | null = null;
  private devices = new Map<string, TrackedWifiDevice>();

  start() {
    this.stop();
    try {
      this.bonjour = new Bonjour();
      this.browser = this.bonjour.find({ type: 'phonecam', protocol: 'tcp' });
      (this.browser as unknown as EventEmitter).on?.('error', () => {});

      this.browser.on('up', (service: Service) => {
        const ipv4List = (service.addresses || []).filter((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
        const ipv4 =
          ipv4List.find((a) => !a.startsWith('169.254.')) ||
          ipv4List[0] ||
          service.referer?.address;
        if (!ipv4) return;
        const txt = (service.txt || {}) as Record<string, string>;
        const port = service.port || 9876;
        const id = `wifi:${ipv4}:${port}`;
        const serviceKey = service.fqdn || service.name || id;
        const dev: DiscoveredDevice = {
          id,
          name: txt.name || service.name || ipv4,
          transport: 'wifi',
          host: ipv4,
          port,
          pinRequired: txt.pin === '1',
          tlsSupported: txt.tls === '1',
          certFingerprint: txt.fp ? txt.fp.toUpperCase() : undefined,
        };
        this.devices.set(id, { serviceKey, device: dev });
        this.emit('devices', this.getDevices());
      });

      this.browser.on('down', (service: Service) => {
        const downKey = service.fqdn || service.name;
        const downIpv4 = (service.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || service.referer?.address;
        let removed = false;
        for (const [id, entry] of this.devices.entries()) {
          const matchesKey = Boolean(downKey && entry.serviceKey === downKey);
          const matchesHost = Boolean(downIpv4 && entry.device.host === downIpv4 && entry.device.port === (service.port || 9876));
          if (matchesKey || matchesHost) {
            this.devices.delete(id);
            removed = true;
          }
        }
        if (removed) {
          this.emit('devices', this.getDevices());
        }
      });
    } catch {
      // mDNS unavailable on some locked-down networks; manual IP always works
    }
  }

  getDevices(): DiscoveredDevice[] {
    return Array.from(this.devices.values()).map((e) => e.device);
  }

  stop() {
    try {
      this.browser?.stop();
    } catch {
      // ignore
    }
    this.browser = null;
    try {
      this.bonjour?.destroy();
    } catch {
      // ignore
    }
    this.bonjour = null;
    this.devices.clear();
  }
}
