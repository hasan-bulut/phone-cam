import { EventEmitter } from 'events';
import Bonjour, { Browser, Service } from 'bonjour-service';
import { DiscoveredDevice } from '../sharedTypes';

export class WifiDiscovery extends EventEmitter {
  private bonjour: Bonjour | null = null;
  private browser: Browser | null = null;
  private devices = new Map<string, DiscoveredDevice>();

  start() {
    this.stop();
    try {
      this.bonjour = new Bonjour();
      this.browser = this.bonjour.find({ type: 'phonecam', protocol: 'tcp' });

      this.browser.on('up', (service: Service) => {
        const ipv4 = (service.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || service.referer?.address;
        if (!ipv4) return;
        const txt = (service.txt || {}) as Record<string, string>;
        const id = `wifi:${ipv4}:${service.port}`;
        const dev: DiscoveredDevice = {
          id,
          name: txt.name || service.name || ipv4,
          transport: 'wifi',
          host: ipv4,
          port: service.port || 9876,
          pinRequired: txt.pin === '1',
        };
        this.devices.set(id, dev);
        this.emit('devices', Array.from(this.devices.values()));
      });

      this.browser.on('down', (service: Service) => {
        for (const [key, dev] of this.devices.entries()) {
          if (dev.name === service.name || (service.port && dev.port === service.port)) {
            this.devices.delete(key);
          }
        }
        this.emit('devices', Array.from(this.devices.values()));
      });
    } catch {
      // mDNS unavailable on some locked-down networks; manual IP always works
    }
  }

  getDevices(): DiscoveredDevice[] {
    return Array.from(this.devices.values());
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
