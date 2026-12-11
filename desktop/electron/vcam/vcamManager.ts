import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { VirtualCamStatus } from '../sharedTypes';

export class VirtualCamManager extends EventEmitter {
  private ffmpegProc: ChildProcess | null = null;
  private bridgeProc: ChildProcess | null = null;
  private status: VirtualCamStatus = {
    active: false,
    backend: 'none',
    availableBackends: [],
    width: 1920,
    height: 1080,
    fps: 30,
  };
  private cachedConfigNal: Buffer | null = null;
  private waitingForKeyframe = true;
  private activeCodec: 'h264' | 'hevc' = 'h264';

  constructor(private resourcesPath: string) {
    super();
    this.detectAvailableBackends();
  }

  private resolveBinary(name: string, extraCandidates: string[] = []): string | null {
    const candidates = [
      path.join(this.resourcesPath, 'bin', name),
      path.resolve(__dirname, '..', '..', '..', 'native', 'vcam-bridge', 'bin', name),
      path.resolve(process.cwd(), '..', 'native', 'vcam-bridge', 'bin', name),
      path.resolve(process.cwd(), 'bin', name),
      ...extraCandidates,
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return null;
  }

  private resolveFfmpeg(): string {
    const found = this.resolveBinary('ffmpeg.exe', [
      'C:\\msys64\\ucrt64\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ]);
    return found || 'ffmpeg';
  }

  private resolveBridge(): string | null {
    return this.resolveBinary('vcam-bridge.exe');
  }

  detectAvailableBackends(): Array<'obs' | 'unity'> {
    const available: Array<'obs' | 'unity'> = [];
    const obsDllCandidates = [
      'C:\\Program Files\\obs-studio\\data\\obs-plugins\\win-dshow\\obs-virtualcam-module64.dll',
      'C:\\Program Files\\obs-studio\\bin\\64bit\\obs-virtualcam-module64.dll',
      'C:\\Program Files (x86)\\obs-studio\\data\\obs-plugins\\win-dshow\\obs-virtualcam-module64.dll',
    ];
    if (obsDllCandidates.some((p) => fs.existsSync(p))) {
      available.push('obs');
    }

    // Check UnityCapture registration in Windows registry (best-effort synchronous check fallback)
    const unityDllCandidates = [
      path.join(this.resourcesPath, 'bin', 'UnityCaptureFilter64.dll'),
      path.resolve(process.cwd(), '..', 'native', 'vcam-bridge', 'bin', 'UnityCaptureFilter64.dll'),
    ];
    if (unityDllCandidates.some((p) => fs.existsSync(p))) {
      available.push('unity');
    }

    // Also asynchronously probe DirectShow registry for UnityCapture
    execFile(
      'reg',
      ['query', 'HKCR\\CLSID\\{5C2CD55C-92AD-4999-8666-912BD3E70010}'],
      { windowsHide: true, timeout: 2000 },
      (err) => {
        if (!err && !this.status.availableBackends.includes('unity')) {
          this.status.availableBackends = [...this.status.availableBackends, 'unity'];
          this.emit('status', this.getStatus());
        }
      }
    );

    this.status.availableBackends = available;
    return available;
  }

  getStatus(): VirtualCamStatus {
    return { ...this.status };
  }

  start(opts: {
    width: number;
    height: number;
    fps: number;
    codec: 'h264' | 'hevc';
    backend?: 'obs' | 'unity';
    mirrorH?: boolean;
    mirrorV?: boolean;
    rotation?: number;
  }): VirtualCamStatus {
    this.stop();

    const bridgePath = this.resolveBridge();
    if (!bridgePath) {
      this.status = {
        ...this.status,
        active: false,
        error: 'vcam-bridge.exe bulunamadı. Lütfen native/vcam-bridge derlemesini yapın.',
      };
      this.emit('status', this.getStatus());
      return this.getStatus();
    }

    const available = this.detectAvailableBackends();
    const chosenBackend: 'obs' | 'unity' =
      opts.backend && available.includes(opts.backend)
        ? opts.backend
        : available[0] || 'obs';

    const width = Math.max(320, opts.width - (opts.width % 2));
    const height = Math.max(240, opts.height - (opts.height % 2));
    const fps = Math.max(15, Math.min(60, opts.fps));
    this.activeCodec = opts.codec;
    this.waitingForKeyframe = true;

    const pixFmt = chosenBackend === 'obs' ? 'nv12' : 'rgba';
    const filters: string[] = [];
    if (opts.rotation === 90) filters.push('transpose=1');
    else if (opts.rotation === 180) filters.push('transpose=1,transpose=1');
    else if (opts.rotation === 270) filters.push('transpose=2');
    if (opts.mirrorH) filters.push('hflip');
    if (opts.mirrorV) filters.push('vflip');
    filters.push(`scale=${width}:${height}:flags=fast_bilinear`);
    filters.push(`format=${pixFmt}`);

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-f', opts.codec === 'hevc' ? 'hevc' : 'h264',
      '-i', 'pipe:0',
      '-vf', filters.join(','),
      '-f', 'rawvideo',
      '-pix_fmt', pixFmt,
      'pipe:1',
    ];

    const bridgeArgs = [
      '--backend', chosenBackend,
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
    ];

    try {
      const ffmpeg = spawn(this.resolveFfmpeg(), ffmpegArgs, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const bridge = spawn(bridgePath, bridgeArgs, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      ffmpeg.stdout?.pipe(bridge.stdin!);

      ffmpeg.stderr?.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) console.warn('[VCam FFmpeg]', msg);
      });

      bridge.stderr?.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) console.warn('[VCam Bridge]', msg);
      });

      bridge.on('exit', (code) => {
        if (this.bridgeProc === bridge) {
          this.stop();
          if (code && code !== 0) {
            this.status.error = `Sanal kamera köprüsü kapandı (kod ${code})`;
            this.emit('status', this.getStatus());
          }
        }
      });

      ffmpeg.on('error', (err) => {
        this.status.error = `FFmpeg başlatılamadı: ${err.message}`;
        this.stop();
      });

      bridge.on('error', (err) => {
        this.status.error = `Sanal kamera köprüsü başlatılamadı: ${err.message}`;
        this.stop();
      });

      this.ffmpegProc = ffmpeg;
      this.bridgeProc = bridge;
      this.status = {
        ...this.status,
        active: true,
        backend: chosenBackend,
        width,
        height,
        fps,
        error: undefined,
      };

      // Immediately seed config NAL if we already have it
      if (this.cachedConfigNal && this.ffmpegProc.stdin?.writable) {
        this.ffmpegProc.stdin.write(this.cachedConfigNal);
      }

      this.emit('status', this.getStatus());
    } catch (err) {
      this.status = {
        ...this.status,
        active: false,
        error: err instanceof Error ? err.message : String(err),
      };
      this.emit('status', this.getStatus());
    }

    return this.getStatus();
  }

  feedVideoPacket(flags: number, data: Buffer) {
    const isConfig = (flags & 0x01) !== 0;
    const isKey = (flags & 0x02) !== 0;
    const isHevc = (flags & 0x04) !== 0;

    if (isConfig) {
      this.cachedConfigNal = Buffer.from(data);
    }

    if (!this.status.active || !this.ffmpegProc?.stdin?.writable) return;

    // If stream codec switched on phone, restart FFmpeg pipeline transparently
    const packetCodec: 'h264' | 'hevc' = isHevc ? 'hevc' : 'h264';
    if (packetCodec !== this.activeCodec) {
      this.start({
        width: this.status.width,
        height: this.status.height,
        fps: this.status.fps,
        codec: packetCodec,
        backend: this.status.backend === 'none' ? undefined : this.status.backend,
      });
      return;
    }

    if (this.waitingForKeyframe) {
      if (isConfig) {
        this.ffmpegProc.stdin.write(data);
        return;
      }
      if (!isKey) return;
      if (this.cachedConfigNal) {
        this.ffmpegProc.stdin.write(this.cachedConfigNal);
      }
      this.waitingForKeyframe = false;
    }

    // Backpressure protection: skip non-keyframes if decoder pipe is congested
    if (this.ffmpegProc.stdin.writableNeedDrain && !isKey && !isConfig) {
      return;
    }

    try {
      this.ffmpegProc.stdin.write(data);
    } catch {
      // ignore closed pipe
    }
  }

  stop(): VirtualCamStatus {
    const ff = this.ffmpegProc;
    const br = this.bridgeProc;
    this.ffmpegProc = null;
    this.bridgeProc = null;
    this.waitingForKeyframe = true;

    try {
      ff?.stdin?.end();
      ff?.kill();
    } catch {
      // ignore
    }
    try {
      br?.stdin?.end();
      br?.kill();
    } catch {
      // ignore
    }

    this.status = {
      ...this.status,
      active: false,
      backend: 'none',
    };
    this.emit('status', this.getStatus());
    return this.getStatus();
  }
}
