import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { RecordingStatus } from '../sharedTypes';

export class RecorderManager extends EventEmitter {
  private ffmpegProc: ChildProcess | null = null;
  private stoppingPromise: Promise<RecordingStatus> | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private startTimeMs = 0;
  private cachedConfigNal: Buffer | null = null;
  private cachedConfigCodec: 'h264' | 'hevc' | null = null;
  private activeCodec: 'h264' | 'hevc' = 'h264';
  private waitingForKeyframe = true;
  private status: RecordingStatus = {
    recording: false,
    durationSec: 0,
    sizeBytes: 0,
  };

  constructor(private resourcesPath: string) {
    super();
  }

  private resolveFfmpeg(): string {
    const candidates = [
      path.join(this.resourcesPath, 'bin', 'ffmpeg.exe'),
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
    return 'ffmpeg';
  }

  private buildUniqueMediaPath(prefix: string, ext: string): string {
    const dir = this.getOutputDir();
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const pad3 = (n: number) => String(n).padStart(3, '0');
    const stamp =
      `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}_` +
      `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}-${pad3(now.getMilliseconds())}`;
    let candidate = path.join(dir, `${prefix}_${stamp}.${ext}`);
    let suffix = 1;
    while (fs.existsSync(candidate)) {
      candidate = path.join(dir, `${prefix}_${stamp}_${suffix++}.${ext}`);
    }
    return candidate;
  }

  getOutputDir(): string {
    const dir = path.join(os.homedir(), 'Videos', 'PhoneCam');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getStatus(): RecordingStatus {
    return { ...this.status };
  }

  resetStreamState() {
    this.cachedConfigNal = null;
    this.cachedConfigCodec = null;
    this.waitingForKeyframe = true;
  }

  startRecording(opts: { fps: number; codec: 'h264' | 'hevc' }): RecordingStatus {
    if (this.status.recording) return this.getStatus();

    const outPath = this.buildUniqueMediaPath('PhoneCam', 'mp4');
    this.activeCodec = opts.codec === 'hevc' ? 'hevc' : 'h264';

    // Zero-copy remux: direct H.264/HEVC stream into fragmented MP4 (safe even if power lost!)
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-r', String(Math.max(15, opts.fps)),
      '-f', opts.codec === 'hevc' ? 'hevc' : 'h264',
      '-i', 'pipe:0',
      '-c:v', 'copy',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-y',
      outPath,
    ];

    try {
      const proc = spawn(this.resolveFfmpeg(), args, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });

      proc.stdin?.on('error', () => {});

      proc.on('error', (err) => {
        if (this.ffmpegProc === proc) {
          const code = (err as NodeJS.ErrnoException).code;
          this.status.error =
            code === 'ENOENT'
              ? 'FFmpeg bulunamadı. MP4 kayıt için ffmpeg.exe dosyasını PATH veya bin/ klasörüne ekleyin.'
              : `FFmpeg başlatılamadı: ${err.message}`;
          this.cleanupState(this.status.error);
        }
      });

      proc.stderr?.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) console.warn('[Recorder FFmpeg]', msg);
      });

      proc.on('exit', () => {
        if (this.ffmpegProc === proc) {
          this.cleanupState();
        }
      });

      this.ffmpegProc = proc;
      this.waitingForKeyframe = true;
      this.startTimeMs = Date.now();
      this.status = {
        recording: true,
        filePath: outPath,
        durationSec: 0,
        sizeBytes: 0,
        error: undefined,
      };

      this.statusTimer = setInterval(() => {
        if (!this.status.recording) return;
        let sizeBytes = 0;
        try {
          if (this.status.filePath && fs.existsSync(this.status.filePath)) {
            sizeBytes = fs.statSync(this.status.filePath).size;
          }
        } catch {
          // ignore
        }
        this.status = {
          ...this.status,
          durationSec: Math.floor((Date.now() - this.startTimeMs) / 1000),
          sizeBytes,
        };
        this.emit('status', this.getStatus());
      }, 500);

      this.emit('status', this.getStatus());
    } catch (err) {
      this.status = {
        recording: false,
        durationSec: 0,
        sizeBytes: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      this.emit('status', this.getStatus());
    }

    return this.getStatus();
  }

  feedVideoPacket(flags: number, data: Buffer) {
    const isConfig = (flags & 0x01) !== 0;
    const isKey = (flags & 0x02) !== 0;
    const packetCodec: 'h264' | 'hevc' = (flags & 0x04) !== 0 ? 'hevc' : 'h264';

    if (isConfig) {
      this.cachedConfigNal = Buffer.from(data);
      this.cachedConfigCodec = packetCodec;
    } else if (this.cachedConfigCodec && this.cachedConfigCodec !== packetCodec) {
      this.cachedConfigNal = null;
      this.cachedConfigCodec = null;
    }

    if (!this.status.recording || !this.ffmpegProc?.stdin?.writable) return;

    if (packetCodec !== this.activeCodec) {
      // Codec changed mid-recording; finalize current MP4 cleanly rather than corrupting the stream
      void this.stopRecording();
      return;
    }

    if (this.waitingForKeyframe) {
      if (isConfig) {
        // Already cached above; written once right before the first IDR keyframe
        return;
      }
      if (!isKey) return;
      try {
        if (this.cachedConfigNal && this.cachedConfigCodec === this.activeCodec) {
          this.ffmpegProc.stdin.write(this.cachedConfigNal);
        }
        this.ffmpegProc.stdin.write(data);
        this.waitingForKeyframe = false;
      } catch {
        // ignore
      }
      return;
    }

    try {
      this.ffmpegProc.stdin.write(data);
    } catch {
      // ignore
    }
  }

  stopRecording(): Promise<RecordingStatus> {
    if (this.stoppingPromise) return this.stoppingPromise;
    const proc = this.ffmpegProc;
    if (!proc) {
      this.cleanupState();
      return Promise.resolve(this.getStatus());
    }

    this.stoppingPromise = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.stoppingPromise = null;
        this.cleanupState();
        resolve(this.getStatus());
      };

      const timeout = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill();
        } catch {
          // ignore
        }
        done();
      }, 2500);

      proc.once('exit', () => {
        clearTimeout(timeout);
        done();
      });

      try {
        proc.stdin?.end();
      } catch {
        clearTimeout(timeout);
        done();
      }
    });
    return this.stoppingPromise;
  }

  saveSnapshotPng(dataUrl: string): string {
    const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl || '');
    if (!match || !match[1]) {
      throw new Error('Geçersiz görüntü verisi.');
    }
    const buf = Buffer.from(match[1], 'base64');
    if (buf.length === 0) {
      throw new Error('Boş görüntü verisi.');
    }
    const outPath = this.buildUniqueMediaPath('PhoneCam_Photo', 'png');
    fs.writeFileSync(outPath, buf);
    return outPath;
  }

  private cleanupState(errorMessage?: string) {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    this.ffmpegProc = null;
    this.waitingForKeyframe = true;
    const finalPath = this.status.filePath;
    let finalSize = this.status.sizeBytes;
    try {
      if (finalPath && fs.existsSync(finalPath)) {
        finalSize = fs.statSync(finalPath).size;
        if (finalSize === 0) {
          fs.unlinkSync(finalPath);
        }
      }
    } catch {
      // ignore
    }
    this.status = {
      recording: false,
      filePath: finalSize > 0 ? finalPath : undefined,
      durationSec: this.status.durationSec,
      sizeBytes: finalSize,
      error: errorMessage,
    };
    this.emit('status', this.getStatus());
  }
}
