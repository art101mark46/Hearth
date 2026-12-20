import dgram from 'node:dgram';
import {
  DISCOVERY_MAGIC,
  MAX_DISCOVERY_DATAGRAM_BYTES,
  isDiscoverProbe,
  type DiscoverAnnounce,
} from '@hearth/protocol';
import { silentLogger, type Logger } from './log.js';

export interface DiscoveryResponderOptions {
  port: number;
  /** Builds the announce payload at reply time (name/port should be current). */
  getAnnounce: () => DiscoverAnnounce;
  logger?: Logger;
}

/**
 * Answers UDP discovery probes on the LAN.
 *
 * A client broadcasts `{magic, t:"discover"}` to the discovery port; the
 * server replies unicast to the sender with an announce datagram. Because the
 * reply is unicast, the client can trust the UDP source address as the
 * server's reachable IP — no guessing which interface the phone is on.
 */
export class DiscoveryResponder {
  private socket: dgram.Socket | null = null;
  private readonly logger: Logger;

  constructor(private readonly options: DiscoveryResponderOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  get port(): number {
    return this.options.port;
  }

  /** Starts listening. Returns the bound UDP port (useful when port 0 was requested). */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = socket;

      const onError = (err: Error) => {
        socket.removeListener('listening', onListening);
        this.socket = null;
        try {
          socket.close();
        } catch {
          /* already closed */
        }
        reject(err);
      };
      const onListening = () => {
        socket.removeListener('error', onError);
        const addr = socket.address();
        resolve(typeof addr === 'object' ? addr.port : this.options.port);
      };

      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.on('message', (msg, rinfo) => this.onMessage(socket, msg, rinfo));
      socket.bind(this.options.port, '0.0.0.0');
    });
  }

  private onMessage(socket: dgram.Socket, msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (msg.length > MAX_DISCOVERY_DATAGRAM_BYTES) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.toString('utf8'));
    } catch {
      return; // ignore garbage
    }
    if (!isDiscoverProbe(parsed) || parsed.magic !== DISCOVERY_MAGIC) return;
    let reply: Buffer;
    try {
      reply = Buffer.from(JSON.stringify(this.options.getAnnounce()), 'utf8');
    } catch (err) {
      this.logger.warn('failed to build discovery announce', err);
      return;
    }
    socket.send(reply, rinfo.port, rinfo.address, (err) => {
      if (err) this.logger.debug(`discovery reply to ${rinfo.address}:${rinfo.port} failed: ${err.message}`);
    });
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
