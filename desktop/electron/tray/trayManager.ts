import { app, Menu, nativeImage, Tray } from 'electron';
import fs from 'fs';
import path from 'path';

export interface TrayState {
  lang: 'tr' | 'en';
  connected: boolean;
  streaming: boolean;
  videoEnabled: boolean;
  audioEnabled: boolean;
  vcamActive: boolean;
  recording: boolean;
  windowVisible: boolean;
}

export interface TrayCallbacks {
  onToggleWindow: () => void;
  onToggleVcam: () => void;
  onToggleCamera: () => void;
  onToggleMic: () => void;
  onToggleRecord: () => void;
  onDisconnect: () => void;
  onQuit: () => void;
}

export class TrayManager {
  private tray: Tray | null = null;
  private state: TrayState = {
    lang: 'tr',
    connected: false,
    streaming: false,
    videoEnabled: true,
    audioEnabled: true,
    vcamActive: false,
    recording: false,
    windowVisible: true,
  };

  constructor(private readonly callbacks: TrayCallbacks) {}

  init() {
    if (this.tray) return;
    const iconPath = this.resolveIconPath();
    const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    this.tray = new Tray(icon);
    this.tray.setToolTip('PhoneCam');
    this.tray.on('click', () => this.callbacks.onToggleWindow());
    this.rebuildMenu();
  }

  private resolveIconPath(): string | null {
    const candidates = [
      path.join(app.getAppPath(), 'assets', 'tray-icon.png'),
      path.resolve(__dirname, '..', '..', 'assets', 'tray-icon.png'),
      path.resolve(process.cwd(), 'assets', 'tray-icon.png'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  updateState(patch: Partial<TrayState>) {
    this.state = { ...this.state, ...patch };
    if (this.tray) {
      this.rebuildMenu();
    }
  }

  private rebuildMenu() {
    if (!this.tray) return;
    const isTr = this.state.lang === 'tr';
    const statusText = this.state.recording
      ? isTr ? '● Kayıt Alınıyor' : '● Recording'
      : this.state.streaming
        ? isTr ? '● Yayında' : '● Live'
        : this.state.connected
          ? isTr ? '● Bağlı' : '● Connected'
          : isTr ? '○ Bağlı Değil' : '○ Disconnected';

    this.tray.setToolTip(`PhoneCam — ${statusText.replace(/^[●○]\s*/, '')}`);

    const menu = Menu.buildFromTemplate([
      { label: `PhoneCam (${statusText})`, enabled: false },
      { type: 'separator' },
      {
        label: this.state.windowVisible
          ? isTr ? 'Pencereyi Gizle' : 'Hide Window'
          : isTr ? 'Pencereyi Göster' : 'Show Window',
        click: () => this.callbacks.onToggleWindow(),
      },
      { type: 'separator' },
      {
        label: this.state.vcamActive
          ? isTr ? 'Sanal Kamerayı Durdur' : 'Stop Virtual Camera'
          : isTr ? 'Sanal Kamerayı Başlat' : 'Start Virtual Camera',
        enabled: this.state.connected || this.state.vcamActive,
        click: () => this.callbacks.onToggleVcam(),
      },
      {
        label: this.state.videoEnabled
          ? isTr ? 'Kamerayı Kapat' : 'Pause Camera'
          : isTr ? 'Kamerayı Aç' : 'Resume Camera',
        enabled: this.state.connected,
        click: () => this.callbacks.onToggleCamera(),
      },
      {
        label: this.state.audioEnabled
          ? isTr ? 'Mikrofonu Sustur' : 'Mute Microphone'
          : isTr ? 'Mikrofonu Aç' : 'Unmute Microphone',
        enabled: this.state.connected,
        click: () => this.callbacks.onToggleMic(),
      },
      {
        label: this.state.recording
          ? isTr ? 'Kaydı Durdur' : 'Stop Recording'
          : isTr ? 'Video Kaydını Başlat' : 'Start Recording',
        enabled: this.state.connected && (this.state.videoEnabled || this.state.recording),
        click: () => this.callbacks.onToggleRecord(),
      },
      { type: 'separator' },
      {
        label: isTr ? 'Bağlantıyı Kes' : 'Disconnect',
        enabled: this.state.connected,
        click: () => this.callbacks.onDisconnect(),
      },
      {
        label: isTr ? 'PhoneCam\'den Çık' : 'Quit PhoneCam',
        click: () => this.callbacks.onQuit(),
      },
    ]);

    this.tray.setContextMenu(menu);
  }

  destroy() {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
