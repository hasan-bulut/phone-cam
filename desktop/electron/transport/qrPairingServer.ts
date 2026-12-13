import crypto from 'crypto';
import dgram from 'dgram';
import net from 'net';
import os from 'os';
import { EventEmitter } from 'events';
import { QrPairingInfo } from '../sharedTypes';
import { PACKET_CONTROL } from './phoneClient';

const HEADER_SIZE = 14;

export class QrPairingServer extends EventEmitter {
  private server: net.Server | null = null;
  private port = 9877;
  private token = '';
  private selectedIp = '';
  private userLockedIp = false;
  private defaultRouteIp: string | null = null;

  start(preferredPort = 9877) {
    this.stop();
    this.port = preferredPort;
    this.token = crypto.randomBytes(4).toString('hex');
    this.userLockedIp = false;

    const ips = this.detectLanIps();
    this.selectedIp = ips[0] || '127.0.0.1';
    void this.probeDefaultRouteIp();

    const srv = net.createServer((socket) => this.handleIncoming(socket));
    this.server = srv;

    srv.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && this.port < 9890) {
        this.port += 1;
        srv.listen(this.port, '0.0.0.0');
      }
    });

    srv.listen(this.port, '0.0.0.0');
  }

  /**
   * Uses a non-transmitting UDP route lookup against the OS routing table to find
   * the PC's true active outbound Wi-Fi/LAN IPv4 (avoiding virtual Ethernet / VPN adapters).
   */
  probeDefaultRouteIp(): Promise<string | null> {
    const probeTarget = (targetIp: string): Promise<string | null> =>
      new Promise((resolve) => {
        const sock = dgram.createSocket('udp4');
        let done = false;
        const finish = (ip: string | null) => {
          if (done) return;
          done = true;
          try {
            sock.close();
          } catch {
            // ignore
          }
          resolve(ip);
        };
        sock.once('error', () => finish(null));
        try {
          sock.connect(80, targetIp, () => {
            try {
              const addr = sock.address().address;
              if (addr && addr !== '0.0.0.0' && !addr.startsWith('127.') && !addr.startsWith('169.254.')) {
                finish(addr);
                return;
              }
            } catch {
              // ignore
            }
            finish(null);
          });
        } catch {
          finish(null);
        }
        setTimeout(() => finish(null), 500);
      });

    return probeTarget('1.1.1.1')
      .then((ip) => ip || probeTarget('8.8.8.8'))
      .then((ip) => {
        if (ip) {
          this.defaultRouteIp = ip;
          if (!this.userLockedIp) {
            const ranked = this.detectLanIps();
            this.selectedIp = ranked[0] || ip;
          }
        }
        return ip;
      });
  }

  detectLanIps(): string[] {
    const ifaces = os.networkInterfaces();
    const scored: Array<{ ip: string; score: number }> = [];

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs) continue;
      const lower = name.toLowerCase();
      const isVirtual =
        lower.includes('vethernet') ||
        lower.includes('wsl') ||
        lower.includes('docker') ||
        lower.includes('vmware') ||
        lower.includes('virtualbox') ||
        lower.includes('tailscale') ||
        lower.includes('zerotier') ||
        lower.includes('wireguard') ||
        lower.includes('nordlynx') ||
        lower.includes('tun') ||
        lower.includes('tap') ||
        lower.includes('bluetooth') ||
        lower.includes('loopback');

      const isWifi =
        lower.includes('wi-fi') ||
        lower.includes('wifi') ||
        lower.includes('wlan') ||
        lower.includes('wireless');

      for (const info of addrs) {
        if (info.family !== 'IPv4' || info.internal) continue;
        if (info.address.startsWith('169.254.')) continue;

        let score = 40;
        if (isVirtual) {
          score = 10;
        } else if (isWifi) {
          // QR pairing is a Wi-Fi workflow, so active Wi-Fi adapters always take priority over VPN/secondary Ethernet
          score = 110;
        } else if (lower === 'ethernet' || lower === 'wi-fi 2') {
          score = 80;
        } else if (info.address.startsWith('192.168.')) {
          score = 70;
        } else {
          // Secondary adapters like "Ethernet 2" (often USB RNDIS / VPN / TAP) rank below Wi-Fi
          score = 40;
        }
        if (this.defaultRouteIp && info.address === this.defaultRouteIp && !isVirtual) {
          score += 15;
        }

        scored.push({ ip: info.address, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const unique = Array.from(new Set(scored.map((s) => s.ip)));
    return unique.length > 0 ? unique : ['127.0.0.1'];
  }

  async getInfoAsync(): Promise<QrPairingInfo> {
    await this.probeDefaultRouteIp();
    return this.getInfo();
  }

  getInfo(): QrPairingInfo {
    const ips = this.detectLanIps();
    if (!this.userLockedIp) {
      this.selectedIp = ips[0] || '127.0.0.1';
    } else if (!ips.includes(this.selectedIp)) {
      this.selectedIp = ips[0] || '127.0.0.1';
    }
    // Primary IP first + up to 1 fallback IP so phone automatically fails over across Wi-Fi / LAN adapters
    const qrHosts = [this.selectedIp, ...ips.filter((ip) => ip !== this.selectedIp)].slice(0, 2);
    const uri = `pc://${qrHosts.join(',')}:${this.port}/${this.token}`;
    return {
      ips,
      selectedIp: this.selectedIp,
      port: this.port,
      token: this.token,
      uri,
    };
  }

  setSelectedIp(ip: string): QrPairingInfo {
    const ips = this.detectLanIps();
    if (ips.includes(ip)) {
      this.selectedIp = ip;
      this.userLockedIp = true;
    }
    return this.getInfo();
  }

  regenerateToken(): QrPairingInfo {
    this.token = crypto.randomBytes(4).toString('hex');
    return this.getInfo();
  }

  private handleIncoming(socket: net.Socket) {
    socket.setTimeout(8000);
    let buf: Buffer = Buffer.alloc(0);

    const onTimeout = () => {
      socket.destroy();
    };
    const onError = () => {
      socket.destroy();
    };
    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (buf.length < HEADER_SIZE) return;

      const type = buf.readUInt8(0);
      const payloadLen = buf.readUInt32BE(10);
      if (type !== PACKET_CONTROL || payloadLen <= 0 || payloadLen > 8192) {
        socket.destroy();
        return;
      }
      if (buf.length < HEADER_SIZE + payloadLen) return;

      const payload = buf.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen);
      const leftover = Buffer.from(buf.subarray(HEADER_SIZE + payloadLen));

      try {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.op === 'PAIR_HELLO' && msg.token === this.token) {
          socket.setTimeout(0);
          socket.removeListener('data', onData);
          socket.removeListener('timeout', onTimeout);
          socket.removeListener('error', onError);

          const remoteIp = (socket.remoteAddress || '').replace(/^::ffff:/, '');
          this.emit('paired', {
            socket,
            remoteIp,
            phoneName: String(msg.name || remoteIp || 'Android Phone'),
            leftover,
          });
          return;
        }
      } catch {
        // invalid pairing json
      }
      socket.destroy();
    };

    socket.on('timeout', onTimeout);
    socket.on('error', onError);
    socket.on('data', onData);
  }

  stop() {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }
}
