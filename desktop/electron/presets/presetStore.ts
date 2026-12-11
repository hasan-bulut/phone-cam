import fs from 'fs';
import path from 'path';
import { CameraPreset, CameraSettings } from '../sharedTypes';

export class PresetStore {
  private filePath: string;
  private presets: CameraPreset[] = [];

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, 'presets.json');
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        this.presets = JSON.parse(raw);
      } else {
        this.presets = [
          {
            id: 'builtin-stream-4k60',
            name: '4K 60fps Studio',
            createdAt: Date.now(),
            settings: { width: 3840, height: 2160, fps: 60, bitrateMbps: 45, codec: 'h264', oisEnabled: true, eisEnabled: true },
          },
          {
            id: 'builtin-meeting-1080p',
            name: '1080p 30fps Meeting',
            createdAt: Date.now(),
            settings: { width: 1920, height: 1080, fps: 30, bitrateMbps: 12, codec: 'h264', focusMode: 'auto', exposureMode: 'auto' },
          },
          {
            id: 'builtin-low-bw',
            name: '720p 60fps Low Latency',
            createdAt: Date.now(),
            settings: { width: 1280, height: 720, fps: 60, bitrateMbps: 8, codec: 'h264' },
          },
        ];
        this.save();
      }
    } catch {
      this.presets = [];
    }
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.presets, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }

  list(): CameraPreset[] {
    return this.presets;
  }

  create(name: string, settings: Partial<CameraSettings>): CameraPreset {
    const preset: CameraPreset = {
      id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: name.trim() || 'Untitled Preset',
      createdAt: Date.now(),
      settings,
    };
    this.presets.unshift(preset);
    this.save();
    return preset;
  }

  delete(id: string): CameraPreset[] {
    this.presets = this.presets.filter((p) => p.id !== id);
    this.save();
    return this.presets;
  }
}
