import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_PRESENCE_GRACE_MS,
  DISCOVERY_MAGIC,
  ErrorCodes,
  MAX_CHANNELS_PER_REQUEST,
  PROTOCOL_VERSION,
  VERSION,
  WS_PATH,
  isDiscoverProbe,
  isValidChannel,
  type ClientFrame,
  type DeviceInfo,
  type DiscoverAnnounce,
  type ErrorCode,
  type PresenceAction,
  type ServerFrame,
  type ServerIdentity,
} from '@hearth/protocol';
import { DiscoveryResponder } from './discovery.js';
import { consoleLogger, silentLogger, type Logger } from './log.js';
import { serveStatic } from './static.js';
import { renderStatusPage } from './status-page.js';

const UUID_PATTERN = /^[A-Za-z0-9_.:@-]{1,64}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const VERSION_STRING = `node-${VERSION}`;
/** packages/client/dist — same relative location from src/ and dist/. */
const SDK_DIR = fileURLToPath(new URL('../../client/dist/', import.meta.url));

export interface HearthServerOptions {
  /** TCP port for HTTP + WebSocket. Default 8080. Use 0 for an ephemeral port. */
  port?: number;
  /** Interface to bind. Default 0.0.0.0 (all interfaces). */
  host?: string;
  /** Friendly name shown to clients and in discovery replies. */
  name?: string;
  /** Stable server id. Default: random per start. */
  id?: string;
  /** Shared passcode clients must send in `hello.secret`. Empty/undefined disables auth. */
  secret?: string;
  /** UDP discovery: `false` disables it. Default port 41234. */
  discovery?: boolean | { port?: number };
  heartbeatIntervalMs?: number;
  presenceGraceMs?: number;
  maxPayloadBytes?: number;
  /** How long a new socket may stay silent before saying hello. Default 5000. */
  helloTimeoutMs?: number;
  /** Directory of static files served from `/` (e.g. a demo page or your games). */
  staticDir?: string;
  logger?: Logger;
}

interface ResolvedConfig {
  host: string;
  port: number;
  name: string;
  id: string;
  secret: string | null;
  heartbeatIntervalMs: number;
  presenceGraceMs: number;
  maxPayloadBytes: number;
  helloTimeoutMs: number;
  discovery: { enabled: boolean; port: number };
  staticDir: string | null;
}

export interface HearthAddress {
  host: string;
  port: number;
  /** e.g. `http://192.168.1.20:8080` */
  url: string;
  /** e.g. `ws://192.168.1.20:8080/ws` */
  wsUrl: string;
}

export interface HealthChannel {
  name: string;
  occupancy: number;
  subscribers: number;
}

export interface HealthDevice {
  uuid: string;
  name?: string;
  device?: string;
  app?: string;
  channels: string[];
  connections: number;
}

export interface HealthReport {
  ok: true;
  id: string;
  name: string;
  version: string;
  protocol: number;
  startedAt: number;
  uptimeMs: number;
  wsPath: string;
  authRequired: boolean;
  connections: number;
  discovery: { enabled: boolean; port: number } | false;
  channels: HealthChannel[];
  devices: HealthDevice[];
}

interface Connection {
  id: number;
  ws: WebSocket;
  device: DeviceInfo | null;
  channels: Set<string>;
  /** Liveness for heartbeat: true once a pong (or hello) was seen since last ping. */
  alive: boolean;
  helloTimer: NodeJS.Timeout | null;
  /** Presence action to report when this connection closes. */
  closeAction: PresenceAction | null;
  closed: boolean;
}

interface Member {
  uuid: string;
  name?: string;
  device?: string;
  app?: string;
  state?: unknown;
}

interface ChannelState {
  /** uuid -> its live connections subscribed to this channel. */
  subscribers: Map<string, Set<Connection>>;
  /** Devices currently present in the channel (includes ones in their leave grace period). */
  members: Map<string, Member>;
  /** uuid -> timer that will publish the delayed leave event. */
  pendingLeaves: Map<string, NodeJS.Timeout>;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function secretsMatch(provided: string, expected: string): boolean {
  // Hash both sides first so timingSafeEqual always gets equal-length buffers.
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function parseChannels(
  value: unknown,
): { ok: true; channels: string[] } | { ok: false; code: ErrorCode; message: string } {
  if (!Array.isArray(value)) {
    return { ok: false, code: ErrorCodes.BAD_FRAME, message: 'channels must be an array of channel names' };
  }
  if (value.length > MAX_CHANNELS_PER_REQUEST) {
    return {
      ok: false,
      code: ErrorCodes.TOO_MANY_CHANNELS,
      message: `at most ${MAX_CHANNELS_PER_REQUEST} channels per request`,
    };
  }
  const seen = new Set<string>();
  const channels: string[] = [];
  for (const c of value) {
    if (!isValidChannel(c)) {
      return {
        ok: false,
        code: ErrorCodes.INVALID_CHANNEL,
        message: `invalid channel name ${JSON.stringify(c)?.slice(0, 80)} (allowed: A-Z a-z 0-9 . _ : ~ - ; 1-128 chars)`,
      };
    }
    if (!seen.has(c)) {
      seen.add(c);
      channels.push(c);
    }
  }
  return { ok: true, channels };
}

function requestId(f: Record<string, unknown>): string | null {
  return typeof f.id === 'string' && REQUEST_ID_PATTERN.test(f.id) ? f.id : null;
}

function memberFromDevice(device: DeviceInfo): Member {
  return {
    uuid: device.uuid,
    ...(device.name !== undefined ? { name: device.name } : {}),
    ...(device.device !== undefined ? { device: device.device } : {}),
    ...(device.app !== undefined ? { app: device.app } : {}),
    ...(device.state !== undefined ? { state: device.state } : {}),
  };
}

function publicDevice(member: Member): DeviceInfo {
  // Presence/message `from` omits the arbitrary state blob.
  return {
    uuid: member.uuid,
    ...(member.name !== undefined ? { name: member.name } : {}),
    ...(member.device !== undefined ? { device: member.device } : {}),
    ...(member.app !== undefined ? { app: member.app } : {}),
  };
}

/**
 * The Hearth server: pub/sub, presence, and a small HTTP status API.
 *
 * Use `createHearthServer(options)` then `await server.start()`.
 */
export class HearthServer {
  private readonly config: ResolvedConfig;
  private readonly logger: Logger;

  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private discoveryResponder: DiscoveryResponder | null = null;
  private discoveryPort: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private readonly connections = new Set<Connection>();
  private readonly channels = new Map<string, ChannelState>();
  private nextConnectionId = 1;

  private state: 'stopped' | 'starting' | 'running' | 'stopping' = 'stopped';
  private starting: Promise<void> | null = null;
  private boundPort = 0;
  private startedAt = 0;

  private timetokenLast = 0n;
  private timetokenSeq = 0;

  constructor(options: HearthServerOptions = {}) {
    const secret = options.secret !== undefined && options.secret !== '' ? options.secret : null;
    const discovery = options.discovery ?? true;
    this.config = {
      host: options.host ?? '0.0.0.0',
      port: options.port ?? DEFAULT_HTTP_PORT,
      name: (options.name ?? 'Hearth').trim() || 'Hearth',
      id: options.id ?? randomUUID(),
      secret,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      presenceGraceMs: options.presenceGraceMs ?? DEFAULT_PRESENCE_GRACE_MS,
      maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
      helloTimeoutMs: options.helloTimeoutMs ?? 5_000,
      discovery: {
        enabled: discovery !== false,
        port: typeof discovery === 'object' ? discovery.port ?? DEFAULT_DISCOVERY_PORT : DEFAULT_DISCOVERY_PORT,
      },
      staticDir: options.staticDir ?? null,
    };
    this.logger = options.logger ?? silentLogger;
  }

  get running(): boolean {
    return this.state === 'running';
  }

  get identity(): ServerIdentity {
    return { id: this.config.id, name: this.config.name, version: VERSION_STRING };
  }

  /** Address clients should use. Before start(), port is the configured port (host 127.0.0.1). */
  address(): HearthAddress {
    const port = this.boundPort || this.config.port;
    const host = this.config.host === '0.0.0.0' || this.config.host === '::' ? '127.0.0.1' : this.config.host;
    return {
      host,
      port,
      url: `http://${host}:${port}`,
      wsUrl: `ws://${host}:${port}${WS_PATH}`,
    };
  }

  getDiscoveryPort(): number | null {
    return this.discoveryResponder ? this.discoveryPort : null;
  }

  async start(): Promise<void> {
    if (this.state === 'running') return;
    if (this.starting) return this.starting;
    this.state = 'starting';
    this.starting = this.doStart().catch((err) => {
      this.state = 'stopped';
      this.starting = null;
      throw err;
    });
    await this.starting;
  }

  private async doStart(): Promise<void> {
    const cfg = this.config;
    this.timetokenLast = 0n;
    this.timetokenSeq = 0;
    this.channels.clear();

    const httpServer = createHttpServer((req, res) => {
      this.handleHttp(req, res).catch((err) => {
        this.logger.error('HTTP handler failed', err);
        if (!res.headersSent) jsonResponse(res, 500, { ok: false, error: 'internal error' });
        else res.end();
      });
    });
    httpServer.on('clientError', (_err, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* socket already gone */
      }
    });

    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: cfg.maxPayloadBytes,
      clientTracking: false,
    });

    httpServer.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        /* fall through to 404 */
      }
      if (pathname !== WS_PATH) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(cfg.port, cfg.host);
    });

    const addr = httpServer.address() as AddressInfo | null;
    this.boundPort = addr ? addr.port : cfg.port;
    this.httpServer = httpServer;
    this.wss = wss;
    this.startedAt = Date.now();
    this.state = 'running';

    this.heartbeatTimer = setInterval(() => this.heartbeat(), cfg.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    if (cfg.discovery.enabled) {
      const responder = new DiscoveryResponder({
        port: cfg.discovery.port,
        getAnnounce: () => this.announce(),
        logger: this.logger,
      });
      try {
        this.discoveryPort = await responder.start();
        this.discoveryResponder = responder;
      } catch (err) {
        this.logger.warn(
          `LAN discovery disabled: could not bind UDP port ${cfg.discovery.port} (${(err as Error).message})`,
        );
      }
    }

    this.logger.info(
      `"${cfg.name}" listening on ${cfg.host}:${this.boundPort}${WS_PATH}` +
        (this.discoveryResponder ? `, discovery UDP ${this.discoveryPort}` : ', discovery off'),
    );
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    if (this.state === 'starting' && this.starting) {
      try {
        await this.starting;
      } catch {
        return;
      }
    }
    if (this.state !== 'running') return;
    this.state = 'stopping';

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const state of this.channels.values()) {
      for (const timer of state.pendingLeaves.values()) clearTimeout(timer);
    }

    for (const conn of this.connections) {
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      conn.closed = true;
      try {
        conn.ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    this.channels.clear();

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      try {
        wss.close();
      } catch {
        /* ignore */
      }
    }

    const httpServer = this.httpServer;
    this.httpServer = null;
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        try {
          httpServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    const responder = this.discoveryResponder;
    this.discoveryResponder = null;
    this.discoveryPort = null;
    if (responder) await responder.stop();

    this.boundPort = 0;
    this.starting = null;
    this.state = 'stopped';
    this.logger.info('server stopped');
  }

  // -------------------------------------------------------------------------
  // Observability
  // -------------------------------------------------------------------------

  health(): HealthReport {
    const channelReports: HealthChannel[] = [];
    for (const [name, state] of this.channels) {
      if (state.members.size === 0 && state.subscribers.size === 0) continue;
      let subscribers = 0;
      for (const set of state.subscribers.values()) subscribers += set.size;
      channelReports.push({ name, occupancy: state.members.size, subscribers });
    }
    channelReports.sort((a, b) => a.name.localeCompare(b.name));

    const devicesByUuid = new Map<string, HealthDevice>();
    for (const conn of this.connections) {
      if (!conn.device || conn.closed) continue;
      let d = devicesByUuid.get(conn.device.uuid);
      if (!d) {
        d = {
          uuid: conn.device.uuid,
          ...(conn.device.name !== undefined ? { name: conn.device.name } : {}),
          ...(conn.device.device !== undefined ? { device: conn.device.device } : {}),
          ...(conn.device.app !== undefined ? { app: conn.device.app } : {}),
          channels: [],
          connections: 0,
        };
        devicesByUuid.set(conn.device.uuid, d);
      }
      d.connections += 1;
      for (const ch of conn.channels) if (!d.channels.includes(ch)) d.channels.push(ch);
    }
    const devices = [...devicesByUuid.values()];
    for (const d of devices) d.channels.sort();

    return {
      ok: true,
      id: this.config.id,
      name: this.config.name,
      version: VERSION_STRING,
      protocol: PROTOCOL_VERSION,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      wsPath: WS_PATH,
      authRequired: this.config.secret !== null,
      connections: devicesByUuid.size === 0 ? 0 : [...this.connections].filter((c) => c.device && !c.closed).length,
      discovery: this.discoveryResponder
        ? { enabled: true, port: this.discoveryPort ?? this.config.discovery.port }
        : false,
      channels: channelReports,
      devices,
    };
  }

  private announce(): DiscoverAnnounce {
    return {
      magic: DISCOVERY_MAGIC,
      t: 'announce',
      id: this.config.id,
      name: this.config.name,
      port: this.boundPort,
      path: WS_PATH,
      protocol: PROTOCOL_VERSION,
      version: VERSION_STRING,
      auth: this.config.secret !== null,
    };
  }

  private nextTimetoken(): string {
    let tt = BigInt(Date.now()) * 10000n + BigInt(this.timetokenSeq);
    this.timetokenSeq = (this.timetokenSeq + 1) % 10000;
    if (tt <= this.timetokenLast) tt = this.timetokenLast + 1n;
    this.timetokenLast = tt;
    return tt.toString();
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (url.pathname === '/health') {
        jsonResponse(res, 200, this.health());
        return;
      }
      if (url.pathname === '/info') {
        jsonResponse(res, 200, {
          ok: true,
          id: this.config.id,
          name: this.config.name,
          version: VERSION_STRING,
          protocol: PROTOCOL_VERSION,
          wsPath: WS_PATH,
          authRequired: this.config.secret !== null,
        });
        return;
      }
      if (url.pathname === '/ws') {
        jsonResponse(res, 426, { ok: false, error: 'Upgrade Required: connect with a WebSocket client to /ws' });
        return;
      }
      if (url.pathname === '/sdk/hearth.js') {
        // The browser build of the client SDK, so pages served from here can just
        // <script src="/sdk/hearth.js"></script> without a bundler.
        if (await serveStatic(SDK_DIR, '/hearth.js', req, res)) return;
        jsonResponse(res, 404, { ok: false, error: 'client SDK bundle not built (run `npm run build` at the repo root)' });
        return;
      }
      if (this.config.staticDir && url.pathname !== '/') {
        if (await serveStatic(this.config.staticDir, url.pathname, req, res)) return;
      }
      if (url.pathname === '/') {
        if (this.config.staticDir && (await serveStatic(this.config.staticDir, '/', req, res))) return;
        const html = Buffer.from(renderStatusPage(this.config.name), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }
    }

    jsonResponse(res, 404, { ok: false, error: 'not found' });
  }

  // -------------------------------------------------------------------------
  // WebSocket connection lifecycle
  // -------------------------------------------------------------------------

  private onConnection(ws: WebSocket): void {
    const conn: Connection = {
      id: this.nextConnectionId++,
      ws,
      device: null,
      channels: new Set(),
      alive: true,
      helloTimer: null,
      closeAction: null,
      closed: false,
    };
    this.connections.add(conn);

    conn.helloTimer = setTimeout(() => {
      if (conn.device || conn.closed) return;
      this.sendError(ws, ErrorCodes.NOT_HELLO, 'hello frame not received in time');
      try {
        ws.close(1008, 'hello timeout');
      } catch {
        /* ignore */
      }
    }, this.config.helloTimeoutMs);
    conn.helloTimer.unref?.();

    ws.on('message', (data: RawData, isBinary: boolean) => this.onRawMessage(conn, data, isBinary));
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('close', (code: number) => this.onClose(conn, code));
    ws.on('error', (err: Error) => {
      if (/max payload/i.test(err.message)) {
        this.sendError(ws, ErrorCodes.TOO_LARGE, `frame exceeds ${this.config.maxPayloadBytes} bytes`);
        try {
          ws.close(1009, 'message too big');
        } catch {
          /* ignore */
        }
      } else {
        this.logger.debug(`connection ${conn.id} socket error: ${err.message}`);
      }
    });
  }

  private onRawMessage(conn: Connection, data: RawData, isBinary: boolean): void {
    if (conn.closed) return;
    let text: string;
    if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8');
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else text = Buffer.from(data).toString('utf8');

    if (isBinary) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'binary frames are not supported; send JSON text');
      return;
    }
    this.dispatch(conn, text);
  }

  private onClose(conn: Connection, code: number): void {
    if (conn.closed && !this.connections.has(conn)) return;
    conn.closed = true;
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    this.connections.delete(conn);

    const shuttingDown = this.state !== 'running';
    const device = conn.device;
    const action: PresenceAction =
      conn.closeAction ?? (code === 1000 || code === 1001 ? 'leave' : 'timeout');

    for (const channel of [...conn.channels]) {
      const state = this.channels.get(channel);
      if (state) this.removeConnectionFromChannel(conn, state, channel, action, shuttingDown);
    }
    conn.channels.clear();
    if (device) this.logger.debug(`connection ${conn.id} (${device.uuid}) closed: ${action}`);
  }

  private broadcast(frame: ServerFrame, filter?: (conn: Connection) => boolean): void {
    const text = JSON.stringify(frame);
    for (const conn of this.connections) {
      if (conn.closed || !conn.device) continue;
      if (filter && !filter(conn)) continue;
      this.sendRaw(conn.ws, text);
    }
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    this.sendRaw(ws, JSON.stringify(frame));
  }

  private sendRaw(ws: WebSocket, text: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(text, (err) => {
        if (err) this.logger.debug(`send failed: ${err.message}`);
      });
    } catch (err) {
      this.logger.debug(`send failed: ${(err as Error).message}`);
    }
  }

  private sendError(ws: WebSocket, code: ErrorCode | string, message: string, id?: string | null): void {
    this.sendFrame(ws, { t: 'error', ...(id ? { id } : {}), code, message });
  }

  // -------------------------------------------------------------------------
  // Frame dispatch
  // -------------------------------------------------------------------------

  private dispatch(conn: Connection, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'frame is not valid JSON');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'frame must be a JSON object');
      return;
    }
    const f = parsed as Record<string, unknown>;
    if (typeof f.t !== 'string') {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'frame is missing a string "t" field');
      return;
    }

    if (f.t === 'hello') {
      this.handleHello(conn, f);
      return;
    }

    if (!conn.device) {
      this.sendError(conn.ws, ErrorCodes.NOT_HELLO, 'send a hello frame before anything else');
      try {
        conn.ws.close(1008, 'hello required');
      } catch {
        /* ignore */
      }
      return;
    }

    switch (f.t) {
      case 'sub':
        this.handleSub(conn, f);
        break;
      case 'unsub':
        this.handleUnsub(conn, f);
        break;
      case 'pub':
        this.handlePub(conn, f);
        break;
      case 'herenow':
        this.handleHereNow(conn, f);
        break;
      case 'ping':
        this.sendFrame(conn.ws, { t: 'pong', ...(typeof f.id === 'string' ? { id: f.id } : {}) });
        break;
      default:
        this.sendError(conn.ws, ErrorCodes.UNKNOWN_TYPE, `unknown frame type ${JSON.stringify(f.t).slice(0, 40)}`, requestId(f));
    }
  }

  private handleHello(conn: Connection, f: Record<string, unknown>): void {
    if (conn.device) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'hello was already received on this connection');
      return;
    }
    if (f.protocol !== PROTOCOL_VERSION) {
      this.failConnection(conn, ErrorCodes.PROTOCOL_MISMATCH, `server speaks protocol ${PROTOCOL_VERSION}`);
      return;
    }
    const expected = this.config.secret;
    if (expected !== null) {
      const provided = typeof f.secret === 'string' ? f.secret : '';
      if (!secretsMatch(provided, expected)) {
        this.failConnection(conn, ErrorCodes.AUTH_FAILED, 'missing or incorrect secret');
        return;
      }
    }
    if (typeof f.uuid !== 'string' || !UUID_PATTERN.test(f.uuid)) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'uuid must be 1-64 chars of A-Z a-z 0-9 . _ : @ -');
      return;
    }

    conn.device = {
      uuid: f.uuid,
      ...(cleanString(f.name, 64) !== undefined ? { name: cleanString(f.name, 64) } : {}),
      ...(cleanString(f.device, 32) !== undefined ? { device: cleanString(f.device, 32) } : {}),
      ...(cleanString(f.app, 48) !== undefined ? { app: cleanString(f.app, 48) } : {}),
      ...(f.state !== undefined ? { state: f.state } : {}),
    };
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    conn.alive = true;

    this.sendFrame(conn.ws, {
      t: 'welcome',
      protocol: PROTOCOL_VERSION,
      uuid: conn.device.uuid,
      server: this.identity,
      timetoken: this.nextTimetoken(),
      ts: Date.now(),
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      presenceGraceMs: this.config.presenceGraceMs,
      maxPayloadBytes: this.config.maxPayloadBytes,
    });
  }

  private failConnection(conn: Connection, code: ErrorCode, message: string): void {
    this.sendError(conn.ws, code, message);
    try {
      conn.ws.close(1008, code);
    } catch {
      /* ignore */
    }
  }

  private handleSub(conn: Connection, f: Record<string, unknown>): void {
    const id = requestId(f);
    if (!id) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'sub requires a string id (1-64 chars of A-Z a-z 0-9 . _ : -)');
      return;
    }
    const parsed = parseChannels(f.channels);
    if (!parsed.ok) {
      this.sendError(conn.ws, parsed.code, parsed.message, id);
      return;
    }

    const presenceEvents: Array<{ channel: string; frame: ServerFrame }> = [];
    const channels: Record<string, { timetoken: string }> = {};
    for (const channel of parsed.channels) {
      const join = this.addSubscription(conn, channel);
      if (join) presenceEvents.push({ channel, frame: join });
      channels[channel] = { timetoken: this.nextTimetoken() };
    }
    this.sendFrame(conn.ws, { t: 'subscribed', id, channels });
    for (const ev of presenceEvents) this.broadcastToChannel(ev.channel, ev.frame);
  }

  private handleUnsub(conn: Connection, f: Record<string, unknown>): void {
    const id = requestId(f);
    if (!id) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'unsub requires a string id');
      return;
    }
    const parsed = parseChannels(f.channels);
    if (!parsed.ok) {
      this.sendError(conn.ws, parsed.code, parsed.message, id);
      return;
    }
    for (const channel of parsed.channels) {
      if (conn.channels.has(channel)) this.removeSubscription(conn, channel, 'leave');
    }
    this.sendFrame(conn.ws, { t: 'unsubscribed', id, channels: parsed.channels });
  }

  private handlePub(conn: Connection, f: Record<string, unknown>): void {
    const id = requestId(f);
    if (!id) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'pub requires a string id');
      return;
    }
    if (!isValidChannel(f.channel)) {
      this.sendError(conn.ws, ErrorCodes.INVALID_CHANNEL, 'invalid channel name', id);
      return;
    }
    if (!('message' in f)) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'pub requires a "message" field', id);
      return;
    }
    const channel = f.channel;
    const timetoken = this.nextTimetoken();
    this.sendFrame(conn.ws, { t: 'puback', id, channel, timetoken });

    if (!this.channels.get(channel)?.subscribers.size) return;
    const frame: ServerFrame = {
      t: 'msg',
      channel,
      message: f.message,
      ...('meta' in f && f.meta !== undefined ? { meta: f.meta } : {}),
      from: publicDevice(memberFromDevice(conn.device!)),
      timetoken,
      ts: Date.now(),
    };
    this.broadcastToChannel(channel, frame);
  }

  private handleHereNow(conn: Connection, f: Record<string, unknown>): void {
    const id = requestId(f);
    if (!id) {
      this.sendError(conn.ws, ErrorCodes.BAD_FRAME, 'herenow requires a string id');
      return;
    }
    if (!isValidChannel(f.channel)) {
      this.sendError(conn.ws, ErrorCodes.INVALID_CHANNEL, 'invalid channel name', id);
      return;
    }
    const state = this.channels.get(f.channel);
    const occupants: DeviceInfo[] = [];
    if (state) {
      for (const member of state.members.values()) {
        occupants.push({ ...publicDevice(member), ...(member.state !== undefined ? { state: member.state } : {}) });
      }
    }
    this.sendFrame(conn.ws, {
      t: 'herenow',
      id,
      channel: f.channel,
      occupancy: occupants.length,
      occupants,
      timetoken: this.nextTimetoken(),
    });
  }

  // -------------------------------------------------------------------------
  // Presence + channels
  // -------------------------------------------------------------------------

  private broadcastToChannel(channel: string, frame: ServerFrame): void {
    const state = this.channels.get(channel);
    if (!state) return;
    const text = JSON.stringify(frame);
    for (const set of state.subscribers.values()) {
      for (const conn of set) {
        if (!conn.closed) this.sendRaw(conn.ws, text);
      }
    }
  }

  private presenceFrame(
    channel: string,
    action: PresenceAction,
    member: Member,
    occupancy: number,
  ): ServerFrame {
    return {
      t: 'presence',
      channel,
      action,
      uuid: member.uuid,
      ...(member.name !== undefined ? { name: member.name } : {}),
      ...(member.state !== undefined ? { state: member.state } : {}),
      occupancy,
      timetoken: this.nextTimetoken(),
      ts: Date.now(),
    };
  }

  /** Adds conn to the channel. Returns a join presence frame when this is a new device. */
  private addSubscription(conn: Connection, channel: string): ServerFrame | null {
    const device = conn.device!;
    let state = this.channels.get(channel);
    if (!state) {
      state = { subscribers: new Map(), members: new Map(), pendingLeaves: new Map() };
      this.channels.set(channel, state);
    }
    let set = state.subscribers.get(device.uuid);
    if (!set) {
      set = new Set();
      state.subscribers.set(device.uuid, set);
    }
    set.add(conn);
    conn.channels.add(channel);

    const member = memberFromDevice(device);
    const existing = state.members.get(device.uuid);
    if (existing) {
      // Same device reconnecting / resubscribing: keep presence stable, refresh its details,
      // and cancel any leave that was waiting out the grace period.
      const pending = state.pendingLeaves.get(device.uuid);
      if (pending) {
        clearTimeout(pending);
        state.pendingLeaves.delete(device.uuid);
      }
      state.members.set(device.uuid, member);
      return null;
    }

    state.members.set(device.uuid, member);
    return this.presenceFrame(channel, 'join', member, state.members.size);
  }

  /** Removes conn from the channel; schedules a (grace-delayed) leave if it was the last connection. */
  private removeSubscription(conn: Connection, channel: string, action: PresenceAction): void {
    const state = this.channels.get(channel);
    conn.channels.delete(channel);
    if (!state) return;
    this.removeConnectionFromChannel(conn, state, channel, action, false);
  }

  private removeConnectionFromChannel(
    conn: Connection,
    state: ChannelState,
    channel: string,
    action: PresenceAction,
    shuttingDown: boolean,
  ): void {
    const uuid = conn.device?.uuid;
    if (!uuid) return;
    const set = state.subscribers.get(uuid);
    if (set) {
      set.delete(conn);
      if (set.size === 0) state.subscribers.delete(uuid);
    }
    if (shuttingDown) return;
    if (!state.subscribers.has(uuid)) this.scheduleLeave(state, channel, uuid, action);
  }

  private scheduleLeave(state: ChannelState, channel: string, uuid: string, action: PresenceAction): void {
    if (state.pendingLeaves.has(uuid) || state.subscribers.has(uuid) || !state.members.has(uuid)) return;

    const fire = () => {
      state.pendingLeaves.delete(uuid);
      // Reconnected and resubscribed in time? Then there is nothing to announce.
      if (state.subscribers.has(uuid)) return;
      const member = state.members.get(uuid);
      if (!member) return;
      state.members.delete(uuid);
      const frame = this.presenceFrame(channel, action, member, state.members.size);
      this.broadcastToChannel(channel, frame);
      this.cleanupChannel(channel, state);
    };

    const grace = this.config.presenceGraceMs;
    if (grace <= 0) {
      fire();
      return;
    }
    const timer = setTimeout(fire, grace);
    timer.unref?.();
    state.pendingLeaves.set(uuid, timer);
  }

  private cleanupChannel(channel: string, state: ChannelState): void {
    if (
      state.members.size === 0 &&
      state.subscribers.size === 0 &&
      state.pendingLeaves.size === 0 &&
      this.channels.get(channel) === state
    ) {
      this.channels.delete(channel);
    }
  }

  // -------------------------------------------------------------------------
  // Heartbeat
  // -------------------------------------------------------------------------

  private heartbeat(): void {
    for (const conn of this.connections) {
      if (conn.closed || !conn.device) continue;
      if (!conn.alive) {
        this.logger.debug(`connection ${conn.id} (${conn.device.uuid}) missed heartbeat; dropping`);
        conn.closeAction = 'timeout';
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      conn.alive = false;
      try {
        conn.ws.ping();
      } catch {
        /* socket errors surface through the close event */
      }
    }
  }
}

export function createHearthServer(options: HearthServerOptions = {}): HearthServer {
  return new HearthServer(options);
}

export { consoleLogger, silentLogger };
export type { Logger };
