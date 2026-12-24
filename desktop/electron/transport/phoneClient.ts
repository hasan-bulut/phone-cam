import net from 'net';
import { EventEmitter } from 'events';
import { CameraSettings, DeviceCapabilities, TelemetryData } from '../sharedTypes';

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

export class PhoneClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private rxChunks: Buffer[] = [];
  private rxTotalBytes = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private connected = false;
  private handshakeReceived = false;
  private lastLatencyMs = 0;
  private lastRxTimeMs = 0;

  connect(host: string, port: number, pin = ''): Promise<void> {
    this.disconnect();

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
          sock.destroy(new Error('Connection timed out'));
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
        this.attachConnectedSocket(sock, pin);
        settled = true;
        resolve();
      });

      sock.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          if (this.socket === sock) {
            this.cleanupSocket();
          }
          reject(err);
        } else if (this.socket === sock) {
          this.emit('error', err.message);
        }
      });
    });
  }

  private attachConnectedSocket(sock: net.Socket, pin: string) {
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 3000);
    this.connected = true;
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
          this.emit(
            'error',
            'Telefondaki PhoneCam uygulamasına ulaşılamadı. Uygulamanın telefonda açık olduğundan emin olun.'
          );
        }
        this.emit('disconnected');
      }
    });

    this.sendControl({
      op: 'HELLO',
      clientName: 'PhoneCam Studio',
      protocolVersion: 1,
      pin,
    });

    this.startPingLoop();
    this.emit('connected');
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
        this.emit('error', `Protocol framing error (invalid payload size ${payloadLen})`);
        this.forceDisconnect();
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
        this.forceDisconnect();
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
        this.forceDisconnect();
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
      this.forceDisconnect();
    }
  }

  sendControl(obj: Record<string, unknown>) {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    this.writePacket(PACKET_CONTROL, 0, Math.floor(performance.now() * 1000), payload);
  }

  sendPin(pin: string) {
    this.sendControl({
      op: 'HELLO',
      clientName: 'PhoneCam Studio',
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
        this.emit('error', 'Telefonla bağlantı koptu (yanıt alınamıyor)');
        this.forceDisconnect();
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
    this.rxChunks = [];
    this.rxTotalBytes = 0;
    this.socket = null;
  }

  private forceDisconnect() {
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
      this.emit('disconnected');
    }
  }

  disconnect() {
    const sock = this.socket;
    if (sock && this.connected && !sock.destroyed) {
      try {
        // Send graceful BYE so Android disconnects immediately (<20ms)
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
