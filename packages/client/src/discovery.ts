/**
 * Node.js LAN discovery for Hearth servers. Browser pages cannot send UDP, so
 * this entry point is for Node (tools, bots, Electron, tests) and any other
 * runtime with `node:dgram`.
 */
import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import {
  DEFAULT_DISCOVERY_PORT,
  DISCOVERY_MAGIC,
  MAX_DISCOVERY_DATAGRAM_BYTES,
  isDiscoverAnnounce,
  type DiscoverAnnounce,
  type DiscoverProbe,
} from '@hearth/protocol';

export interface DiscoveredServer extends DiscoverAnnounce {
  /** Source address of the reply: the server's IP as reachable from this device. */
  host: string;
  /** Ready-to-use WebSocket URL, e.g. ws://192.168.1.20:8080/ws */
  wsUrl: string;
  /** Ready-to-use status page URL, e.g. http://192.168.1.20:8080/ */
  httpUrl: string;
}

export interface DiscoverOptions {
  /** UDP discovery port the server listens on. Default 41234. */
  port?: number;
  /** How long to wait for replies. Default 1500 ms. */
  timeoutMs?: number;
  /** Extra unicast addresses to probe (useful in tests or when broadcasts are filtered). */
  hosts?: string[];
  /** Abort early; resolves with whatever was found so far. */
  signal?: AbortSignal;
}

function broadcastAddresses(): string[] {
  const out = new Set<string>(['255.255.255.255']);
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4 || ip.some(Number.isNaN) || mask.some(Number.isNaN)) continue;
      const bcast = ip.map((o, i) => (o | (~mask[i]! & 0xff)) & 0xff).join('.');
      out.add(bcast);
    }
  }
  return [...out];
}

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Broadcast a discovery probe on the local network and collect the Hearth
 * servers that answer. Resolves with a (possibly empty) list after `timeoutMs`.
 */
export function discover(options: DiscoverOptions = {}): Promise<DiscoveredServer[]> {
  const port = options.port ?? DEFAULT_DISCOVERY_PORT;
  const timeoutMs = options.timeoutMs ?? 1500;
  const probe: Buffer = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, t: 'discover' } satisfies DiscoverProbe), 'utf8');

  return new Promise<DiscoveredServer[]>((resolve, reject) => {
    const found = new Map<string, DiscoveredServer>();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', finish);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve([...found.values()]);
    };

    const timer = setTimeout(finish, timeoutMs);
    options.signal?.addEventListener('abort', finish, { once: true });

    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', finish);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(err);
    });

    socket.on('message', (msg, rinfo) => {
      if (msg.length > MAX_DISCOVERY_DATAGRAM_BYTES) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.toString('utf8'));
      } catch {
        return;
      }
      if (!isDiscoverAnnounce(parsed) || parsed.magic !== DISCOVERY_MAGIC) return;
      const host = rinfo.address;
      // One server may answer on several of our probes (limited broadcast and the
      // subnet broadcast both loop back). Keep the first reply per server.
      const key = `${parsed.id}@${parsed.port}`;
      if (found.has(key)) return;
      const bracketed = urlHost(host);
      found.set(key, {
        ...parsed,
        host,
        wsUrl: `ws://${bracketed}:${parsed.port}${parsed.path.startsWith('/') ? parsed.path : '/' + parsed.path}`,
        httpUrl: `http://${bracketed}:${parsed.port}/`,
      });
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        /* some environments disallow it; unicast hosts may still work */
      }
      const targets = new Set<string>([...broadcastAddresses(), ...(options.hosts ?? [])]);
      for (const target of targets) {
        socket.send(probe, port, target, () => {
          /* ignore per-target send errors (e.g. no route to an interface broadcast) */
        });
      }
    });
  });
}
