import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { RecordingStatus } from '../sharedTypes';

export class RecorderManager extends EventEmitter {
  private ffmpegProc: ChildProcess | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private startTimeMs = 0;
  private cachedConfigNal: Buffer | null = null;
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
      path.resolve(process.cwd(), 'bin', 'ffmpeg.exe'),
      'C:\\msys64\\ucrt64\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'ffmpeg';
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
    this.waitingForKeyframe = true;
  }

  startRecording(opts: { fps: number; codec: 'h264' | 'hevc' }): RecordingStatus {
    if (this.status.recording) return this.getStatus();

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(this.getOutputDir(), `PhoneCam_${stamp}.mp4`);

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
          this.status.error = `FFmpeg başlatılamadı: ${err.message}`;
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

    if (isConfig) {
      this.cachedConfigNal = Buffer.from(data);
    }

    if (!this.status.recording || !this.ffmpegProc?.stdin?.writable) return;

    if (this.waitingForKeyframe) {
      if (isConfig) {
        // Already cached above; written once right before the first IDR keyframe
        return;
      }
      if (!isKey) return;
      try {
        if (this.cachedConfigNal) {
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
    return new Promise((resolve) => {
      const proc = this.ffmpegProc;
      if (!proc) {
        this.cleanupState();
        resolve(this.getStatus());
        return;
      }

      const done = () => {
        this.cleanupState();
        resolve(this.getStatus());
      };

      const timeout = setTimeout(() => {
        try {
          proc.kill();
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
  }

  saveSnapshotPng(dataUrl: string): string {
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(this.getOutputDir(), `PhoneCam_Photo_${stamp}.png`);
    fs.writeFileSync(outPath, Buffer.from(base64, 'base64'));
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
      }
    } catch {
      // ignore
    }
    this.status = {
      recording: false,
      filePath: finalPath,
      durationSec: this.status.durationSec,
      sizeBytes: finalSize,
      error: errorMessage,
    };
    this.emit('status', this.getStatus());
  }
}
