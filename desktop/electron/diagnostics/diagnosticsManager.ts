import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DiagnosticsReport, VirtualCamStatus } from '../sharedTypes';
import { ToolManager } from '../tools/toolManager';

const MAX_LOG_LINES = 500;

function redactSecrets(line: string): string {
  return line
    .replace(/(pin["']?\s*[:=]\s*["']?)\d{4,8}(["']?)/gi, '$1******$2')
    .replace(/(token["']?\s*[:=]\s*["']?)[a-f0-9]{6,64}(["']?)/gi, '$1<redacted>$2');
}

export class DiagnosticsManager {
  private readonly logBuffer: string[] = [];

  constructor(
    private readonly appVersion: string,
    private readonly toolManager: ToolManager,
    private readonly getDriverStatus: () => Promise<VirtualCamStatus>,
    private readonly getOutputDir: () => string
  ) {}

  log(scope: string, message: string) {
    const stamp = new Date().toISOString();
    const clean = redactSecrets(String(message || '').replace(/\r?\n/g, ' ').trim());
    if (!clean) return;
    this.logBuffer.push(`[${stamp}] [${scope}] ${clean}`);
    if (this.logBuffer.length > MAX_LOG_LINES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_LINES);
    }
  }

  getRecentLogs(): string[] {
    return [...this.logBuffer];
  }

  private execQuery(cmd: string, args: string[], timeout = 3000): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        execFile(cmd, args, { windowsHide: true, timeout }, (err, stdout) => {
          resolve(err ? null : (stdout || '').trim());
        });
      } catch {
        resolve(null);
      }
    });
  }

  private async checkFrameServerRunning(): Promise<boolean | null> {
    if (process.platform !== 'win32') return null;
    const out = await this.execQuery('sc', ['query', 'FrameServer']);
    if (!out) return null;
    if (/RUNNING/i.test(out)) return true;
    if (/STOPPED|PAUSED/i.test(out)) return false;
    return null;
  }

  private async checkFirewallRule(): Promise<boolean | null> {
    if (process.platform !== 'win32') return null;
    const out = await this.execQuery('netsh', [
      'advfirewall',
      'firewall',
      'show',
      'rule',
      'name=PhoneCam QR Pairing',
    ]);
    return out !== null && /PhoneCam QR Pairing/i.test(out);
  }

  private listLanIps(): string[] {
    const ips: string[] = [];
    const ifaces = os.networkInterfaces();
    for (const addrs of Object.values(ifaces)) {
      if (!addrs) continue;
      for (const info of addrs) {
        if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
          ips.push(info.address);
        }
      }
    }
    return Array.from(new Set(ips));
  }

  async runReport(): Promise<DiagnosticsReport> {
    const [tools, driver, frameServerRunning, firewallRulePresent] = await Promise.all([
      this.toolManager.getStatus(true),
      this.getDriverStatus(),
      this.checkFrameServerRunning(),
      this.checkFirewallRule(),
    ]);

    return {
      timestamp: new Date().toISOString(),
      appVersion: this.appVersion,
      osPlatform: process.platform,
      osRelease: os.release(),
      adb: tools.adb,
      ffmpeg: tools.ffmpeg,
      driver,
      frameServerRunning,
      firewallRulePresent,
      lanIps: this.listLanIps(),
      recentLogs: this.getRecentLogs(),
    };
  }

  async exportSupportLog(): Promise<string> {
    const report = await this.runReport();
    const outDir = this.getOutputDir();
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = path.join(outDir, `PhoneCam_Diagnostics_${stamp}.txt`);
    const lines = [
      '=== PhoneCam Diagnostics Report ===',
      `Generated: ${report.timestamp}`,
      `App Version: ${report.appVersion}`,
      `OS: ${report.osPlatform} ${report.osRelease}`,
      '',
      '--- Tools ---',
      `ADB: installed=${report.adb.installed} managed=${report.adb.managed} path=${report.adb.path || 'none'} version=${report.adb.version || 'n/a'}`,
      `FFmpeg: installed=${report.ffmpeg.installed} managed=${report.ffmpeg.managed} path=${report.ffmpeg.path || 'none'} version=${report.ffmpeg.version || 'n/a'}`,
      `FFmpeg HWAccels: ${(report.ffmpeg.hwAccels || []).join(', ') || 'none'}`,
      '',
      '--- Virtual Camera Driver ---',
      `Driver Installed: ${report.driver.driverInstalled}`,
      `Win11 MF FrameServer Driver: ${Boolean(report.driver.mfCameraInstalled)}`,
      `DirectShow 32-bit Driver: ${Boolean(report.driver.driver32Installed)}`,
      `Driver Needs Update: ${Boolean(report.driver.driverNeedsUpdate)}`,
      `Windows FrameServer Service Running: ${String(report.frameServerRunning)}`,
      `Firewall QR Pairing Rule Present: ${String(report.firewallRulePresent)}`,
      '',
      '--- Network ---',
      `LAN IPv4 Addresses: ${report.lanIps.join(', ') || 'none'}`,
      '',
      '--- Recent Logs (Redacted) ---',
      ...(report.recentLogs.length > 0 ? report.recentLogs : ['(no logs recorded)']),
      '',
    ];
    fs.writeFileSync(outPath, lines.join('\r\n'), 'utf8');
    return outPath;
  }
}
