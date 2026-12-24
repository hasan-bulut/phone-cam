import net from 'net';
import tls from 'tls';
import { EventEmitter } from 'events';
import { CameraSettings, DeviceCapabilities, ErrorCode, TelemetryData } from '../sharedTypes';
import { normalizeFingerprint } from '../security/tlsCertManager';

export const PACKET_VIDEO = 0x01;
export const PACKET_AUDIO = 0x02;
export const PACKET_CONTROL = 0x03;
export const PACKET_PING = 0x04;
export const PACKET_PONG = 0x05;
export const PACKET_BYE = 0x06;

export const VIDEO_FLAG_CONFIG = 0x01;
export const VIDEO_FLAG_KEYFRAME = 0x02;
export const VIDEO_FLAG_HEVC = 0x04;

export const AUDIO_FLAG_STEREO = 0x01;

const HEADER_SIZE = 14;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const PING_INTERVAL_MS = 1000;
const RX_WATCHDOG_TIMEOUT_MS = 8000;

export interface VideoPacketEvent {
  flags: number;
  timestampUs: number;
  data: Buffer;
}

export interface AudioPacketEvent {
  flags: number;
  timestampUs: number;
  data: Buffer;
}

export interface ConnectOptions {
  useTls?: boolean;
  expectedFingerprint?: string;
}

export interface DisconnectedEvent {
  reason: 'user' | 'peer_bye' | 'error' | 'timeout';
  errorCode?: ErrorCode;
  error?: string;
}

export class PhoneClient extends EventEmitter {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private rxChunks: Buffer[] = [];
  private rxTotalBytes = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private connected = false;
  private handshakeReceived = false;
  private encrypted = false;
  private tlsFingerprint: string | undefined = undefined;
  private lastLatencyMs = 0;
  private lastRxTimeMs = 0;

  async connect(host: string, port: number, pin = '', opts?: ConnectOptions): Promise<{ encrypted: boolean; tlsFingerprint?: string }> {
    this.disconnect();

    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const wantTls = opts?.useTls !== undefined ? opts.useTls : !isLoopback;

    if (wantTls) {
      try {
        return await this.connectTls(host, port, pin, opts?.expectedFingerprint);
      } catch (err) {
        const code = (err as { errorCode?: ErrorCode })?.errorCode;
        // Never downgrade if the caller pinned a fingerprint or hit an explicit mismatch
        if (code === 'ERR_TLS_FINGERPRINT_MISMATCH' || opts?.expectedFingerprint) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isPlainPeerFallback =
          /wrong version number|packet length too long|ssl|tls|ECONNRESET|socket hang up/i.test(msg);
        if (!isPlainPeerFallback) {
          throw err;
        }
        // Older Android peer without TLS enabled on port 9876 — gracefully fall back to plain TCP
        return await this.connectPlainTcp(host, port, pin);
      }
    }

    return await this.connectPlainTcp(host, port, pin);
  }

  private connectTls(
    host: string,
    port: number,
    pin: string,
    expectedFingerprint?: string
  ): Promise<{ encrypted: boolean; tlsFingerprint?: string }> {
    return new Promise((resolve, reject) => {
      const sock = tls.connect({
        host,
        port,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
      });
      this.socket = sock;
      this.rxChunks = [];
      this.rxTotalBytes = 0;
      this.handshakeReceived = false;

      let settled = false;

      sock.setTimeout(6000);
      sock.on('timeout', () => {
        if (this.socket !== sock) return;
        if (!this.connected) {
          const err = Object.assign(new Error('Connection timed out'), {
            errorCode: 'ERR_CONNECTION_TIMEOUT' as ErrorCode,
          });
          sock.destroy(err);
        }
      });

      sock.on('secureConnect', () => {
        if (this.socket !== sock) {
          if (!settled) {
            settled = true;
            reject(new Error('Connection superseded'));
          }
          return;
        }
        const peerCert = sock.getPeerCertificate();
        const fp = peerCert?.fingerprint256 ? normalizeFingerprint(peerCert.fingerprint256) : undefined;
        if (expectedFingerprint && fp) {
          const expectedNorm = normalizeFingerprint(expectedFingerprint);
          if (!fp.startsWith(expectedNorm) && fp !== expectedNorm) {
            settled = true;
            this.cleanupSocket();
            sock.destroy();
            reject(
              Object.assign(new Error('TLS certificate fingerprint mismatch'), {
                errorCode: 'ERR_TLS_FINGERPRINT_MISMATCH' as ErrorCode,
              })
            );
            return;
          }
        }
        sock.setTimeout(0);
        this.attachConnectedSocket(sock, pin, true, fp);
        settled = true;
        resolve({ encrypted: true, tlsFingerprint: fp });
      });

      sock.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          if (this.socket === sock) {
            this.cleanupSocket();
          }
          reject(err);
        } else if (this.socket === sock) {
          this.emit('error', { errorCode: 'ERR_CONNECTION_LOST' as ErrorCode, message: err.message });
        }
      });
    });
  }

  private connectPlainTcp(
    host: string,
    port: number,
    pin: string
  ): Promise<{ encrypted: boolean; tlsFingerprint?: string }> {
    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      this.socket = sock;
      this.rxChunks = [];
      this.rxTotalBytes = 0;
      this.handshakeReceived = false;

      let settled = false;

      sock.setTimeout(6000);
      sock.on('timeout', () => {
        if (this.socket !== sock) return;
        if (!this.connected) {
          const err = Object.assign(new Error('Connection timed out'), {
            errorCode: 'ERR_CONNECTION_TIMEOUT' as ErrorCode,
          });
          sock.destroy(err);
        }
      });

      sock.connect(port, host, () => {
        if (this.socket !== sock) {
          if (!settled) {
            settled = true;
            reject(new Error('Connection superseded'));
          }
          return;
        }
        sock.setTimeout(0);
        this.attachConnectedSocket(sock, pin, false, undefined);
        settled = true;
        resolve({ encrypted: false, tlsFingerprint: undefined });
      });

      sock.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          if (this.socket === sock) {
            this.cleanupSocket();
          }
          reject(err);
        } else if (this.socket === sock) {
          this.emit('error', { errorCode: 'ERR_CONNECTION_LOST' as ErrorCode, message: err.message });
        }
      });
    });
  }

  attachAcceptedSocket(
    sock: net.Socket | tls.TLSSocket,
    opts: { encrypted: boolean; tlsFingerprint?: string; leftover?: Buffer }
  ) {
    this.disconnect();
    this.socket = sock;
    this.rxChunks = [];
    this.rxTotalBytes = 0;
    this.handshakeReceived = false;

    sock.on('error', (err: Error) => {
      if (this.socket === sock) {
        this.emit('error', { errorCode: 'ERR_CONNECTION_LOST' as ErrorCode, message: err.message });
      }
    });

    this.attachConnectedSocket(sock, '', opts.encrypted, opts.tlsFingerprint);
    if (opts.leftover && opts.leftover.length > 0) {
      this.onRawData(opts.leftover);
    }
  }

  private attachConnectedSocket(
    sock: net.Socket | tls.TLSSocket,
    pin: string,
    encrypted: boolean,
    tlsFingerprint?: string
  ) {
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 3000);
    this.connected = true;
    this.encrypted = encrypted;
    this.tlsFingerprint = tlsFingerprint;
    this.lastRxTimeMs = Date.now();

    sock.on('data', (chunk: Buffer) => {
      if (this.socket !== sock) return;
      this.onRawData(chunk);
    });

    sock.on('close', () => {
      if (this.socket !== sock) return;
      const wasConnected = this.connected;
      const hadHandshake = this.handshakeReceived;
      this.cleanupSocket();
      if (wasConnected) {
        if (!hadHandshake) {
          this.emit('disconnected', {
            reason: 'error',
            errorCode: 'ERR_PHONE_APP_NOT_RUNNING',
            error: 'Telefondaki PhoneCam uygulamasına ulaşılamadı. Uygulamanın telefonda açık olduğundan emin olun.',
          } as DisconnectedEvent);
        } else {
          this.emit('disconnected', {
            reason: 'error',
            errorCode: 'ERR_CONNECTION_LOST',
          } as DisconnectedEvent);
        }
      }
    });

    this.sendControl({
      op: 'HELLO',
      clientName: 'PhoneCam Desktop',
      protocolVersion: 1,
      pin,
    });

    this.startPingLoop();
    this.emit('connected', { encrypted, tlsFingerprint });
  }

  getConnectionSecurity(): { encrypted: boolean; tlsFingerprint?: string } {
    return { encrypted: this.encrypted, tlsFingerprint: this.tlsFingerprint };
  }

  private peekHeader(): { type: number; flags: number; tsBig: bigint; payloadLen: number } {
    if (this.rxChunks.length === 1 || this.rxChunks[0].length >= HEADER_SIZE) {
      const first = this.rxChunks[0];
      return {
        type: first.readUInt8(0),
        flags: first.readUInt8(1),
        tsBig: first.readBigInt64BE(2),
        payloadLen: first.readUInt32BE(10),
      };
    }
    const hdr = Buffer.allocUnsafe(HEADER_SIZE);
    let copied = 0;
    for (const c of this.rxChunks) {
      const take = Math.min(c.length, HEADER_SIZE - copied);
      c.copy(hdr, copied, 0, take);
      copied += take;
      if (copied >= HEADER_SIZE) break;
    }
    return {
      type: hdr.readUInt8(0),
      flags: hdr.readUInt8(1),
      tsBig: hdr.readBigInt64BE(2),
      payloadLen: hdr.readUInt32BE(10),
    };
  }

  private consumeBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    if (this.rxChunks.length > 0 && this.rxChunks[0].length >= count) {
      const first = this.rxChunks[0];
      const out = Buffer.from(first.subarray(0, count));
      if (first.length === count) {
        this.rxChunks.shift();
      } else {
        this.rxChunks[0] = first.subarray(count);
      }
      this.rxTotalBytes -= count;
      return out;
    }

    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count && this.rxChunks.length > 0) {
      const first = this.rxChunks[0];
      const take = Math.min(first.length, count - offset);
      first.copy(out, offset, 0, take);
      offset += take;
      if (take === first.length) {
        this.rxChunks.shift();
      } else {
        this.rxChunks[0] = first.subarray(take);
      }
    }
    this.rxTotalBytes -= count;
    return out;
  }

  private skipBytes(count: number) {
    let remaining = count;
    while (remaining > 0 && this.rxChunks.length > 0) {
      const first = this.rxChunks[0];
      if (first.length <= remaining) {
        remaining -= first.length;
        this.rxChunks.shift();
      } else {
        this.rxChunks[0] = first.subarray(remaining);
        remaining = 0;
      }
    }
    this.rxTotalBytes -= count;
  }

  private onRawData(chunk: Buffer) {
    this.lastRxTimeMs = Date.now();
    if (chunk.length > 0) {
      this.rxChunks.push(chunk);
      this.rxTotalBytes += chunk.length;
    }

    while (this.rxTotalBytes >= HEADER_SIZE) {
      const { type, flags, tsBig, payloadLen } = this.peekHeader();

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.forceDisconnect('error', 'ERR_PROTOCOL_FRAMING', `Protocol framing error (invalid payload size ${payloadLen})`);
        return;
      }

      if (this.rxTotalBytes < HEADER_SIZE + payloadLen) {
        return;
      }

      this.skipBytes(HEADER_SIZE);
      const payload = this.consumeBytes(payloadLen);
      const timestampUs = Number(tsBig);
      this.handlePacket(type, flags, timestampUs, payload);
    }
  }

  private handlePacket(type: number, flags: number, timestampUs: number, payload: Buffer) {
    switch (type) {
      case PACKET_VIDEO:
        this.emit('video', { flags, timestampUs, data: payload } as VideoPacketEvent);
        break;
      case PACKET_AUDIO:
        this.emit('audio', { flags, timestampUs, data: payload } as AudioPacketEvent);
        break;
      case PACKET_CONTROL:
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          this.handleControlMessage(msg);
        } catch {
          // ignore malformed control json
        }
        break;
      case PACKET_PONG: {
        const nowUs = Math.floor(performance.now() * 1000);
        const rttMs = Math.max(0, Math.round((nowUs - timestampUs) / 1000));
        this.lastLatencyMs = rttMs;
        this.emit('latency', rttMs);
        break;
      }
      case PACKET_BYE:
        this.forceDisconnect('peer_bye');
        break;
    }
  }

  private handleControlMessage(msg: Record<string, unknown>) {
    switch (msg.op) {
      case 'AUTH_REQUIRED':
        this.handshakeReceived = true;
        this.emit('auth_required', msg.reason as string);
        break;
      case 'CAPABILITIES':
        this.handshakeReceived = true;
        this.emit('capabilities', msg as unknown as DeviceCapabilities);
        break;
      case 'STATE_SYNC':
        this.emit('state_sync', {
          streaming: Boolean(msg.streaming),
          settings: msg.settings as CameraSettings,
        });
        break;
      case 'TELEMETRY': {
        const tel = msg as unknown as TelemetryData;
        tel.latencyMs = this.lastLatencyMs;
        this.emit('telemetry', tel);
        break;
      }
      case 'DISCONNECT':
        this.forceDisconnect('peer_bye');
        break;
      case 'ERROR':
        this.emit('phone_error', {
          code: String(msg.code || 'ERROR'),
          message: String(msg.message || 'Unknown error'),
        });
        break;
    }
  }

  private writePacket(type: number, flags: number, timestampUs: number, payload: Buffer) {
    if (!this.socket || !this.connected || this.socket.destroyed) return;
    try {
      const frame = Buffer.allocUnsafe(HEADER_SIZE + payload.length);
      frame.writeUInt8(type, 0);
      frame.writeUInt8(flags, 1);
      frame.writeBigInt64BE(BigInt(Math.max(0, Math.floor(timestampUs))), 2);
      frame.writeUInt32BE(payload.length, 10);
      if (payload.length > 0) {
        payload.copy(frame, HEADER_SIZE);
      }
      this.socket.write(frame);
    } catch {
      this.forceDisconnect('error', 'ERR_CONNECTION_LOST');
    }
  }

  sendControl(obj: Record<string, unknown>) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    this.writePacket(PACKET_CONTROL, 0, Math.floor(performance.now() * 1000), payload);
  }

  sendPin(pin: string) {
    this.sendControl({
      op: 'HELLO',
      clientName: 'PhoneCam Desktop',
      protocolVersion: 1,
      pin,
    });
  }

  startStream(settings?: Partial<CameraSettings>) {
    this.sendControl(settings ? { op: 'START_STREAM', settings } : { op: 'START_STREAM' });
  }

  stopStream() {
    this.sendControl({ op: 'STOP_STREAM' });
  }

  setParams(params: Partial<CameraSettings>) {
    this.sendControl({ op: 'SET_PARAMS', params });
  }

  tapFocus(x: number, y: number) {
    this.sendControl({ op: 'TAP_FOCUS', x, y });
  }

  requestKeyframe() {
    this.sendControl({ op: 'REQUEST_KEYFRAME' });
  }

  private startPingLoop() {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (this.connected && Date.now() - this.lastRxTimeMs > RX_WATCHDOG_TIMEOUT_MS) {
        this.forceDisconnect(
          'timeout',
          'ERR_CONNECTION_TIMEOUT',
          'Telefonla bağlantı koptu (yanıt alınamıyor)'
        );
        return;
      }
      const nowUs = Math.floor(performance.now() * 1000);
      this.writePacket(PACKET_PING, 0, nowUs, Buffer.alloc(0));
    }, PING_INTERVAL_MS);
  }

  private stopPingLoop() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private cleanupSocket() {
    this.stopPingLoop();
    this.connected = false;
    this.handshakeReceived = false;
    this.encrypted = false;
    this.tlsFingerprint = undefined;
    this.rxChunks = [];
    this.rxTotalBytes = 0;
    this.socket = null;
  }

  private forceDisconnect(reason: DisconnectedEvent['reason'], errorCode?: ErrorCode, error?: string) {
    const wasConnected = this.connected;
    const sock = this.socket;
    this.cleanupSocket();
    if (sock) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    if (wasConnected) {
      this.emit('disconnected', { reason, errorCode, error } as DisconnectedEvent);
    }
  }

  disconnect() {
    const sock = this.socket;
    if (sock && this.connected && !sock.destroyed) {
      try {
        this.writePacket(PACKET_BYE, 0, Math.floor(performance.now() * 1000), Buffer.alloc(0));
      } catch {
        // ignore
      }
    }
    this.cleanupSocket();
    if (sock) {
      try {
        sock.end();
        setTimeout(() => {
          try { sock.destroy(); } catch { /* ignore */ }
        }, 120);
      } catch {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }
  }

  isConnected(): boolean {
    return this.connected;
  }
}
