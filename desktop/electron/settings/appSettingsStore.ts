import fs from 'fs';
import path from 'path';
import { AppSettings, SavedDeviceInfo } from '../sharedTypes';

const DEFAULT_SETTINGS: AppSettings = {
  autoConnectLastDevice: false,
  autoReconnect: true,
  minimizeToTray: false,
  startWithWindows: false,
  recordAudio: true,
  vcamHardwareDecode: true,
  hotkeysEnabled: true,
  lastDevice: null,
  trustedFingerprints: {},
};

export class AppSettingsStore {
  private readonly filePath: string;
  private settings: AppSettings;

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, 'settings.json');
    this.settings = this.load();
  }

  private load(): AppSettings {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { ...DEFAULT_SETTINGS, trustedFingerprints: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<AppSettings>;
      const trusted: Record<string, string> = {};
      if (parsed.trustedFingerprints && typeof parsed.trustedFingerprints === 'object') {
        for (const [k, v] of Object.entries(parsed.trustedFingerprints)) {
          if (typeof v === 'string' && v.length >= 16) {
            trusted[k] = v.toUpperCase();
          }
        }
      }
      return {
        autoConnectLastDevice: Boolean(parsed.autoConnectLastDevice ?? DEFAULT_SETTINGS.autoConnectLastDevice),
        autoReconnect: Boolean(parsed.autoReconnect ?? DEFAULT_SETTINGS.autoReconnect),
        minimizeToTray: Boolean(parsed.minimizeToTray ?? DEFAULT_SETTINGS.minimizeToTray),
        startWithWindows: Boolean(parsed.startWithWindows ?? DEFAULT_SETTINGS.startWithWindows),
        recordAudio: Boolean(parsed.recordAudio ?? DEFAULT_SETTINGS.recordAudio),
        vcamHardwareDecode: Boolean(parsed.vcamHardwareDecode ?? DEFAULT_SETTINGS.vcamHardwareDecode),
        hotkeysEnabled: Boolean(parsed.hotkeysEnabled ?? DEFAULT_SETTINGS.hotkeysEnabled),
        lastDevice: this.sanitizeLastDevice(parsed.lastDevice),
        trustedFingerprints: trusted,
      };
    } catch {
      return { ...DEFAULT_SETTINGS, trustedFingerprints: {} };
    }
  }

  private sanitizeLastDevice(raw: unknown): SavedDeviceInfo | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const transport = obj.transport === 'usb' || obj.transport === 'wifi' ? obj.transport : null;
    if (!transport) return null;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Android Phone';
    const serial = typeof obj.serial === 'string' && obj.serial.trim() ? obj.serial.trim() : undefined;
    const host = typeof obj.host === 'string' && obj.host.trim() ? obj.host.trim() : undefined;
    const port = typeof obj.port === 'number' && obj.port >= 1 && obj.port <= 65535 ? obj.port : undefined;
    const certFingerprint =
      typeof obj.certFingerprint === 'string' && obj.certFingerprint.trim()
        ? obj.certFingerprint.trim().toUpperCase()
        : undefined;
    if (transport === 'usb' && !serial) return null;
    if (transport === 'wifi' && !host) return null;
    return { transport, name, serial, host, port, certFingerprint };
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.settings, null, 2), 'utf8');
    } catch {
      // ignore disk write errors
    }
  }

  get(): AppSettings {
    return {
      ...this.settings,
      lastDevice: this.settings.lastDevice ? { ...this.settings.lastDevice } : null,
      trustedFingerprints: { ...this.settings.trustedFingerprints },
    };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    if (typeof patch.autoConnectLastDevice === 'boolean') {
      this.settings.autoConnectLastDevice = patch.autoConnectLastDevice;
    }
    if (typeof patch.autoReconnect === 'boolean') {
      this.settings.autoReconnect = patch.autoReconnect;
    }
    if (typeof patch.minimizeToTray === 'boolean') {
      this.settings.minimizeToTray = patch.minimizeToTray;
    }
    if (typeof patch.startWithWindows === 'boolean') {
      this.settings.startWithWindows = patch.startWithWindows;
    }
    if (typeof patch.recordAudio === 'boolean') {
      this.settings.recordAudio = patch.recordAudio;
    }
    if (typeof patch.vcamHardwareDecode === 'boolean') {
      this.settings.vcamHardwareDecode = patch.vcamHardwareDecode;
    }
    if (typeof patch.hotkeysEnabled === 'boolean') {
      this.settings.hotkeysEnabled = patch.hotkeysEnabled;
    }
    if (patch.lastDevice !== undefined) {
      this.settings.lastDevice = this.sanitizeLastDevice(patch.lastDevice);
    }
    if (patch.trustedFingerprints && typeof patch.trustedFingerprints === 'object') {
      const nextTrusted: Record<string, string> = {};
      for (const [k, v] of Object.entries(patch.trustedFingerprints)) {
        if (typeof v === 'string' && v.length >= 16) {
          nextTrusted[k] = v.toUpperCase();
        }
      }
      this.settings.trustedFingerprints = nextTrusted;
    }
    this.save();
    return this.get();
  }

  setLastDevice(dev: SavedDeviceInfo | null): AppSettings {
    this.settings.lastDevice = this.sanitizeLastDevice(dev);
    this.save();
    return this.get();
  }

  getTrustedFingerprint(deviceKey: string): string | undefined {
    return this.settings.trustedFingerprints[deviceKey];
  }

  trustFingerprint(deviceKey: string, fingerprintSha256: string) {
    if (!deviceKey || !fingerprintSha256) return;
    this.settings.trustedFingerprints[deviceKey] = fingerprintSha256.replace(/:/g, '').toUpperCase();
    this.save();
  }
}
