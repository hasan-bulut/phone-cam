import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { DiscoveredDevice } from '../sharedTypes';
import { ToolManager } from '../tools/toolManager';

export class AdbManager extends EventEmitter {
  private adbPath: string | null = null;
  private adbAvailable = true;
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private devices: DiscoveredDevice[] = [];
  private forwardedPorts = new Map<string, number>();
  private nextLocalPort = 19876;

  constructor(private resourcesPath: string, private toolManager?: ToolManager) {
    super();
    this.adbPath = this.resolveAdbPath();
  }

  refreshBinaryPath() {
    this.adbPath = this.resolveAdbPath();
  }

  isAdbAvailable(): boolean {
    return this.adbAvailable;
  }

  private resolveAdbPath(): string | null {
    const managed = this.toolManager?.resolveAdbPath();
    if (managed) return managed;
    const candidates: string[] = [
      path.join(this.resourcesPath, 'bin', 'adb.exe'),
      path.join(process.cwd(), 'bin', 'adb.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
      path.join(process.env.ANDROID_HOME || '', 'platform-tools', 'adb.exe'),
      path.join(process.env.ANDROID_SDK_ROOT || '', 'platform-tools', 'adb.exe'),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    // Fallback to PATH lookup
    return 'adb';
  }

  getAdbPath(): string | null {
    return this.adbPath;
  }

  startPolling(intervalMs = 2500) {
    this.stopPolling();
    this.pollNow();
    this.pollTimer = setInterval(() => this.pollNow(), intervalMs);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getDevices(): DiscoveredDevice[] {
    return this.devices;
  }

  private execAdb(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.adbPath) {
        reject(new Error('ADB binary not found'));
        return;
      }
      execFile(this.adbPath, args, { windowsHide: true, timeout: 5000 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
        } else {
          resolve(stdout);
        }
      });
    });
  }

  async pollNow(): Promise<DiscoveredDevice[]> {
    if (this.isPolling) return this.devices;
    this.isPolling = true;
    try {
      const out = await this.execAdb(['devices', '-l']);
      this.adbAvailable = true;
      const parsed: DiscoveredDevice[] = [];
      const lines = out.split(/\r?\n/);

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;

        const serial = parts[0];
        const statusRaw = parts[1];
        const usbStatus: 'device' | 'unauthorized' | 'offline' =
          statusRaw === 'device' ? 'device' : statusRaw === 'unauthorized' ? 'unauthorized' : 'offline';

        const modelMatch = line.match(/model:([^\s]+)/);
        const deviceMatch = line.match(/device:([^\s]+)/);
        const friendlyModel = (modelMatch?.[1] || deviceMatch?.[1] || serial).replace(/_/g, ' ');

        parsed.push({
          id: `usb:${serial}`,
          name: friendlyModel,
          transport: 'usb',
          serial,
          usbStatus,
        });
      }

      const changed = JSON.stringify(parsed) !== JSON.stringify(this.devices);
      this.devices = parsed;
      if (changed) {
        this.emit('devices', parsed);
      }
      return parsed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ENOENT|not found|not recognized/i.test(msg)) {
        this.adbAvailable = false;
      }
      if (this.devices.length > 0) {
        this.devices = [];
        this.emit('devices', []);
      }
      return [];
    } finally {
      this.isPolling = false;
    }
  }

  async forwardPort(serial: string, remotePort = 9876): Promise<number> {
    const existing = this.forwardedPorts.get(serial);
    const localPort = existing || this.nextLocalPort++;
    await this.execAdb(['-s', serial, 'forward', `tcp:${localPort}`, `tcp:${remotePort}`]);
    this.forwardedPorts.set(serial, localPort);
    return localPort;
  }

  async removeAllForwards(): Promise<void> {
    for (const [serial, localPort] of this.forwardedPorts.entries()) {
      try {
        await this.execAdb(['-s', serial, 'forward', '--remove', `tcp:${localPort}`]);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.forwardedPorts.clear();
  }
}
