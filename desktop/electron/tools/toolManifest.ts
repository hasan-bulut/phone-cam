export interface ToolManifestEntry {
  name: 'adb' | 'ffmpeg';
  version: string;
  urls: string[];
  sha256: string;
  /** Exact basenames (case-insensitive) to extract flat into <userData>/bin */
  extractFiles: string[];
  /** Primary executable filename inside <userData>/bin */
  primaryBinary: string;
}

export const TOOL_MANIFEST: Record<'adb' | 'ffmpeg', ToolManifestEntry> = {
  adb: {
    name: 'adb',
    version: '35.0.2',
    urls: [
      'https://dl.google.com/android/repository/platform-tools_r35.0.2-windows.zip',
      'https://dl.google.com/android/repository/platform-tools_r35.0.2-win.zip',
    ],
    sha256: '2975a3eac0b19182748d64195375ad056986561d994fffbdc64332a516300bb9',
    extractFiles: ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'],
    primaryBinary: 'adb.exe',
  },
  ffmpeg: {
    name: 'ffmpeg',
    version: '7.1.1',
    urls: [
      'https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-essentials_build.zip',
      'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-7.1.1-essentials_build.zip',
    ],
    sha256: '04861d3339c5ebe38b56c19a15cf2c0cc97f5de4fa8910e4d47e5e6404e4a2d4',
    extractFiles: ['ffmpeg.exe'],
    primaryBinary: 'ffmpeg.exe',
  },
};
