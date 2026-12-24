import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  TlsCertManager,
  generateSelfSignedEcCert,
  normalizeFingerprint,
} = require('../dist-electron/security/tlsCertManager.js');
const { AppSettingsStore } = require('../dist-electron/settings/appSettingsStore.js');
const { PresetStore } = require('../dist-electron/presets/presetStore.js');
const { extractAllowlistedFilesFromZip } = require('../dist-electron/tools/zipExtractor.js');
const { QrPairingServer } = require('../dist-electron/transport/qrPairingServer.js');
const { PhoneClient, PACKET_CONTROL, PACKET_VIDEO } = require('../dist-electron/transport/phoneClient.js');

function buildTestZip(entries) {
  const locals = [];
  const cds = [];
  let offset = 0;

  for (const e of entries) {
    const nameB = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.data, 'utf8');
    const comp = e.deflate ? zlib.deflateRawSync(raw) : raw;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(e.deflate ? 8 : 0, 8);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameB.length, 26);
    locals.push(lfh, nameB, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(e.deflate ? 8 : 0, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameB.length, 28);
    cd.writeUInt32LE(offset, 42);
    cds.push(cd, nameB);

    offset += 30 + nameB.length + comp.length;
  }

  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

function makePacket(type, flags, tsUs, payload) {
  const frame = Buffer.alloc(14 + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt8(flags, 1);
  frame.writeBigInt64BE(BigInt(tsUs), 2);
  frame.writeUInt32BE(payload.length, 10);
  payload.copy(frame, 14);
  return frame;
}

test('TlsCertManager generates valid EC P-256 X.509 cert and completes TLS handshake', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-test-tls-'));
  try {
    const manager = new TlsCertManager(tmp, 'PhoneCam Test');
    const c1 = manager.getCredentials();
    assert.equal(c1.fingerprintSha256.length, 64);
    assert.equal(c1.shortFingerprint.length, 16);

    // Reload from disk yields identical cert
    const c2 = new TlsCertManager(tmp, 'PhoneCam Test').getCredentials();
    assert.equal(c2.fingerprintSha256, c1.fingerprintSha256);

    // Verify real TLS server <-> client handshake
    await new Promise((resolve, reject) => {
      const srv = tls.createServer({ key: c1.key, cert: c1.cert, minVersion: 'TLSv1.2' }, (s) => {
        s.end('ok');
      });
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        const cli = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
          try {
            const peerFp = normalizeFingerprint(cli.getPeerCertificate().fingerprint256);
            assert.equal(peerFp, c1.fingerprintSha256);
            cli.end();
            srv.close(() => resolve());
          } catch (err) {
            cli.destroy();
            srv.close(() => reject(err));
          }
        });
        cli.on('error', (err) => {
          srv.close(() => reject(err));
        });
      });
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractAllowlistedFilesFromZip extracts deflate/stored files and blocks zip-slip', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-test-zip-'));
  try {
    const zipPath = path.join(tmp, 'bundle.zip');
    const outDir = path.join(tmp, 'bin');
    fs.writeFileSync(
      zipPath,
      buildTestZip([
        { name: 'platform-tools/adb.exe', data: 'ADB-BIN-DATA', deflate: true },
        { name: 'platform-tools/AdbWinApi.dll', data: 'DLL-DATA', deflate: false },
        { name: '../../escape/adb.exe', data: 'EVIL', deflate: false },
        { name: 'nested/ignored.txt', data: 'SKIP', deflate: true },
      ])
    );

    const res = extractAllowlistedFilesFromZip(zipPath, outDir, ['adb.exe', 'AdbWinApi.dll']);
    assert.equal(res.extracted.length, 2);
    assert.equal(fs.readFileSync(path.join(outDir, 'adb.exe'), 'utf8'), 'ADB-BIN-DATA');
    assert.equal(fs.readFileSync(path.join(outDir, 'AdbWinApi.dll'), 'utf8'), 'DLL-DATA');
    assert.equal(fs.existsSync(path.join(outDir, 'ignored.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AppSettingsStore and PresetStore persist and sanitize correctly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-test-store-'));
  try {
    const store = new AppSettingsStore(tmp);
    const updated = store.update({
      autoReconnect: false,
      minimizeToTray: true,
      recordAudio: true,
      vcamHardwareDecode: false,
    });
    assert.equal(updated.autoReconnect, false);
    assert.equal(updated.minimizeToTray, true);
    store.setLastDevice({ transport: 'wifi', name: 'Pixel 9', host: '192.168.1.44', port: 9876 });
    store.trustFingerprint('wifi:192.168.1.44', 'aa:bb:cc:dd:ee:ff:00:11');

    const reloaded = new AppSettingsStore(tmp);
    assert.equal(reloaded.get().minimizeToTray, true);
    assert.equal(reloaded.get().lastDevice?.host, '192.168.1.44');
    assert.equal(reloaded.getTrustedFingerprint('wifi:192.168.1.44'), 'AABBCCDDEEFF0011');

    const presets = new PresetStore(tmp);
    const created = presets.create('Studio', {
      width: 1920,
      height: 1080,
      torchEnabled: true,
      screenDim: true,
      videoEnabled: false,
    });
    assert.equal(created.settings.torchEnabled, undefined);
    assert.equal(created.settings.screenDim, undefined);
    assert.equal(created.settings.videoEnabled, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PhoneClient parses fragmented packets across tiny TCP chunks and supports TLS PIN mismatch rejection', async () => {
  const certs = generateSelfSignedEcCert('PhoneCam Unit Test', 30);

  // 1. Fragmented TCP framing test
  await new Promise((resolve, reject) => {
    let srvSock = null;
    const srv = net.createServer((sock) => {
      srvSock = sock;
      const payload = crypto.randomBytes(4096);
      const fullFrame = makePacket(PACKET_VIDEO, 0x02, 123456, payload);
      // Trickle in 11-byte slices to stress multi-chunk header + payload assembly
      let off = 0;
      const sendNext = () => {
        if (off >= fullFrame.length || sock.destroyed) return;
        sock.write(fullFrame.subarray(off, off + 11));
        off += 11;
        setImmediate(sendNext);
      };
      sendNext();
    });

    srv.listen(0, '127.0.0.1', async () => {
      const { port } = srv.address();
      const client = new PhoneClient();
      client.once('video', (pkt) => {
        try {
          assert.equal(pkt.flags, 0x02);
          assert.equal(pkt.timestampUs, 123456);
          assert.equal(pkt.data.length, 4096);
          client.disconnect();
          srvSock?.destroy();
          srv.close(() => resolve());
        } catch (err) {
          client.disconnect();
          srvSock?.destroy();
          srv.close(() => reject(err));
        }
      });
      try {
        await client.connect('127.0.0.1', port, '', { useTls: false });
      } catch (err) {
        srvSock?.destroy();
        srv.close(() => reject(err));
      }
    });
  });

  // 2. TLS fingerprint mismatch rejection test
  await new Promise((resolve, reject) => {
    let tlsSrvSock = null;
    const srv = tls.createServer({ key: certs.key, cert: certs.cert, minVersion: 'TLSv1.2' }, (s) => {
      tlsSrvSock = s;
    });
    srv.listen(0, '127.0.0.1', async () => {
      const { port } = srv.address();
      const client = new PhoneClient();
      try {
        await client.connect('127.0.0.1', port, '', {
          useTls: true,
          expectedFingerprint: '0000000000000000',
        });
        tlsSrvSock?.destroy();
        srv.close(() => reject(new Error('Expected TLS fingerprint mismatch error')));
      } catch (err) {
        assert.equal(err.errorCode, 'ERR_TLS_FINGERPRINT_MISMATCH');
        tlsSrvSock?.destroy();
        srv.close(() => resolve());
      }
    });
  });
});

test('QrPairingServer pairs valid token over TLS and rejects invalid token', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-test-qr-'));
  const tm = new TlsCertManager(tmp);
  const qps = new QrPairingServer(tm);
  qps.start(19980);
  try {
    const info = await qps.getInfoAsync();
    assert.ok(info.qrDataUrl?.startsWith('data:image/png;base64,'));
    assert.ok(info.uri.includes(info.shortFingerprint));

    // Invalid token gets disconnected without emitting paired
    let badPaired = false;
    qps.once('paired', () => {
      badPaired = true;
    });
    await new Promise((resolve) => {
      const badSock = tls.connect({ host: '127.0.0.1', port: info.port, rejectUnauthorized: false }, () => {
        const pay = Buffer.from(JSON.stringify({ op: 'PAIR_HELLO', token: 'deadbeef0000', name: 'Evil' }));
        badSock.write(makePacket(PACKET_CONTROL, 0, 1, pay));
      });
      badSock.once('close', resolve);
      badSock.once('error', resolve);
    });
    assert.equal(badPaired, false);
    qps.removeAllListeners('paired');

    // Valid token pairs cleanly
    const pairedPromise = new Promise((resolve) => qps.once('paired', resolve));
    const goodSock = tls.connect({ host: '127.0.0.1', port: info.port, rejectUnauthorized: false }, () => {
      const pay = Buffer.from(JSON.stringify({ op: 'PAIR_HELLO', token: info.token, name: 'Galaxy Test' }));
      goodSock.write(makePacket(PACKET_CONTROL, 0, 1, pay));
    });
    const ev = await pairedPromise;
    assert.equal(ev.phoneName, 'Galaxy Test');
    assert.equal(ev.encrypted, true);
    ev.socket.destroy();
    goodSock.destroy();
  } finally {
    qps.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Every ErrorCode in sharedTypes.ts has both Turkish and English translations in i18n.ts', () => {
  const sharedSrc = fs.readFileSync(path.resolve('electron/sharedTypes.ts'), 'utf8');
  const i18nSrc = fs.readFileSync(path.resolve('src/i18n.ts'), 'utf8');

  const typeBlock = /export type ErrorCode =([\s\S]*?);/.exec(sharedSrc);
  assert.ok(typeBlock, 'ErrorCode union not found');
  const codes = Array.from(typeBlock[1].matchAll(/'(ERR_[A-Z0-9_]+)'/g)).map((m) => m[1]);
  assert.ok(codes.length >= 15, 'Expected at least 15 ErrorCodes');

  const trBlock = /errorMessages[\s\S]*?tr:\s*\{([\s\S]*?)\},\s*en:\s*\{([\s\S]*?)\},/.exec(i18nSrc);
  assert.ok(trBlock, 'errorMessages tr/en blocks not found');
  const [, trSection, enSection] = trBlock;

  for (const code of codes) {
    assert.ok(trSection.includes(`${code}:`), `Missing TR translation for ${code}`);
    assert.ok(enSection.includes(`${code}:`), `Missing EN translation for ${code}`);
  }
});
