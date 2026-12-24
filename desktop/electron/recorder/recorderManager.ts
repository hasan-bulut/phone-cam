import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { ErrorCode, RecordingStatus } from '../sharedTypes';
import { ToolManager } from '../tools/toolManager';

export interface StartRecordingOptions {
  fps: number;
  codec: 'h264' | 'hevc';
  includeAudio?: boolean;
  audioChannels?: number;
}

function adaptPcmChannels(data: Buffer, inChannels: number, outChannels: number): Buffer {
  if (inChannels === outChannels) return data;
  if (inChannels === 1 && outChannels === 2) {
    const samples = Math.floor(data.length / 2);
    const out = Buffer.allocUnsafe(samples * 4);
    for (let i = 0; i < samples; i++) {
      const s = data.readInt16LE(i * 2);
      out.writeInt16LE(s, i * 4);
      out.writeInt16LE(s, i * 4 + 2);
    }
    return out;
  }
  if (inChannels === 2 && outChannels === 1) {
    const frames = Math.floor(data.length / 4);
    const out = Buffer.allocUnsafe(frames * 2);
    for (let i = 0; i < frames; i++) {
      const l = data.readInt16LE(i * 4);
      const r = data.readInt16LE(i * 4 + 2);
      out.writeInt16LE((l + r) >> 1, i * 2);
    }
    return out;
  }
  return data;
}

export class RecorderManager extends EventEmitter {
  private ffmpegProc: ChildProcess | null = null;
  private audioPipeServer: net.Server | null = null;
  private audioPipeSocket: net.Socket | null = null;
  private audioPrimeTimer: NodeJS.Timeout | null = null;
  private audioKeepaliveTimer: NodeJS.Timeout | null = null;
  private lastAudioFeedMs = 0;
  private pendingAudioChunks: Buffer[] = [];
  private pipeSeq = 0;
  private stoppingPromise: Promise<RecordingStatus> | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private startTimeMs = 0;
  private cachedConfigNal: Buffer | null = null;
  private cachedConfigCodec: 'h264' | 'hevc' | null = null;
  private activeCodec: 'h264' | 'hevc' = 'h264';
  private activeIncludeAudio = false;
  private activeAudioChannels = 1;
  private waitingForKeyframe = true;
  private status: RecordingStatus = {
    recording: false,
    durationSec: 0,
    sizeBytes: 0,
    hasAudio: false,
  };

  constructor(private resourcesPath: string, private toolManager?: ToolManager) {
    super();
  }

  private resolveFfmpeg(): string {
    const managed = this.toolManager?.resolveFfmpegPath();
    if (managed) return managed;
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

  async startRecording(opts: StartRecordingOptions): Promise<RecordingStatus> {
    if (this.status.recording) return this.getStatus();

    const outPath = this.buildUniqueMediaPath('PhoneCam', 'mp4');
    this.activeCodec = opts.codec === 'hevc' ? 'hevc' : 'h264';
    const wantAudio = Boolean(opts.includeAudio) && process.platform === 'win32';
    const audioChannels = opts.audioChannels === 2 ? 2 : 1;
    this.activeIncludeAudio = wantAudio;
    this.activeAudioChannels = audioChannels;
    this.pendingAudioChunks = [];
    this.lastAudioFeedMs = 0;

    let audioPipeName: string | null = null;
    if (wantAudio) {
      audioPipeName = `\\\\.\\pipe\\phonecam-rec-audio-${process.pid}-${++this.pipeSeq}`;
      try {
        await this.openAudioPipeServer(audioPipeName);
      } catch (err) {
        console.warn('[Recorder] Audio named pipe failed, falling back to video-only:', err);
        this.closeAudioPipe();
        audioPipeName = null;
        this.activeIncludeAudio = false;
      }
    }

    // Zero-copy video remux (+ optional 48 kHz PCM -> AAC 192 kbps audio over Windows Named Pipe)
    const args: string[] = audioPipeName
      ? [
          '-hide_banner',
          '-loglevel', 'error',
          '-use_wallclock_as_timestamps', '1',
          '-f', this.activeCodec,
          '-i', 'pipe:0',
          '-thread_queue_size', '512',
          '-use_wallclock_as_timestamps', '1',
          '-f', 's16le',
          '-ar', '48000',
          '-ac', String(audioChannels),
          '-i', audioPipeName,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
          '-y',
          outPath,
        ]
      : [
          '-hide_banner',
          '-loglevel', 'error',
          '-r', String(Math.max(15, opts.fps)),
          '-f', this.activeCodec,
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
          const errorCode: ErrorCode = code === 'ENOENT' ? 'ERR_FFMPEG_MISSING' : 'ERR_FFMPEG_MISSING';
          const msg =
            code === 'ENOENT'
              ? 'FFmpeg bulunamadı. MP4 kayıt için ffmpeg.exe dosyasını kurun.'
              : `FFmpeg başlatılamadı: ${err.message}`;
          this.cleanupState(msg, errorCode);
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
        hasAudio: Boolean(audioPipeName),
        errorCode: undefined,
        error: undefined,
      };

      if (audioPipeName) {
        // If phone mic is temporarily silent/muted mid-recording, feed 20ms silence keepalive
        // so FFmpeg's dual-input muxer never blocks waiting for audio timestamps.
        const silenceChunk = Buffer.alloc(960 * 2 * audioChannels);
        this.audioKeepaliveTimer = setInterval(() => {
          if (!this.status.recording || this.waitingForKeyframe) return;
          if (!this.audioPipeSocket || !this.audioPipeSocket.writable) return;
          if (Date.now() - this.lastAudioFeedMs > 120) {
            try {
              this.audioPipeSocket.write(silenceChunk);
            } catch {
              // ignore
            }
          }
        }, 40);
      }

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
      this.closeAudioPipe();
      this.status = {
        recording: false,
        durationSec: 0,
        sizeBytes: 0,
        hasAudio: false,
        errorCode: 'ERR_FFMPEG_MISSING',
        error: err instanceof Error ? err.message : String(err),
      };
      this.emit('status', this.getStatus());
    }

    return this.getStatus();
  }

  private openAudioPipeServer(pipeName: string): Promise<void> {
    this.closeAudioPipe();
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        if (this.audioPipeSocket) {
          socket.destroy();
          return;
        }
        this.audioPipeSocket = socket;
        socket.on('error', () => {});

        // Flush any buffered initial PCM chunks immediately once FFmpeg opens the audio pipe
        if (this.pendingAudioChunks.length > 0) {
          for (const chunk of this.pendingAudioChunks) {
            try {
              socket.write(chunk);
            } catch {
              break;
            }
          }
          this.pendingAudioChunks = [];
          this.lastAudioFeedMs = Date.now();
        } else {
          // Prime pipe with 20ms silence if no mic chunk arrived within 150ms so FFmpeg probe never stalls
          this.audioPrimeTimer = setTimeout(() => {
            if (this.audioPipeSocket === socket && socket.writable && this.lastAudioFeedMs === 0) {
              try {
                socket.write(Buffer.alloc(960 * 2 * this.activeAudioChannels));
                this.lastAudioFeedMs = Date.now();
              } catch {
                // ignore
              }
            }
          }, 150);
        }
      });

      this.audioPipeServer = server;
      server.once('error', (err) => reject(err));
      server.listen(pipeName, () => {
        server.on('error', () => {});
        resolve();
      });
    });
  }

  private closeAudioPipe() {
    if (this.audioPrimeTimer) {
      clearTimeout(this.audioPrimeTimer);
      this.audioPrimeTimer = null;
    }
    if (this.audioKeepaliveTimer) {
      clearInterval(this.audioKeepaliveTimer);
      this.audioKeepaliveTimer = null;
    }
    if (this.audioPipeSocket) {
      try {
        this.audioPipeSocket.end();
      } catch {
        // ignore
      }
      this.audioPipeSocket = null;
    }
    if (this.audioPipeServer) {
      try {
        this.audioPipeServer.close();
      } catch {
        // ignore
      }
      this.audioPipeServer = null;
    }
    this.pendingAudioChunks = [];
  }

  feedAudioPacket(flags: number, data: Buffer) {
    if (!this.status.recording || !this.activeIncludeAudio) return;
    if (this.waitingForKeyframe) return;

    const inChannels = (flags & 0x01) !== 0 ? 2 : 1;
    const pcm = adaptPcmChannels(data, inChannels, this.activeAudioChannels);

    if (this.audioPipeSocket && this.audioPipeSocket.writable) {
      this.lastAudioFeedMs = Date.now();
      if (this.audioPipeSocket.writableLength > 512 * 1024) return;
      try {
        this.audioPipeSocket.write(pcm);
      } catch {
        // ignore
      }
    } else if (this.pendingAudioChunks.length < 30) {
      this.pendingAudioChunks.push(Buffer.from(pcm));
    }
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
      }, 3000);

      proc.once('exit', () => {
        clearTimeout(timeout);
        done();
      });

      if (this.audioKeepaliveTimer) {
        clearInterval(this.audioKeepaliveTimer);
        this.audioKeepaliveTimer = null;
      }

      try {
        this.audioPipeSocket?.end();
      } catch {
        // ignore
      }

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

  private cleanupState(errorMessage?: string, errorCode?: ErrorCode) {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    this.closeAudioPipe();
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
      hasAudio: this.status.hasAudio,
      errorCode,
      error: errorMessage,
    };
    this.emit('status', this.getStatus());
  }
}
