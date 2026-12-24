import crypto from 'crypto';
import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import { ErrorCode, ToolDownloadProgress, ToolItemStatus, ToolsStatus } from '../sharedTypes';
import { TOOL_MANIFEST, ToolManifestEntry } from './toolManifest';
import { extractAllowlistedFilesFromZip } from './zipExtractor';

const MAX_REDIRECTS = 8;

export class ToolManager extends EventEmitter {
  private readonly managedBinDir: string;
  private downloading: 'adb' | 'ffmpeg' | null = null;
  private cachedStatus: ToolsStatus | null = null;

  constructor(private readonly resourcesPath: string, userDataDir: string) {
    super();
    this.managedBinDir = path.join(userDataDir, 'bin');
  }

  getManagedBinDir(): string {
    return this.managedBinDir;
  }

  resolveAdbPath(): string | null {
    const candidates = [
      path.join(this.resourcesPath, 'bin', 'adb.exe'),
      path.join(this.managedBinDir, 'adb.exe'),
      path.join(process.cwd(), 'bin', 'adb.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
      path.join(process.env.ANDROID_HOME || '', 'platform-tools', 'adb.exe'),
      path.join(process.env.ANDROID_SDK_ROOT || '', 'platform-tools', 'adb.exe'),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return null;
  }

  resolveFfmpegPath(): string | null {
    const candidates = [
      path.join(this.resourcesPath, 'bin', 'ffmpeg.exe'),
      path.join(this.managedBinDir, 'ffmpeg.exe'),
      path.resolve(__dirname, '..', '..', '..', 'native', 'vcam-bridge', 'bin', 'ffmpeg.exe'),
      path.resolve(process.cwd(), '..', 'native', 'vcam-bridge', 'bin', 'ffmpeg.exe'),
      path.resolve(process.cwd(), 'bin', 'ffmpeg.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      'C:\\msys64\\ucrt64\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return null;
  }

  private execProbe(bin: string, args: string[], timeout = 3500): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        execFile(bin, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
          if (err) {
            resolve(null);
          } else {
            resolve((stdout || stderr || '').trim());
          }
        });
      } catch {
        resolve(null);
      }
    });
  }

  private resolveFromPath(exeName: string): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        execFile('where', [exeName], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          const first = stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0 && fs.existsSync(l));
          resolve(first || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async inspectTool(tool: 'adb' | 'ffmpeg'): Promise<ToolItemStatus> {
    let resolved = tool === 'adb' ? this.resolveAdbPath() : this.resolveFfmpegPath();
    if (!resolved) {
      resolved = await this.resolveFromPath(`${tool}.exe`);
    }

    if (!resolved) {
      return {
        name: tool,
        installed: false,
        managed: false,
        path: null,
      };
    }

    const managed = path.resolve(resolved).toLowerCase().startsWith(path.resolve(this.managedBinDir).toLowerCase());

    if (tool === 'adb') {
      const verOut = await this.execProbe(resolved, ['version']);
      const firstLine = verOut?.split(/\r?\n/)[0]?.trim();
      return {
        name: 'adb',
        installed: Boolean(verOut),
        managed,
        path: resolved,
        version: firstLine || undefined,
      };
    }

    const [verOut, hwOut] = await Promise.all([
      this.execProbe(resolved, ['-version']),
      this.execProbe(resolved, ['-hide_banner', '-hwaccels']),
    ]);
    const firstLine = verOut?.split(/\r?\n/)[0]?.trim();
    const hwAccels = hwOut
      ? hwOut
          .split(/\r?\n/)
          .map((l) => l.trim().toLowerCase())
          .filter((l) => l.length > 0 && !l.startsWith('hardware acceleration'))
      : [];

    return {
      name: 'ffmpeg',
      installed: Boolean(verOut),
      managed,
      path: resolved,
      version: firstLine || undefined,
      hwAccels,
    };
  }

  async getStatus(forceRefresh = false): Promise<ToolsStatus> {
    if (this.cachedStatus && !forceRefresh) {
      return { ...this.cachedStatus, downloading: this.downloading };
    }
    const [adb, ffmpeg] = await Promise.all([this.inspectTool('adb'), this.inspectTool('ffmpeg')]);
    this.cachedStatus = {
      adb,
      ffmpeg,
      downloading: this.downloading,
    };
    return { ...this.cachedStatus };
  }

  async downloadTool(tool: 'adb' | 'ffmpeg'): Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string; status: ToolsStatus }> {
    if (this.downloading) {
      return {
        ok: false,
        errorCode: 'ERR_TOOL_DOWNLOAD_FAILED',
        error: `Another download is already running (${this.downloading}).`,
        status: await this.getStatus(),
      };
    }

    const entry = TOOL_MANIFEST[tool];
    this.downloading = tool;
    this.emit('status', await this.getStatus());

    const tmpZip = path.join(os.tmpdir(), `phonecam-${tool}-${Date.now()}.zip`);
    try {
      await this.downloadWithMirrors(entry, tmpZip);

      this.emitProgress({ tool, stage: 'verifying', percent: 92 });
      const actualSha = await this.computeFileSha256(tmpZip);
      if (actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
        throw Object.assign(
          new Error(`SHA-256 mismatch for ${tool} (expected ${entry.sha256.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`),
          { errorCode: 'ERR_TOOL_CHECKSUM_MISMATCH' as ErrorCode }
        );
      }

      this.emitProgress({ tool, stage: 'extracting', percent: 96 });
      const { extracted } = extractAllowlistedFilesFromZip(tmpZip, this.managedBinDir, entry.extractFiles);
      const primaryPath = path.join(this.managedBinDir, entry.primaryBinary);
      if (extracted.length === 0 || !fs.existsSync(primaryPath)) {
        throw new Error(`Archive did not contain ${entry.primaryBinary}`);
      }

      this.downloading = null;
      const fresh = await this.getStatus(true);
      this.emitProgress({ tool, stage: 'done', percent: 100 });
      this.emit('status', fresh);
      return { ok: true, status: fresh };
    } catch (err) {
      this.downloading = null;
      const errorCode: ErrorCode =
        (err as { errorCode?: ErrorCode })?.errorCode || 'ERR_TOOL_DOWNLOAD_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      this.emitProgress({ tool, stage: 'error', percent: 0, errorCode, error: message });
      const fresh = await this.getStatus(true);
      this.emit('status', fresh);
      return { ok: false, errorCode, error: message, status: fresh };
    } finally {
      try {
        if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
      } catch {
        // ignore
      }
    }
  }

  private emitProgress(progress: ToolDownloadProgress) {
    this.emit('progress', progress);
  }

  private async downloadWithMirrors(entry: ToolManifestEntry, destPath: string): Promise<void> {
    let lastError: Error | null = null;
    for (const url of entry.urls) {
      try {
        await this.downloadSingleUrl(entry.name, url, destPath, 0);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError || new Error(`Failed to download ${entry.name}`);
  }

  private downloadSingleUrl(
    tool: 'adb' | 'ffmpeg',
    url: string,
    destPath: string,
    redirectDepth: number
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (redirectDepth > MAX_REDIRECTS) {
        reject(new Error('Too many HTTP redirects'));
        return;
      }
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        reject(new Error(`Unsupported URL protocol: ${parsed.protocol}`));
        return;
      }
      const mod = parsed.protocol === 'https:' ? https : http;
      const req = mod.get(
        url,
        {
          headers: { 'User-Agent': 'PhoneCam-Desktop/1.0' },
          timeout: 30000,
        },
        (res) => {
          const code = res.statusCode || 0;
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            const nextUrl = new URL(res.headers.location, url).toString();
            void this.downloadSingleUrl(tool, nextUrl, destPath, redirectDepth + 1).then(resolve, reject);
            return;
          }
          if (code !== 200) {
            res.resume();
            reject(new Error(`HTTP ${code} while downloading ${tool}`));
            return;
          }

          const totalBytes = Number(res.headers['content-length'] || 0);
          let downloadedBytes = 0;
          let lastEmitMs = 0;

          const out = fs.createWriteStream(destPath);
          res.on('data', (chunk: Buffer) => {
            downloadedBytes += chunk.length;
            const now = Date.now();
            if (now - lastEmitMs >= 150) {
              lastEmitMs = now;
              const pct = totalBytes > 0 ? Math.min(90, Math.round((downloadedBytes / totalBytes) * 90)) : 30;
              this.emitProgress({
                tool,
                stage: 'downloading',
                percent: pct,
                downloadedBytes,
                totalBytes: totalBytes || undefined,
              });
            }
          });

          out.on('finish', () => {
            out.close((closeErr) => {
              if (closeErr) reject(closeErr);
              else resolve();
            });
          });
          out.on('error', (err) => {
            res.destroy();
            reject(err);
          });
          res.on('error', (err) => {
            out.destroy();
            reject(err);
          });
          res.pipe(out);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Download timed out'));
      });
      req.on('error', reject);
    });
  }

  private computeFileSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }
}
