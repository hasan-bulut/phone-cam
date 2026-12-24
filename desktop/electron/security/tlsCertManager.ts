import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export interface TlsCredentials {
  key: string;
  cert: string;
  fingerprintSha256: string;
  shortFingerprint: string;
}

// Minimal ASN.1 DER encoder for self-signed ECDSA P-256 X.509 v3 certificates (zero external dependencies)
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let b = bytes;
  while (b.length > 1 && b[0] === 0x00 && (b[1] & 0x80) === 0) {
    b = b.subarray(1);
  }
  if (b.length === 0) b = Buffer.from([0x00]);
  if ((b[0] & 0x80) !== 0) {
    b = Buffer.concat([Buffer.from([0x00]), b]);
  }
  return derTag(0x02, b);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derUtf8String(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number(p));
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    const encoded: number[] = [val & 0x7f];
    val >>>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const yy = pad2(date.getUTCFullYear() % 100);
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mi = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derExplicit(tagNum: number, inner: Buffer): Buffer {
  return derTag(0xa0 | tagNum, inner);
}

function derBoolean(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function buildName(cn: string): Buffer {
  // SEQUENCE { SET { SEQUENCE { OID 2.5.4.3 (CN), UTF8String cn } } }
  return derSequence([derSet([derSequence([derOid('2.5.4.3'), derUtf8String(cn)])])]);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function normalizeFingerprint(raw: string): string {
  return raw.replace(/:/g, '').trim().toUpperCase();
}

export function computeCertFingerprintSha256(certPemOrDer: string | Buffer): string {
  const x509 = new crypto.X509Certificate(certPemOrDer);
  return normalizeFingerprint(x509.fingerprint256);
}

export function generateSelfSignedEcCert(commonName = 'PhoneCam Desktop', validDays = 365): TlsCredentials {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  // ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2 (RFC 5758 omits NULL parameter)
  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')]);

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f; // ensure positive
  if (serialBytes[0] === 0) serialBytes[0] = 1;

  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now + validDays * 24 * 60 * 60 * 1000);

  const name = buildName(commonName);

  // X.509 v3 Extensions: BasicConstraints (cA=FALSE) + ExtendedKeyUsage (serverAuth, clientAuth)
  const extBasicConstraints = derSequence([
    derOid('2.5.29.19'),
    derBoolean(true),
    derOctetString(derSequence([])),
  ]);
  const extEku = derSequence([
    derOid('2.5.29.37'),
    derOctetString(derSequence([derOid('1.3.6.1.5.5.7.3.1'), derOid('1.3.6.1.5.5.7.3.2')])),
  ]);
  const extensions = derExplicit(3, derSequence([extBasicConstraints, extEku]));

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(Buffer.from([0x02]))), // version v3 (2)
    derInteger(serialBytes),
    sigAlg,
    name,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    name,
    spkiDer,
    extensions,
  ]);

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature)]);
  const certPem = derToPem('CERTIFICATE', certDer);
  const fingerprintSha256 = computeCertFingerprintSha256(certPem);

  return {
    key: keyPem,
    cert: certPem,
    fingerprintSha256,
    shortFingerprint: fingerprintSha256.slice(0, 16),
  };
}

export class TlsCertManager {
  private readonly keyPath: string;
  private readonly certPath: string;
  private cached: TlsCredentials | null = null;

  constructor(private readonly userDataDir: string, private readonly commonName = 'PhoneCam Desktop') {
    this.keyPath = path.join(userDataDir, 'tls-key.pem');
    this.certPath = path.join(userDataDir, 'tls-cert.pem');
  }

  getCredentials(): TlsCredentials {
    if (this.cached) return this.cached;

    try {
      if (fs.existsSync(this.keyPath) && fs.existsSync(this.certPath)) {
        const key = fs.readFileSync(this.keyPath, 'utf8');
        const cert = fs.readFileSync(this.certPath, 'utf8');
        const x509 = new crypto.X509Certificate(cert);
        const validToMs = Date.parse(x509.validTo);
        // Renew automatically if certificate expires within 14 days
        if (Number.isFinite(validToMs) && validToMs - Date.now() > 14 * 24 * 60 * 60 * 1000) {
          const fp = normalizeFingerprint(x509.fingerprint256);
          this.cached = {
            key,
            cert,
            fingerprintSha256: fp,
            shortFingerprint: fp.slice(0, 16),
          };
          return this.cached;
        }
      }
    } catch {
      // Regenerate below if corrupted
    }

    const generated = generateSelfSignedEcCert(this.commonName, 365);
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(this.keyPath, generated.key, { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(this.certPath, generated.cert, { encoding: 'utf8', mode: 0o644 });
    } catch {
      // Non-fatal: still usable in memory
    }
    this.cached = generated;
    return generated;
  }
}
