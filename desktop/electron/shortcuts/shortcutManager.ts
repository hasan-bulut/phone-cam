import { globalShortcut } from 'electron';

export interface ShortcutCallbacks {
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onToggleRecord: () => void;
  onSnapshot: () => void;
}

// Turkish-Q AltGr-safe & browser/Teams/Zoom conflict-free defaults
export const GLOBAL_SHORTCUTS = {
  toggleMic: 'CommandOrControl+Shift+F9',
  toggleCamera: 'CommandOrControl+Shift+F10',
  toggleRecord: 'CommandOrControl+Shift+F11',
  snapshot: 'CommandOrControl+Shift+F12',
} as const;

export class ShortcutManager {
  private enabled = false;

  constructor(private readonly callbacks: ShortcutCallbacks) {}

  setEnabled(next: boolean) {
    if (this.enabled === next) return;
    this.enabled = next;
    this.unregisterAll();
    if (!next) return;

    this.safeRegister(GLOBAL_SHORTCUTS.toggleMic, () => this.callbacks.onToggleMic());
    this.safeRegister(GLOBAL_SHORTCUTS.toggleCamera, () => this.callbacks.onToggleCamera());
    this.safeRegister(GLOBAL_SHORTCUTS.toggleRecord, () => this.callbacks.onToggleRecord());
    this.safeRegister(GLOBAL_SHORTCUTS.snapshot, () => this.callbacks.onSnapshot());
  }

  private safeRegister(accelerator: string, handler: () => void) {
    try {
      globalShortcut.register(accelerator, handler);
    } catch {
      // Ignore if another desktop app owns the shortcut
    }
  }

  unregisterAll() {
    try {
      globalShortcut.unregisterAll();
    } catch {
      // ignore
    }
  }
}
