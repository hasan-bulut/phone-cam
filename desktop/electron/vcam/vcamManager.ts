import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { ErrorCode, VirtualCamStatus } from '../sharedTypes';
import { ToolManager } from '../tools/toolManager';

export interface VcamStartOptions {
  width: number;
  height: number;
  fps: number;
  codec: 'h264' | 'hevc';
  mirrorH?: boolean;
  rotation?: number;
  hwAccel?: boolean;
}

const PHONECAM_CAMERA_CLSID = '{7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9001}';
const PHONECAM_LEGACY_AUDIO_CLSID = '{7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9002}';
const PHONECAM_MF_SOURCE_CLSID = '{7B4E2D91-4A18-4F3C-9E62-8C1D5F3A9003}';
const SYSTEM_INSTALL_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PhoneCam');
const SYSTEM_DATA_DIR = path.join(process.env.ProgramData || 'C:\\ProgramData', 'PhoneCam');

export class VirtualCamManager extends EventEmitter {
  private bridgeProc: ChildProcess | null = null;
  private cameraDriverFound = false;
  private lastBridgeStderr = '';
  private startTimestampMs = 0;
  private hwAccelFailedForStream = false;
  private lastStartOpts: VcamStartOptions | null = null;
  private lastTransform: { mirrorH: boolean; rotation: number } = {
    mirrorH: false,
    rotation: 0,
  };
  private status: VirtualCamStatus = {
    active: false,
    driverInstalled: false,
    cameraDriverInstalled: false,
    mfCameraInstalled: false,
    driver32Installed: false,
    driverNeedsUpdate: false,
    hwAccelActive: false,
    width: 1920,
    height: 1080,
    fps: 30,
  };
  private cachedConfigNal: Buffer | null = null;
  private cachedConfigCodec: 'h264' | 'hevc' | null = null;
  private waitingForKeyframe = true;
  private activeCodec: 'h264' | 'hevc' = 'h264';

  constructor(private resourcesPath: string, private toolManager?: ToolManager) {
    super();
    void this.refreshDriverStatus();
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
    const managed = this.toolManager?.resolveFfmpegPath();
    if (managed) return managed;
    const found = this.resolveBinary('ffmpeg.exe', [
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      'C:\\msys64\\ucrt64\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ]);
    return found || 'ffmpeg';
  }

  private resolveBridge(): string | null {
    return this.resolveBinary('vcam-bridge.exe', [
      path.join(SYSTEM_INSTALL_DIR, 'vcam-bridge.exe'),
    ]);
  }

  resolveDriverDll(): string | null {
    return this.resolveBinary('PhoneCamDevices64.dll');
  }

  resolveDriver32Dll(): string | null {
    return this.resolveBinary('PhoneCamDevices32.dll');
  }

  private queryRegistryOutput(keyPath: string): Promise<string | null> {
    return new Promise((resolve) => {
      execFile('reg', ['query', keyPath], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
        resolve(err ? null : stdout || '');
      });
    });
  }

  async refreshDriverStatus(): Promise<VirtualCamStatus> {
    const [camInproc, legacyMicOut, mfInproc, cam32Out] = await Promise.all([
      this.queryRegistryOutput(`HKCR\\CLSID\\${PHONECAM_CAMERA_CLSID}\\InprocServer32`),
      this.queryRegistryOutput(`HKCR\\CLSID\\${PHONECAM_LEGACY_AUDIO_CLSID}\\InprocServer32`),
      this.queryRegistryOutput(`HKCR\\CLSID\\${PHONECAM_MF_SOURCE_CLSID}\\InprocServer32`),
      this.queryRegistryOutput(`HKLM\\SOFTWARE\\WOW6432Node\\Classes\\CLSID\\${PHONECAM_CAMERA_CLSID}\\InprocServer32`),
    ]);

    const camFound = camInproc !== null;
    const legacyMicFound = legacyMicOut !== null;
    const mfFound = mfInproc !== null;
    const cam32Found = cam32Out !== null;
    // Detect if DLL is still registered inside a user profile folder, missing on disk, or if legacy DirectShow mic entry remains
    const dll64OnDisk = fs.existsSync(path.join(SYSTEM_INSTALL_DIR, 'PhoneCamDevices64.dll'));
    const normalizedInstallDir = SYSTEM_INSTALL_DIR.toLowerCase();
    const inProgramFiles = camInproc
      ? camInproc.toLowerCase().includes(normalizedInstallDir) && dll64OnDisk
      : false;
    const needsUpdate = (camFound && (!mfFound || !cam32Found || !inProgramFiles)) || legacyMicFound;

    this.cameraDriverFound = camFound;
    this.status.cameraDriverInstalled = camFound;
    this.status.mfCameraInstalled = mfFound && inProgramFiles;
    this.status.driver32Installed = cam32Found;
    this.status.driverNeedsUpdate = needsUpdate;
    this.status.driverInstalled = camFound;
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async installDriver(): Promise<{ ok: boolean; errorCode?: ErrorCode; error?: string; status: VirtualCamStatus }> {
    const dll64Path = this.resolveDriverDll();
    if (!dll64Path) {
      return {
        ok: false,
        errorCode: 'ERR_DRIVER_DLL_MISSING',
        error: 'PhoneCamDevices64.dll sürücü dosyası bulunamadı.',
        status: this.getStatus(),
      };
    }
    const dll32Path = this.resolveDriver32Dll();
    const bridgePath = this.resolveBinary('vcam-bridge.exe');

    const ok = await this.runElevatedDriverSetup({
      uninstall: false,
      dll64Path,
      dll32Path,
      bridgePath,
    });
    const st = await this.refreshDriverStatus();
    if (!ok || !st.driverInstalled) {
      return {
        ok: false,
        errorCode: 'ERR_DRIVER_INSTALL_FAILED',
        error: 'Sürücü kurulumu tamamlanamadı (Yönetici izni onaylanmamış olabilir).',
        status: st,
      };
    }
    return { ok: true, status: st };
  }

  async uninstallDriver(): Promise<{ ok: boolean; error?: string; status: VirtualCamStatus }> {
    const dll64Path = this.resolveDriverDll();
    const dll32Path = this.resolveDriver32Dll();
    const bridgePath = this.resolveBridge();
    this.stop();
    await this.runElevatedDriverSetup({
      uninstall: true,
      dll64Path,
      dll32Path,
      bridgePath,
    });
    const st = await this.refreshDriverStatus();
    return { ok: !st.driverInstalled, status: st };
  }

  private runElevatedDriverSetup(opts: {
    uninstall: boolean;
    dll64Path: string | null;
    dll32Path: string | null;
    bridgePath: string | null;
  }): Promise<boolean> {
    return new Promise((resolve) => {
      const esc = (s: string | null) => (s ? s.replace(/'/g, "''") : '');
      const installDir = esc(SYSTEM_INSTALL_DIR);
      const dataDir = esc(SYSTEM_DATA_DIR);
      const src64 = esc(opts.dll64Path);
      const src32 = esc(opts.dll32Path);
      const srcBridge = esc(opts.bridgePath);

      let innerScript: string;
      if (opts.uninstall) {
        innerScript = [
          `$ErrorActionPreference = 'SilentlyContinue'`,
          `netsh advfirewall firewall delete rule name="PhoneCam QR Pairing" > $null 2>&1`,
          `$sysBridge = Join-Path '${installDir}' 'vcam-bridge.exe'`,
          `if (Test-Path $sysBridge) { & $sysBridge --unregister-mf-vcam } elseif ('${srcBridge}' -ne '' -and (Test-Path '${srcBridge}')) { & '${srcBridge}' --unregister-mf-vcam }`,
          `$reg64 = Join-Path $env:SystemRoot 'System32\\regsvr32.exe'`,
          `$reg32 = Join-Path $env:SystemRoot 'SysWOW64\\regsvr32.exe'`,
          `$dst64 = Join-Path '${installDir}' 'PhoneCamDevices64.dll'`,
          `$dst32 = Join-Path '${installDir}' 'PhoneCamDevices32.dll'`,
          `if (Test-Path $dst64) { Start-Process -FilePath $reg64 -ArgumentList "/u /s \`"$dst64\`"" -Wait }`,
          `if ('${src64}' -ne '' -and (Test-Path '${src64}')) { Start-Process -FilePath $reg64 -ArgumentList "/u /s \`"${src64}\`"" -Wait }`,
          `if ((Test-Path $reg32) -and (Test-Path $dst32)) { Start-Process -FilePath $reg32 -ArgumentList "/u /s \`"$dst32\`"" -Wait }`,
          `if ((Test-Path $reg32) -and '${src32}' -ne '' -and (Test-Path '${src32}')) { Start-Process -FilePath $reg32 -ArgumentList "/u /s \`"${src32}\`"" -Wait }`,
          `Remove-Item -Recurse -Force '${installDir}'`,
          `Remove-Item -Recurse -Force '${dataDir}'`,
          `exit 0`,
        ].join('; ');
      } else {
        innerScript = [
          `$ErrorActionPreference = 'Stop'`,
          `New-Item -ItemType Directory -Force -Path '${installDir}' | Out-Null`,
          `New-Item -ItemType Directory -Force -Path '${dataDir}' | Out-Null`,
          `Remove-Item -Force (Join-Path '${dataDir}' 'PhoneCamAudioShm_v1.bin') -ErrorAction SilentlyContinue`,
          // Grant read+execute on C:\Program Files\PhoneCam to LOCAL SERVICE (FrameServer) & ALL APPLICATION PACKAGES (WhatsApp/UWP) & Users
          `& icacls '${installDir}' /grant '*S-1-5-19:(OI)(CI)RX' '*S-1-15-2-1:(OI)(CI)RX' '*S-1-5-32-545:(OI)(CI)RX' > $null`,
          // Grant Modify on C:\ProgramData\PhoneCam to Authenticated Users, Read+Execute to LOCAL SERVICE & ALL APPLICATION PACKAGES
          `& icacls '${dataDir}' /grant '*S-1-5-11:(OI)(CI)M' '*S-1-5-19:(OI)(CI)RX' '*S-1-15-2-1:(OI)(CI)RX' > $null`,
          `function Copy-SafeFile($src, $dst) { if ($src -eq '' -or !(Test-Path $src)) { return }; Remove-Item "$dst.old" -Force -ErrorAction SilentlyContinue; try { Copy-Item -Force $src $dst } catch { Move-Item -Force $dst "$dst.old" -ErrorAction SilentlyContinue; Copy-Item -Force $src $dst } }`,
          `$dst64 = Join-Path '${installDir}' 'PhoneCamDevices64.dll'`,
          `$dst32 = Join-Path '${installDir}' 'PhoneCamDevices32.dll'`,
          `$dstBridge = Join-Path '${installDir}' 'vcam-bridge.exe'`,
          `Copy-SafeFile '${src64}' $dst64`,
          `Copy-SafeFile '${src32}' $dst32`,
          `Copy-SafeFile '${srcBridge}' $dstBridge`,
          `$reg64 = Join-Path $env:SystemRoot 'System32\\regsvr32.exe'`,
          `$reg32 = Join-Path $env:SystemRoot 'SysWOW64\\regsvr32.exe'`,
          `$p64 = Start-Process -FilePath $reg64 -ArgumentList "/s \`"$dst64\`"" -PassThru -Wait`,
          `if ($p64.ExitCode -ne 0) { exit $p64.ExitCode }`,
          `if ((Test-Path $reg32) -and (Test-Path $dst32)) { $p32 = Start-Process -FilePath $reg32 -ArgumentList "/s \`"$dst32\`"" -PassThru -Wait; if ($p32.ExitCode -ne 0) { exit $p32.ExitCode } }`,
          `if (Test-Path $dstBridge) { & $dstBridge --register-mf-vcam; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }`,
          // Allow reverse QR Wi-Fi pairing on Private/Domain networks only (never Public Wi-Fi)
          `netsh advfirewall firewall delete rule name="PhoneCam QR Pairing" > $null 2>&1`,
          `netsh advfirewall firewall add rule name="PhoneCam QR Pairing" dir=in action=allow protocol=TCP localport=9877-9890 profile=private,domain > $null 2>&1`,
          `exit 0`,
        ].join('; ');
      }

      const encoded = Buffer.from(innerScript, 'utf16le').toString('base64');
      const psCmd = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}') -Verb RunAs -PassThru -Wait; exit $p.ExitCode`;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
        { windowsHide: true, timeout: 60000 },
        (err) => {
          resolve(!err);
        }
      );
    });
  }

  getStatus(): VirtualCamStatus {
    return { ...this.status };
  }

  resetStreamState() {
    this.cachedConfigNal = null;
    this.cachedConfigCodec = null;
    this.waitingForKeyframe = true;
    this.hwAccelFailedForStream = false;
  }

  updateTransform(transform: { mirrorH: boolean; rotation: number }): boolean {
    const changed =
      this.lastTransform.mirrorH !== transform.mirrorH ||
      this.lastTransform.rotation !== transform.rotation;

    this.lastTransform = { ...transform };
    if (changed && this.status.active) {
      this.start({
        width: this.status.width,
        height: this.status.height,
        fps: this.status.fps,
        codec: this.activeCodec,
        hwAccel: this.lastStartOpts?.hwAccel,
        ...this.lastTransform,
      });
      return true;
    }
    return false;
  }

  start(opts: VcamStartOptions): VirtualCamStatus {
    const streamChanged =
      !this.lastStartOpts ||
      this.lastStartOpts.codec !== opts.codec ||
      this.lastStartOpts.width !== opts.width ||
      this.lastStartOpts.height !== opts.height;
    if (streamChanged) {
      this.hwAccelFailedForStream = false;
    }
    this.stop();

    if (!this.cameraDriverFound) {
      this.status = {
        ...this.status,
        active: false,
        hwAccelActive: false,
        errorCode: 'ERR_DRIVER_NOT_INSTALLED',
        error: 'PhoneCam sürücüsü henüz kurulmamış. Tek tıkla "Sürücüyü Kur" butonuna tıklayın.',
      };
      this.emit('status', this.getStatus());
      return this.getStatus();
    }

    const bridgePath = this.resolveBridge();
    if (!bridgePath) {
      this.status = {
        ...this.status,
        active: false,
        hwAccelActive: false,
        errorCode: 'ERR_VCAM_BRIDGE_MISSING',
        error: 'Sanal kamera bileşeni (vcam-bridge.exe) bulunamadı.',
      };
      this.emit('status', this.getStatus());
      return this.getStatus();
    }

    // Clamp virtual camera shared memory output to max 3840x2160 (4K UHD) while preserving aspect ratio
    // so 8K (7680x4320) / 5K / 6K phone streams downscale smoothly for webcam apps while Preview & MP4 Record stay native 8K!
    let rawW = Math.max(320, opts.width);
    let rawH = Math.max(240, opts.height);
    const maxW = 3840;
    const maxH = 2160;
    if (rawW > maxW || rawH > maxH) {
      const scale = Math.min(maxW / rawW, maxH / rawH);
      rawW = Math.round(rawW * scale);
      rawH = Math.round(rawH * scale);
    }
    const width = Math.max(320, Math.min(maxW, rawW - (rawW % 2)));
    const height = Math.max(240, Math.min(maxH, rawH - (rawH % 2)));
    const fps = Math.max(15, Math.min(60, opts.fps));
    const useHwAccel = Boolean(opts.hwAccel) && !this.hwAccelFailedForStream;

    this.activeCodec = opts.codec;
    this.lastStartOpts = { ...opts, width, height, fps };
    this.startTimestampMs = Date.now();
    this.waitingForKeyframe = true;
    this.lastBridgeStderr = '';
    this.lastTransform = {
      mirrorH: Boolean(opts.mirrorH),
      rotation: opts.rotation || 0,
    };

    const filters: string[] = [];
    if (this.lastTransform.rotation === 90) filters.push('transpose=1');
    else if (this.lastTransform.rotation === 180) filters.push('transpose=1,transpose=1');
    else if (this.lastTransform.rotation === 270) filters.push('transpose=2');
    if (this.lastTransform.mirrorH) filters.push('hflip');
    filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=fast_bilinear`);
    filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`);
    filters.push('format=yuyv422');

    const bridgeArgs = [
      '--mode', 'video',
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
      '--ffmpeg', this.resolveFfmpeg(),
      '--codec', opts.codec === 'hevc' ? 'hevc' : 'h264',
      '--hwaccel', useHwAccel ? 'd3d11va' : 'none',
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
          const isHwAccelFailure =
            useHwAccel &&
            Date.now() - this.startTimestampMs < 6000 &&
            (code === 12 || /d3d11va|hwaccel|device creation|Cannot load/i.test(this.lastBridgeStderr));
          if (isHwAccelFailure && this.lastStartOpts) {
            console.warn('[VCam Bridge] D3D11VA hardware decode unsupported for current stream; falling back to CPU');
            this.hwAccelFailedForStream = true;
            const retryOpts = { ...this.lastStartOpts, hwAccel: false };
            this.start(retryOpts);
            this.emit('requestKeyframe');
            return;
          }

          let errorCode: ErrorCode | undefined;
          let reason: string | undefined;
          if (code === 9 || /Failed to launch FFmpeg/i.test(this.lastBridgeStderr)) {
            errorCode = 'ERR_FFMPEG_MISSING';
            reason = 'FFmpeg bulunamadı. Sanal kamera için ffmpeg.exe dosyasını kurun.';
          } else if (code && code !== 0) {
            errorCode = 'ERR_VCAM_EXITED';
            reason = this.lastBridgeStderr || `Sanal kamera kapandı (kod ${code})`;
          } else if (this.lastBridgeStderr) {
            reason = this.lastBridgeStderr;
          }
          this.stop(reason, errorCode);
        }
      });

      bridge.on('error', (err) => {
        if (this.bridgeProc === bridge) {
          this.stop(`Sanal kamera başlatılamadı: ${err.message}`, 'ERR_VCAM_EXITED');
        }
      });

      this.bridgeProc = bridge;
      this.status = {
        ...this.status,
        active: true,
        hwAccelActive: useHwAccel,
        width,
        height,
        fps,
        errorCode: undefined,
        error: undefined,
      };

      this.emit('status', this.getStatus());
    } catch (err) {
      this.status = {
        ...this.status,
        active: false,
        hwAccelActive: false,
        errorCode: 'ERR_VCAM_EXITED',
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
    const packetCodec: 'h264' | 'hevc' = isHevc ? 'hevc' : 'h264';

    if (isConfig) {
      this.cachedConfigNal = Buffer.from(data);
      this.cachedConfigCodec = packetCodec;
    } else if (this.cachedConfigCodec && this.cachedConfigCodec !== packetCodec) {
      this.cachedConfigNal = null;
      this.cachedConfigCodec = null;
    }

    if (!this.status.active || !this.bridgeProc?.stdin?.writable) return;

    if (packetCodec !== this.activeCodec) {
      this.start({
        width: this.status.width,
        height: this.status.height,
        fps: this.status.fps,
        codec: packetCodec,
        hwAccel: this.lastStartOpts?.hwAccel,
        ...this.lastTransform,
      });
      if (!this.status.active || !this.bridgeProc?.stdin?.writable) return;
      if (isConfig) return;
    }

    const stdin = this.bridgeProc.stdin;

    if (this.waitingForKeyframe) {
      if (isConfig) return;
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

  stop(errorMessage?: string, errorCode?: ErrorCode): VirtualCamStatus {
    const br = this.bridgeProc;
    this.bridgeProc = null;
    this.waitingForKeyframe = true;

    if (br) {
      try {
        br.stdin?.end();
      } catch {
        // ignore
      }
      // Give vcam-bridge.exe a brief window to read EOF and clear hdr->state = 0 cleanly
      // so WhatsApp/OBS/Zoom switch to standby immediately instead of freezing for 4 seconds.
      const killTimer = setTimeout(() => {
        try {
          if (br.exitCode === null) br.kill();
        } catch {
          // ignore
        }
      }, 300);
      br.once('exit', () => clearTimeout(killTimer));
    }

    this.status = {
      ...this.status,
      active: false,
      hwAccelActive: false,
      errorCode,
      error: errorMessage,
    };
    this.emit('status', this.getStatus());
    return this.getStatus();
  }
}
