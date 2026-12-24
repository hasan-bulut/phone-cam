import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;

export interface ExtractZipResult {
  extracted: string[];
}

/**
 * Dependency-free, zip-slip-safe ZIP extractor using Node's built-in zlib.
 * Extracts only files whose basenames match `allowedBasenames` (case-insensitive)
 * flat into `destDir` using atomic temp-file writes.
 */
export function extractAllowlistedFilesFromZip(
  zipPath: string,
  destDir: string,
  allowedBasenames: string[]
): ExtractZipResult {
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive (too small)');
  }

  const wanted = new Map<string, string>();
  for (const name of allowedBasenames) {
    const clean = path.basename(name);
    wanted.set(clean.toLowerCase(), clean);
  }

  // Locate End of Central Directory (EOCD) record scanning backwards (max comment 64KB)
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive (EOCD not found)');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Corrupted ZIP archive (Central Directory out of bounds)');
  }

  fs.mkdirSync(destDir, { recursive: true });
  const extracted: string[] = [];
  const extractedSet = new Set<string>();

  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries && pos + 46 <= cdOffset + cdSize; idx++) {
    if (buf.readUInt32LE(pos) !== SIG_CD) {
      throw new Error('Corrupted ZIP archive (bad Central Directory signature)');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    // Reject directory entries and path traversal
    if (entryName.endsWith('/') || entryName.endsWith('\\')) continue;
    const normalized = entryName.replace(/\\/g, '/');
    if (normalized.includes('../') || normalized.startsWith('/')) continue;

    const base = path.posix.basename(normalized);
    const canonicalName = wanted.get(base.toLowerCase());
    if (!canonicalName || extractedSet.has(canonicalName.toLowerCase())) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LFH) {
      throw new Error(`Corrupted ZIP entry header for ${canonicalName}`);
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`Corrupted ZIP payload bounds for ${canonicalName}`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = rawSlice;
    } else if (method === 8) {
      content = zlib.inflateRawSync(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${canonicalName}`);
    }

    if (content.length !== uncompSize) {
      throw new Error(`Size mismatch while extracting ${canonicalName}`);
    }

    const targetPath = path.join(destDir, canonicalName);
    const resolvedTarget = path.resolve(targetPath);
    const resolvedDest = path.resolve(destDir);
    if (!resolvedTarget.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Blocked unsafe ZIP destination for ${canonicalName}`);
    }

    const tmpPath = `${targetPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, content);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch {
      fs.copyFileSync(tmpPath, targetPath);
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
    extracted.push(targetPath);
    extractedSet.add(canonicalName.toLowerCase());
  }

  return { extracted };
}
