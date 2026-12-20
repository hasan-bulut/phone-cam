import fs from 'fs';
import path from 'path';
import { CameraPreset, CameraSettings } from '../sharedTypes';

function sanitizePresetSettings(raw: Record<string, unknown>): Partial<CameraSettings> {
  const next: Record<string, unknown> = { ...raw };
  if (next.stabilizationEnabled === undefined && (raw.oisEnabled !== undefined || raw.eisEnabled !== undefined)) {
    next.stabilizationEnabled = Boolean(raw.oisEnabled || raw.eisEnabled);
  }
  delete next.oisEnabled;
  delete next.eisEnabled;
  delete next.keyframeIntervalSec;
  delete next.antiBanding;
  delete next.noiseReduction;
  delete next.edgeMode;
  delete next.colorEffect;
  delete next.mirrorV;
  return next as Partial<CameraSettings>;
}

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
        const parsed = JSON.parse(raw);
        this.presets = Array.isArray(parsed)
          ? parsed.map((p: CameraPreset) => ({
              ...p,
              settings: sanitizePresetSettings((p.settings || {}) as Record<string, unknown>),
            }))
          : [];
      } else {
        this.presets = [
          {
            id: 'builtin-studio-8k30',
            name: '8K 30 FPS Stüdyo Maks (HEVC)',
            createdAt: Date.now(),
            settings: { width: 7680, height: 4320, fps: 30, codec: 'hevc', bitrateMbps: 95, stabilizationEnabled: true },
          },
          {
            id: 'builtin-stream-4k60',
            name: '4K 60 FPS En Yüksek Kalite',
            createdAt: Date.now(),
            settings: { width: 3840, height: 2160, fps: 60, bitrateMbps: 48, stabilizationEnabled: true },
          },
          {
            id: 'builtin-smooth-1080p60',
            name: '1080p 60 FPS Akıcı',
            createdAt: Date.now(),
            settings: { width: 1920, height: 1080, fps: 60, bitrateMbps: 22, focusMode: 'auto', exposureMode: 'auto' },
          },
          {
            id: 'builtin-meeting-1080p',
            name: '1080p 30 FPS Toplantı',
            createdAt: Date.now(),
            settings: { width: 1920, height: 1080, fps: 30, bitrateMbps: 14, focusMode: 'auto', exposureMode: 'auto' },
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
    const clean = sanitizePresetSettings(settings as Record<string, unknown>);
    // Avoid unexpectedly turning camera off, blacking out phone screen, or firing torch when applying presets
    delete clean.videoEnabled;
    delete clean.screenDim;
    delete clean.torchEnabled;
    const preset: CameraPreset = {
      id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: name.trim() || 'Untitled Preset',
      createdAt: Date.now(),
      settings: clean,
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
