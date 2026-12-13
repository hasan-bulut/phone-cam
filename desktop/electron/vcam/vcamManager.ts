import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { VirtualCamStatus } from '../sharedTypes';

export interface VcamStartOptions {
  width: number;
  height: number;
  fps: number;
  codec: 'h264' | 'hevc';
  backend?: 'phonecam' | 'obs' | 'unity';
  mirrorH?: boolean;
  mirrorV?: boolean;
  rotation?: number;
}

const PHONECAM_CAMERA_CLSID = '{7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9001}';
const UNITY_CAPTURE_CLSID = '{5C2CD55C-92AD-4999-8666-912BD3E70010}';

export class VirtualCamManager extends EventEmitter {
  private bridgeProc: ChildProcess | null = null;
  private audioBridgeProc: ChildProcess | null = null;
  private phonecamDriverFound = false;
  private unityRegistryFound = false;
  private lastBridgeStderr = '';
  private lastTransform: { mirrorH: boolean; mirrorV: boolean; rotation: number } = {
    mirrorH: false,
    mirrorV: false,
    rotation: 0,
  };
  private status: VirtualCamStatus = {
    active: false,
    backend: 'none',
    availableBackends: [],
    phonecamDriverInstalled: false,
    audioBridgeActive: false,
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
      path.resolve(__dirname, '..', '..', '..', 'native', 'phonecam-dshow', 'bin', name),
      path.resolve(process.cwd(), '..', 'native', 'vcam-bridge', 'bin', name),
      path.resolve(process.cwd(), '..', 'native', 'phonecam-dshow', 'bin', name),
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

  resolveDriverDll(): string | null {
    return this.resolveBinary('PhoneCamDevices64.dll');
  }

  private queryRegistryKey(keyPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      execFile('reg', ['query', keyPath], { windowsHide: true, timeout: 2500 }, (err) => {
        resolve(!err);
      });
    });
  }

  async refreshDriverStatus(): Promise<VirtualCamStatus> {
    const [pcFound, unityFound] = await Promise.all([
      this.queryRegistryKey(`HKCR\\CLSID\\${PHONECAM_CAMERA_CLSID}`),
      this.queryRegistryKey(`HKCR\\CLSID\\${UNITY_CAPTURE_CLSID}`),
    ]);
    this.phonecamDriverFound = pcFound;
    this.unityRegistryFound = unityFound;
    this.rebuildAvailableBackends();
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  private rebuildAvailableBackends(): Array<'phonecam' | 'obs' | 'unity'> {
    const available: Array<'phonecam' | 'obs' | 'unity'> = [];
    if (this.phonecamDriverFound) {
      available.push('phonecam');
    }

    const obsDllCandidates = [
      'C:\\Program Files\\obs-studio\\data\\obs-plugins\\win-dshow\\obs-virtualcam-module64.dll',
      'C:\\Program Files\\obs-studio\\bin\\64bit\\obs-virtualcam-module64.dll',
      'C:\\Program Files (x86)\\obs-studio\\data\\obs-plugins\\win-dshow\\obs-virtualcam-module64.dll',
    ];
    if (obsDllCandidates.some((p) => fs.existsSync(p))) {
      available.push('obs');
    }

    const unityDllCandidates = [
      path.join(this.resourcesPath, 'bin', 'UnityCaptureFilter64.dll'),
      path.resolve(process.cwd(), '..', 'native', 'vcam-bridge', 'bin', 'UnityCaptureFilter64.dll'),
    ];
    if (this.unityRegistryFound || unityDllCandidates.some((p) => fs.existsSync(p))) {
      available.push('unity');
    }

    this.status.availableBackends = available;
    this.status.phonecamDriverInstalled = this.phonecamDriverFound;
    return available;
  }

  detectAvailableBackends(): Array<'phonecam' | 'obs' | 'unity'> {
    const list = this.rebuildAvailableBackends();
    void this.refreshDriverStatus();
    return list;
  }

  async installPhoneCamDriver(): Promise<{ ok: boolean; error?: string; status: VirtualCamStatus }> {
    const dllPath = this.resolveDriverDll();
    if (!dllPath) {
      return { ok: false, error: 'PhoneCamDevices64.dll bulunamadı.', status: this.getStatus() };
    }
    const ok = await this.runElevatedRegsvr32(dllPath, false);
    const st = await this.refreshDriverStatus();
    if (!ok || !st.phonecamDriverInstalled) {
      return {
        ok: false,
        error: 'Sürücü kaydı tamamlanamadı (Yönetici izni onaylanmamış olabilir).',
        status: st,
      };
    }
    return { ok: true, status: st };
  }

  async uninstallPhoneCamDriver(): Promise<{ ok: boolean; error?: string; status: VirtualCamStatus }> {
    const dllPath = this.resolveDriverDll();
    if (!dllPath) {
      return { ok: false, error: 'PhoneCamDevices64.dll bulunamadı.', status: this.getStatus() };
    }
    this.stop();
    this.stopAudioBridge();
    await this.runElevatedRegsvr32(dllPath, true);
    const st = await this.refreshDriverStatus();
    return { ok: !st.phonecamDriverInstalled, status: st };
  }

  private runElevatedRegsvr32(dllPath: string, uninstall: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const escaped = dllPath.replace(/'/g, "''");
      const regArgs = uninstall ? `/u /s "${escaped}"` : `/s "${escaped}"`;
      const fwCmd = uninstall
        ? `netsh advfirewall firewall delete rule name="PhoneCam QR Pairing" > $null 2>&1`
        : `netsh advfirewall firewall delete rule name="PhoneCam QR Pairing" > $null 2>&1; netsh advfirewall firewall add rule name="PhoneCam QR Pairing" dir=in action=allow protocol=TCP localport=9877-9890 profile=any > $null 2>&1`;
      const innerScript = `${fwCmd}; $p = Start-Process -FilePath 'regsvr32.exe' -ArgumentList '${regArgs}' -PassThru -Wait; exit $p.ExitCode`;
      const encoded = Buffer.from(innerScript, 'utf16le').toString('base64');
      const psCmd = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}') -Verb RunAs -PassThru -Wait; exit $p.ExitCode`;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
        { windowsHide: true, timeout: 45000 },
        (err) => {
          resolve(!err);
        }
      );
    });
  }

  allowQrFirewallPorts(): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const innerScript = `netsh advfirewall firewall delete rule name="PhoneCam QR Pairing" > $null 2>&1; netsh advfirewall firewall add rule name="PhoneCam QR Pairing" dir=in action=allow protocol=TCP localport=9877-9890 profile=any`;
      const encoded = Buffer.from(innerScript, 'utf16le').toString('base64');
      const psCmd = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}') -Verb RunAs -PassThru -Wait; exit $p.ExitCode`;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
        { windowsHide: true, timeout: 30000 },
        (err) => {
          if (err) {
            resolve({ ok: false, error: 'Güvenlik duvarı izni verilemedi (Yönetici izni reddedilmiş olabilir).' });
          } else {
            resolve({ ok: true });
          }
        }
      );
    });
  }

  getStatus(): VirtualCamStatus {
    return { ...this.status };
  }

  resetStreamState() {
    this.cachedConfigNal = null;
    this.waitingForKeyframe = true;
  }

  // Standalone DirectShow Audio Bridge (PhoneCam Microphone)
  startAudioBridge() {
    if (this.audioBridgeProc && !this.audioBridgeProc.killed) return;
    const bridgePath = this.resolveBridge();
    if (!bridgePath) return;

    try {
      const proc = spawn(bridgePath, ['--mode', 'audio'], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      proc.stdin?.on('error', () => {});
      proc.on('exit', () => {
        if (this.audioBridgeProc === proc) {
          this.audioBridgeProc = null;
          this.status.audioBridgeActive = false;
          this.emit('status', this.getStatus());
        }
      });
      proc.on('error', () => {
        if (this.audioBridgeProc === proc) {
          this.audioBridgeProc = null;
          this.status.audioBridgeActive = false;
        }
      });
      this.audioBridgeProc = proc;
      this.status.audioBridgeActive = true;
      this.emit('status', this.getStatus());
    } catch {
      // ignore
    }
  }

  feedAudioPacket(flags: number, data: Buffer) {
    if (!this.audioBridgeProc && this.phonecamDriverFound) {
      this.startAudioBridge();
    }
    const proc = this.audioBridgeProc;
    if (!proc?.stdin?.writable) return;

    const channels = (flags & 0x01) !== 0 ? 2 : 1;
    const hdr = Buffer.allocUnsafe(5);
    hdr.writeUInt8(channels, 0);
    hdr.writeUInt32LE(data.length, 1);
    try {
      proc.stdin.write(hdr);
      proc.stdin.write(data);
    } catch {
      // ignore
    }
  }

  stopAudioBridge() {
    const proc = this.audioBridgeProc;
    this.audioBridgeProc = null;
    if (proc) {
      try {
        proc.stdin?.end();
        proc.kill();
      } catch {
        // ignore
      }
    }
    if (this.status.audioBridgeActive) {
      this.status.audioBridgeActive = false;
      this.emit('status', this.getStatus());
    }
  }

  updateTransform(transform: { mirrorH: boolean; mirrorV: boolean; rotation: number }): boolean {
    const changed =
      this.lastTransform.mirrorH !== transform.mirrorH ||
      this.lastTransform.mirrorV !== transform.mirrorV ||
      this.lastTransform.rotation !== transform.rotation;

    this.lastTransform = { ...transform };
    if (changed && this.status.active && this.status.backend !== 'none') {
      this.start({
        width: this.status.width,
        height: this.status.height,
        fps: this.status.fps,
        codec: this.activeCodec,
        backend: this.status.backend,
        ...this.lastTransform,
      });
      return true;
    }
    return false;
  }

  start(opts: VcamStartOptions): VirtualCamStatus {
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

    const available = this.rebuildAvailableBackends();
    const chosenBackend: 'phonecam' | 'obs' | 'unity' =
      opts.backend && available.includes(opts.backend)
        ? opts.backend
        : available[0] || (opts.backend || 'phonecam');

    if (chosenBackend === 'phonecam' && !this.phonecamDriverFound) {
      this.status = {
        ...this.status,
        active: false,
        error: 'PhoneCam Camera sürücüsü henüz kurulmamış. "Ses / Çıkış" sekmesinden tek tıkla "Sürücüyü Kur" butonuna tıklayın.',
      };
      this.emit('status', this.getStatus());
      return this.getStatus();
    }

    const width = Math.max(320, opts.width - (opts.width % 2));
    const height = Math.max(240, opts.height - (opts.height % 2));
    const fps = Math.max(15, Math.min(60, opts.fps));
    this.activeCodec = opts.codec;
    this.waitingForKeyframe = true;
    this.lastBridgeStderr = '';
    this.lastTransform = {
      mirrorH: Boolean(opts.mirrorH),
      mirrorV: Boolean(opts.mirrorV),
      rotation: opts.rotation || 0,
    };

    const pixFmt =
      chosenBackend === 'phonecam' ? 'yuyv422' : chosenBackend === 'obs' ? 'nv12' : 'rgba';

    const filters: string[] = [];
    if (this.lastTransform.rotation === 90) filters.push('transpose=1');
    else if (this.lastTransform.rotation === 180) filters.push('transpose=1,transpose=1');
    else if (this.lastTransform.rotation === 270) filters.push('transpose=2');
    if (this.lastTransform.mirrorH) filters.push('hflip');
    if (this.lastTransform.mirrorV) filters.push('vflip');
    filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=fast_bilinear`);
    filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`);
    filters.push(`format=${pixFmt}`);

    // vcam-bridge spawns FFmpeg directly via an 8 MB Windows kernel pipe so uncompressed
    // YUY2/NV12/RGBA frames (248–995 MB/s) NEVER clog Electron/Node.js JS streams!
    const bridgeArgs = [
      '--backend', chosenBackend,
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
      '--ffmpeg', this.resolveFfmpeg(),
      '--codec', opts.codec === 'hevc' ? 'hevc' : 'h264',
      '--vf', filters.join(','),
    ];

    try {
      const bridge = spawn(bridgePath, bridgeArgs, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });

      bridge.stdin?.on('error', () => {});

      bridge.stderr?.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) {
          this.lastBridgeStderr = msg;
          console.warn('[VCam Bridge]', msg);
        }
      });

      bridge.on('exit', (code) => {
        if (this.bridgeProc === bridge) {
          const reason =
            this.lastBridgeStderr ||
            (code && code !== 0 ? `Sanal kamera köprüsü kapandı (kod ${code})` : undefined);
          this.stop(reason);
        }
      });

      bridge.on('error', (err) => {
        if (this.bridgeProc === bridge) {
          this.stop(`Sanal kamera köprüsü başlatılamadı: ${err.message}`);
        }
      });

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

    if (!this.status.active || !this.bridgeProc?.stdin?.writable) return;

    const packetCodec: 'h264' | 'hevc' = isHevc ? 'hevc' : 'h264';
    if (packetCodec !== this.activeCodec) {
      this.start({
        width: this.status.width,
        height: this.status.height,
        fps: this.status.fps,
        codec: packetCodec,
        backend: this.status.backend === 'none' ? undefined : this.status.backend,
        ...this.lastTransform,
      });
      return;
    }

    const stdin = this.bridgeProc.stdin;

    if (this.waitingForKeyframe) {
      if (isConfig) {
        // Cached above; will be written exactly once right before the IDR keyframe
        return;
      }
      if (!isKey) return;
      try {
        if (this.cachedConfigNal) {
          stdin.write(this.cachedConfigNal);
        }
        stdin.write(data);
        this.waitingForKeyframe = false;
      } catch {
        // ignore closed pipe
      }
      return;
    }

    // Never drop individual P-frames on Node's tiny 16 KB writableNeedDrain threshold —
    // that corrupts H.264 reference frames and freezes decoding!
    // Only shed load on genuine multi-megabyte backlog (> 4 MB), and drop the remainder of
    // the GOP cleanly until the next IDR keyframe so FFmpeg always decodes cleanly.
    if (stdin.writableLength > 4 * 1024 * 1024 && !isKey && !isConfig) {
      this.waitingForKeyframe = true;
      return;
    }

    try {
      stdin.write(data);
    } catch {
      // ignore closed pipe
    }
  }

  stop(errorMessage?: string): VirtualCamStatus {
    const br = this.bridgeProc;
    this.bridgeProc = null;
    this.waitingForKeyframe = true;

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
      error: errorMessage,
    };
    this.emit('status', this.getStatus());
    return this.getStatus();
  }
}
