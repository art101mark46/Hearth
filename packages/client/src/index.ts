import {
  DEFAULT_HTTP_PORT,
  ErrorCodes,
  MAX_CHANNELS_PER_REQUEST,
  PROTOCOL_VERSION,
  WS_PATH,
  isValidChannel,
  type ClientFrame,
  type DeviceInfo,
  type HereNowResultFrame,
  type MessageFrame,
  type PresenceAction,
  type PresenceFrame,
  type PubAckFrame,
  type ServerFrame,
  type ServerIdentity,
  type SubscribedFrame,
  type UnsubscribedFrame,
  type WelcomeFrame,
} from '@hearth/protocol';

export interface HearthClientOptions {
  /** Hostname or IP of the Hearth server. Defaults to `location.hostname` in browsers, `127.0.0.1` in Node. */
  host?: string;
  /** TCP port of the server. Default 8080. */
  port?: number;
  /** Use `wss://` instead of `ws://`. */
  secure?: boolean;
  /** WebSocket path. Default `/ws`. */
  path?: string;
  /** Full WebSocket URL; overrides host/port/secure/path. `http(s)://` is accepted and converted. */
  url?: string;

  /** Stable id for this device/player. Presence is tracked per uuid. Default: random UUID per client. */
  uuid?: string;
  /** Friendly name shown to other players, e.g. "Living room tablet". */
  name?: string;
  /** Device kind, e.g. "phone", "tablet", "browser". */
  device?: string;
  /** Game or app name, e.g. "Doodle Duel". */
  app?: string;
  /** Arbitrary JSON the game wants to attach to this device (shown in hereNow and presence joins). */
  state?: unknown;
  /** Shared passcode, if the server was started with one. */
  secret?: string;

  /** Connect immediately on construction. Default true. */
  autoConnect?: boolean;
  /** Keep reconnecting with backoff after the connection drops. Default true. */
  reconnect?: boolean;
  /** First reconnect delay, doubles each failed attempt. Default 250 ms. */
  reconnectMinDelayMs?: number;
  /** Reconnect delay cap. Default 5000 ms. */
  reconnectMaxDelayMs?: number;
  /** How long any request (publish, hereNow, subscribe ack, hello) may take. Default 10000 ms. */
  requestTimeoutMs?: number;
  /** WebSocket implementation to use (e.g. from a React Native polyfill). Default: global WebSocket. */
  WebSocket?: new (url: string) => WebSocketLike;
}

/** Minimal structural type so we don't depend on DOM typings at runtime. */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type StatusCategory = 'connected' | 'reconnected' | 'reconnecting' | 'disconnected' | 'error';

export interface HearthStatusEvent {
  category: StatusCategory;
  /** Error that caused a disconnect / auth failure / failed request. */
  error?: HearthError;
  /** Reconnect attempt number (1-based) for `reconnecting`. */
  attempt?: number;
  /** Delay in ms before the next reconnect attempt. */
  delayMs?: number;
  server?: ServerIdentity;
}

export interface HearthMessageEvent {
  channel: string;
  message: unknown;
  meta?: unknown;
  from: DeviceInfo;
  timetoken: string;
  ts: number;
}

export interface HearthPresenceEvent {
  channel: string;
  action: PresenceAction;
  uuid: string;
  name?: string;
  state?: unknown;
  occupancy: number;
  timetoken: string;
  ts: number;
}

export interface HearthListener {
  status?(event: HearthStatusEvent): void;
  message?(event: HearthMessageEvent): void;
  presence?(event: HearthPresenceEvent): void;
}

export interface ListenerHandle {
  remove(): void;
}

export type ChannelsInput = string | string[] | { channels: string[]; channel?: string };

export interface HereNowResult {
  channel: string;
  occupancy: number;
  occupants: DeviceInfo[];
  timetoken: string;
}

export class HearthError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HearthError';
    this.code = code;
  }
}

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'closed';

interface PendingRequest {
  resolve: (frame: ServerFrame) => void;
  reject: (err: HearthError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Waiter {
  resolve: () => void;
  reject: (err: HearthError) => void;
}

interface ResolvedOptions {
  uuid: string;
  name?: string;
  device?: string;
  app?: string;
  state?: unknown;
  secret?: string;
  autoConnect: boolean;
  reconnect: boolean;
  reconnectMinDelayMs: number;
  reconnectMaxDelayMs: number;
  requestTimeoutMs: number;
  WebSocket?: new (url: string) => WebSocketLike;
}

const WS_OPEN = 1;

function defaultHost(): string {
  const loc = (globalThis as { location?: { hostname?: string } }).location;
  if (loc && typeof loc.hostname === 'string' && loc.hostname) return loc.hostname;
  return '127.0.0.1';
}

function generateUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // Fallback for very old environments.
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += '-';
    else if (i === 14) out += '4';
    else if (i === 19) out += hex[(Math.random() * 4) | 8];
    else out += hex[(Math.random() * 16) | 0];
  }
  return out;
}

/** Accepts `"room"`, `["a","b"]`, or `{ channels: ["a"], channel: "b" }`. Deduplicates. */
function normalizeChannels(input: ChannelsInput): string[] {
  let raw: unknown[];
  if (typeof input === 'string') raw = [input];
  else if (Array.isArray(input)) raw = input;
  else if (input && typeof input === 'object') {
    raw = [];
    if (input.channel !== undefined) raw.push(input.channel);
    if (Array.isArray(input.channels)) raw.push(...input.channels);
  } else raw = [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of raw) {
    if (typeof c === 'string' && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

function normalizeUrl(options: HearthClientOptions): string {
  if (options.url) {
    let u = options.url.trim();
    if (u.startsWith('http://')) u = 'ws://' + u.slice('http://'.length);
    else if (u.startsWith('https://')) u = 'wss://' + u.slice('https://'.length);
    return u;
  }
  const host = options.host ?? defaultHost();
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const port = options.port ?? DEFAULT_HTTP_PORT;
  const path = options.path ?? WS_PATH;
  return `${options.secure ? 'wss' : 'ws'}://${bracketed}:${port}${path.startsWith('/') ? path : '/' + path}`;
}

function toError(err: unknown): HearthError {
  return err instanceof HearthError ? err : new HearthError(ErrorCodes.SERVER_ERROR, String((err as Error)?.message ?? err));
}

/**
 * Hearth client. Pub/sub channels, presence, and automatic reconnection over a
 * single WebSocket to the Hearth server on the local network.
 */
export class HearthClient {
  /** This client's device id, as sent in hello. */
  readonly uuid: string;
  /** WebSocket URL this client connects to. */
  readonly url: string;

  private readonly options: ResolvedOptions;
  private readonly listeners = new Set<HearthListener>();
  private readonly pending = new Map<string, PendingRequest>();

  /** Channels we want to be subscribed to (survive reconnects). Value = waiters for initial ack. */
  private readonly desired = new Map<string, Waiter[]>();
  private readonly serverSubs = new Set<string>();
  private readonly subInFlight = new Set<string>();

  private ws: WebSocketLike | null = null;
  private state: ConnectionState = 'idle';
  private manualClose = false;
  private everConnected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs = 10_000;
  private lastFrameAt = 0;
  private lastError: HearthError | null = null;
  private requestSeq = 0;
  private serverInfo: ServerIdentity | null = null;
  private connectWaiters: Array<{ resolve: () => void; reject: (err: HearthError) => void }> = [];

  constructor(options: HearthClientOptions = {}) {
    this.uuid = options.uuid ?? generateUuid();
    this.url = normalizeUrl(options);
    this.options = {
      uuid: this.uuid,
      name: options.name,
      device: options.device,
      app: options.app,
      state: options.state,
      secret: options.secret,
      autoConnect: options.autoConnect ?? true,
      reconnect: options.reconnect ?? true,
      reconnectMinDelayMs: options.reconnectMinDelayMs ?? 250,
      reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? 5_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
      WebSocket: options.WebSocket,
    };
    if (this.options.autoConnect) {
      this.openSocket().catch(() => {
        /* surfaced through status events / connect() */
      });
    }
  }

  /** True once the server has accepted our hello and the socket is open. */
  get connected(): boolean {
    return this.state === 'connected';
  }

  /** Server identity from the welcome frame, when connected. */
  get server(): ServerIdentity | null {
    return this.serverInfo;
  }

  /** Channels currently subscribed on the server. */
  get channels(): string[] {
    return [...this.serverSubs];
  }

  // -------------------------------------------------------------------------
  // Listeners
  // -------------------------------------------------------------------------

  addListener(listener: HearthListener): ListenerHandle {
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  }

  removeListener(listener: HearthListener): void {
    this.listeners.delete(listener);
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  /** Start (or restart) connecting and resolve once the server welcomes us. */
  connect(): Promise<void> {
    this.manualClose = false;
    if (this.state === 'connected') return Promise.resolve();
    const promise = new Promise<void>((resolve, reject) => {
      this.connectWaiters.push({ resolve, reject });
    });
    if (this.state !== 'connecting') {
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.openSocket().catch(() => {
        /* handled in onSocketGone */
      });
    }
    return promise;
  }

  /** Alias of `connect()` that reads naturally after `disconnect()`. */
  reconnect(): Promise<void> {
    return this.connect();
  }

  /** Close the connection and stay closed (no automatic reconnect). */
  disconnect(): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;

    const ws = this.ws;
    this.ws = null;
    const wasActive = this.state !== 'closed';
    this.state = 'closed';
    this.teardownTimers();
    this.serverSubs.clear();
    this.subInFlight.clear();

    const reason = new HearthError(ErrorCodes.NOT_CONNECTED, 'client disconnected');
    this.failPending(reason);
    this.cleanupSubscriptionsOnDrop(reason);
    this.rejectConnectWaiters(reason);
    if (ws) {
      try {
        ws.close(1000, 'client disconnect');
      } catch {
        /* ignore */
      }
    }
    if (wasActive && this.everConnected) this.emitStatus({ category: 'disconnected' });
  }

  private openSocket(): Promise<void> {
    const globals = globalThis as { WebSocket?: new (url: string) => WebSocketLike };
    const Ctor: (new (url: string) => WebSocketLike) | undefined = this.options.WebSocket ?? globals.WebSocket;
    if (typeof Ctor !== 'function') {
      const err = new HearthError(ErrorCodes.NOT_CONNECTED, 'no WebSocket implementation available');
      this.lastError = err;
      this.onSocketGone(null, err);
      return Promise.reject(err);
    }

    this.state = 'connecting';
    this.lastError = null;
    this.lastFrameAt = Date.now();

    let ws: WebSocketLike;
    try {
      ws = new Ctor(this.url);
    } catch (err) {
      const e = new HearthError(ErrorCodes.NOT_CONNECTED, `could not open ${this.url}: ${(err as Error).message}`);
      this.lastError = e;
      this.onSocketGone(null, e);
      return Promise.reject(e);
    }
    this.ws = ws;

    this.helloTimer = setTimeout(() => {
      if (this.ws !== ws || this.state === 'connected') return;
      const err = new HearthError(ErrorCodes.REQUEST_TIMEOUT, 'server did not answer hello in time');
      this.lastError = err;
      this.detachAndClose(ws, 4000, 'hello timeout');
      this.onSocketGone(ws, err);
    }, this.options.requestTimeoutMs);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastFrameAt = Date.now();
      this.rawSend(ws, this.helloFrame());
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastFrameAt = Date.now();
      if (typeof ev.data !== 'string') return;
      this.onFrame(ev.data);
    };
    ws.onerror = () => {
      /* browsers give no detail; onclose follows and drives recovery */
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const err =
        this.lastError ??
        new HearthError(ErrorCodes.CONNECTION_CLOSED, `connection closed by server (code ${ev?.code ?? 'unknown'})`);
      this.onSocketGone(ws, err);
    };

    return Promise.resolve();
  }

  private helloFrame(): ClientFrame {
    const o = this.options;
    return {
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      uuid: o.uuid,
      ...(o.name !== undefined ? { name: o.name } : {}),
      ...(o.device !== undefined ? { device: o.device } : {}),
      ...(o.app !== undefined ? { app: o.app } : {}),
      ...(o.state !== undefined ? { state: o.state } : {}),
      ...(o.secret !== undefined ? { secret: o.secret } : {}),
    };
  }

  /** Called exactly once when the current socket is gone (or failed to open). */
  private onSocketGone(ws: WebSocketLike | null, reason: HearthError): void {
    if (ws !== null && this.ws !== ws) return;
    if (this.ws === ws) this.ws = null;
    this.teardownTimers();

    this.serverSubs.clear();
    this.subInFlight.clear();
    this.failPending(reason);
    this.cleanupSubscriptionsOnDrop(reason);
    this.rejectConnectWaiters(reason);

    if (this.manualClose || !this.options.reconnect) {
      this.state = 'closed';
      this.emitStatus({ category: 'disconnected', error: reason });
      return;
    }

    // Exponential backoff: min * 2^attempt, capped.
    const delayMs = Math.min(
      this.options.reconnectMaxDelayMs,
      this.options.reconnectMinDelayMs * 2 ** Math.min(this.reconnectAttempt, 20),
    );
    this.reconnectAttempt += 1;
    this.state = 'idle';
    this.emitStatus({ category: 'reconnecting', attempt: this.reconnectAttempt, delayMs, error: reason });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualClose) return;
      this.openSocket().catch(() => {});
    }, delayMs);
  }

  /** Reject requests in flight, and subscribe() calls that never got their ack. */
  private cleanupSubscriptionsOnDrop(reason: HearthError): void {
    for (const [channel, waiters] of [...this.desired]) {
      if (waiters.length === 0) continue; // already-subscribed channel: keep for auto-resubscribe
      this.desired.delete(channel);
      for (const w of waiters) w.reject(reason);
    }
  }

  private rejectConnectWaiters(reason: HearthError): void {
    const waiters = this.connectWaiters;
    this.connectWaiters = [];
    for (const w of waiters) w.reject(reason);
  }

  private teardownTimers(): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private detachAndClose(ws: WebSocketLike, code: number, reason: string): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private failPending(err: HearthError): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  // -------------------------------------------------------------------------
  // Heartbeat (detects a silently dead server; the server pings us every interval)
  // -------------------------------------------------------------------------

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const interval = Math.max(100, this.heartbeatIntervalMs);
    const deadAfter = Math.max(interval * 2.5, interval + 1500);
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || this.state !== 'connected') return;
      const silentFor = Date.now() - this.lastFrameAt;
      if (silentFor < deadAfter) return;
      const err = new HearthError(ErrorCodes.CONNECTION_CLOSED, 'server stopped responding');
      this.lastError = err;
      this.detachAndClose(ws, 4000, 'heartbeat timeout');
      this.onSocketGone(ws, err);
    }, interval);
  }

  // -------------------------------------------------------------------------
  // Frames
  // -------------------------------------------------------------------------

  private rawSend(ws: WebSocketLike, frame: unknown): void {
    ws.send(JSON.stringify(frame));
  }

  private onFrame(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const frame = parsed as ServerFrame;

    switch (frame.t) {
      case 'welcome':
        this.onWelcome(frame);
        break;
      case 'msg': {
        const ev: HearthMessageEvent = {
          channel: frame.channel,
          message: frame.message,
          ...(frame.meta !== undefined ? { meta: frame.meta } : {}),
          from: frame.from,
          timetoken: frame.timetoken,
          ts: frame.ts,
        };
        this.emit('message', ev);
        break;
      }
      case 'presence': {
        const p = frame as PresenceFrame;
        const ev: HearthPresenceEvent = {
          channel: p.channel,
          action: p.action,
          uuid: p.uuid,
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.state !== undefined ? { state: p.state } : {}),
          occupancy: p.occupancy,
          timetoken: p.timetoken,
          ts: p.ts,
        };
        this.emit('presence', ev);
        break;
      }
      case 'subscribed':
      case 'unsubscribed':
      case 'puback':
      case 'herenow':
      case 'pong':
        this.resolvePending(frame);
        break;
      case 'error':
        this.onErrorFrame(frame.id, frame.code, frame.message);
        break;
      default:
        break; // ignore future frame types
    }
  }

  private onWelcome(frame: WelcomeFrame): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    const isReconnect = this.everConnected;
    this.everConnected = true;
    this.state = 'connected';
    this.reconnectAttempt = 0;
    this.serverInfo = frame.server;
    this.heartbeatIntervalMs = frame.heartbeatIntervalMs;
    this.lastFrameAt = Date.now();
    this.serverSubs.clear();
    this.subInFlight.clear();
    this.startHeartbeat();

    // Resume everything the game still wants, without the game doing anything.
    this.syncSubscriptions();

    const waiters = this.connectWaiters;
    this.connectWaiters = [];
    for (const w of waiters) w.resolve();

    this.emitStatus({
      category: isReconnect ? 'reconnected' : 'connected',
      server: frame.server,
    });
  }

  private onErrorFrame(id: string | undefined, code: string, message: string): void {
    const err = new HearthError(code, message);
    if (id && this.pending.has(id)) {
      this.resolvePending({ t: 'error', id, code, message });
      return;
    }
    // Unsolicited errors (bad hello, auth failure, malformed frame) are fatal for the connection.
    this.lastError = err;
    this.emitStatus({ category: 'error', error: err });
  }

  private resolvePending(frame: ServerFrame & { id?: string }): void {
    if (!frame.id) return;
    const p = this.pending.get(frame.id);
    if (!p) return;
    this.pending.delete(frame.id);
    clearTimeout(p.timer);
    if (frame.t === 'error') p.reject(new HearthError(frame.code, frame.message));
    else p.resolve(frame);
  }

  /** Send a request frame and wait for the reply carrying the same id. */
  private request<T extends ServerFrame>(frame: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const ws = this.ws;
      if (this.state !== 'connected' || !ws || ws.readyState !== WS_OPEN) {
        reject(new HearthError(ErrorCodes.NOT_CONNECTED, 'not connected to the Hearth server'));
        return;
      }
      const id = `r${++this.requestSeq}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HearthError(ErrorCodes.REQUEST_TIMEOUT, `server did not answer "${String(frame.t)}" in time`));
      }, this.options.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (f) => resolve(f as T),
        reject,
        timer,
      });
      try {
        this.rawSend(ws, { ...frame, id });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new HearthError(ErrorCodes.CONNECTION_CLOSED, `could not send: ${(err as Error).message}`));
      }
    });
  }

  private emit<K extends 'message' | 'presence'>(name: K, event: K extends 'message' ? HearthMessageEvent : HearthPresenceEvent): void {
    for (const listener of [...this.listeners]) {
      const fn = listener[name] as ((e: typeof event) => void) | undefined;
      if (!fn) continue;
      try {
        fn.call(listener, event);
      } catch (err) {
        console.error(`[hearth] ${name} listener threw:`, err);
      }
    }
  }

  private emitStatus(event: HearthStatusEvent): void {
    for (const listener of [...this.listeners]) {
      if (!listener.status) continue;
      try {
        listener.status(event);
      } catch (err) {
        console.error('[hearth] status listener threw:', err);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Subscribe / unsubscribe
  // -------------------------------------------------------------------------

  /**
   * Subscribe to one or more channels. Resolves when the server confirmed the
   * subscription. Safe to call while connecting/reconnecting: it waits for the
   * connection. Subscriptions are remembered and restored after any reconnect.
   */
  async subscribe(input: ChannelsInput): Promise<void> {
    const channels = normalizeChannels(input);
    for (const ch of channels) {
      if (!isValidChannel(ch)) {
        throw new HearthError(
          ErrorCodes.INVALID_CHANNEL,
          `invalid channel name ${JSON.stringify(ch).slice(0, 80)} (allowed: A-Z a-z 0-9 . _ : ~ - ; 1-128 chars)`,
        );
      }
    }
    if (channels.length === 0) return;

    const willConnect = this.state === 'connected' || this.state === 'connecting' || this.reconnectTimer !== null;
    if (!willConnect) {
      throw new HearthError(ErrorCodes.NOT_CONNECTED, 'client is not connected (call connect() first, or let autoConnect reconnect)');
    }

    const waits: Promise<void>[] = [];
    for (const ch of channels) {
      if (this.serverSubs.has(ch)) continue;
      waits.push(
        new Promise<void>((resolve, reject) => {
          let waiters = this.desired.get(ch);
          if (!waiters) {
            waiters = [];
            this.desired.set(ch, waiters);
          }
          waiters.push({ resolve, reject });
        }),
      );
    }
    this.syncSubscriptions();
    await Promise.all(waits);
  }

  /** Unsubscribe from channels. Resolves once the server confirmed. */
  async unsubscribe(input: ChannelsInput): Promise<void> {
    const channels = normalizeChannels(input);
    if (channels.length === 0) return;
    const toSend: string[] = [];
    for (const ch of channels) {
      const waiters = this.desired.get(ch);
      this.desired.delete(ch);
      if (waiters) for (const w of waiters) w.resolve();
      if (this.serverSubs.has(ch)) {
        this.serverSubs.delete(ch);
        toSend.push(ch);
      }
    }
    if (toSend.length === 0 || this.state !== 'connected') return;
    try {
      for (let i = 0; i < toSend.length; i += MAX_CHANNELS_PER_REQUEST) {
        const batch = toSend.slice(i, i + MAX_CHANNELS_PER_REQUEST);
        await this.request<UnsubscribedFrame>({ t: 'unsub', channels: batch });
      }
    } catch (err) {
      const e = toError(err);
      if (e.code === ErrorCodes.NOT_CONNECTED || e.code === ErrorCodes.CONNECTION_CLOSED) return; // drop already did it
      throw e;
    }
  }

  /** Sends `sub` for desired-but-not-subscribed channels. No-op when not connected. */
  private syncSubscriptions(): void {
    if (this.state !== 'connected') return;
    const missing: string[] = [];
    for (const ch of this.desired.keys()) {
      if (!this.serverSubs.has(ch) && !this.subInFlight.has(ch)) missing.push(ch);
    }
    for (let i = 0; i < missing.length; i += MAX_CHANNELS_PER_REQUEST) {
      const batch = missing.slice(i, i + MAX_CHANNELS_PER_REQUEST);
      for (const ch of batch) this.subInFlight.add(ch);
      this.request<SubscribedFrame>({ t: 'sub', channels: batch }).then(
        (frame) => {
          const acked = new Set(Object.keys(frame.channels ?? {}));
          for (const ch of batch) {
            this.subInFlight.delete(ch);
            const waiters = this.desired.get(ch);
            if (acked.has(ch)) {
              if (waiters) {
                // Desired: mark subscribed and release subscribe() callers. After a reconnect
                // the list is empty but still present, which keeps the channel subscribed.
                this.serverSubs.add(ch);
                this.desired.set(ch, []);
                for (const w of waiters) w.resolve();
              } else {
                // Unsubscribed while the sub request was in flight.
                void this.request({ t: 'unsub', channels: [ch] }).catch(() => {});
              }
            } else if (waiters && waiters.length > 0) {
              this.desired.delete(ch);
              const reason = new HearthError(ErrorCodes.SERVER_ERROR, `server did not confirm subscription to ${ch}`);
              for (const w of waiters) w.reject(reason);
            }
          }
        },
        (err: unknown) => {
          const e = toError(err);
          for (const ch of batch) {
            this.subInFlight.delete(ch);
            const waiters = this.desired.get(ch);
            // Channels still waiting for their first ack fail with the error. Channels that
            // were already subscribed keep an empty waiter list and are retried after reconnect.
            if (!waiters || waiters.length === 0) continue;
            this.desired.delete(ch);
            for (const w of waiters) w.reject(e);
          }
        },
      );
    }
  }

  // -------------------------------------------------------------------------
  // Publish / hereNow / ping
  // -------------------------------------------------------------------------

  /**
   * Publish a JSON-serialisable message to a channel. Resolves with the
   * server's timetoken once accepted, then subscribers receive it.
   */
  async publish(params: { channel: string; message: unknown; meta?: unknown }): Promise<{ channel: string; timetoken: string }> {
    const channel = params?.channel;
    if (!isValidChannel(channel)) {
      throw new HearthError(ErrorCodes.INVALID_CHANNEL, `invalid channel name ${JSON.stringify(channel)?.slice(0, 80)}`);
    }
    if (params.message === undefined) {
      throw new HearthError(ErrorCodes.BAD_FRAME, 'publish needs a message (any JSON value except undefined)');
    }
    const frame: Record<string, unknown> = { t: 'pub', channel, message: params.message };
    if (params.meta !== undefined) frame.meta = params.meta;
    const ack = await this.request<PubAckFrame>(frame);
    return { channel: ack.channel, timetoken: ack.timetoken };
  }

  /** Who is online in a channel right now. Works even if this client isn't subscribed. */
  async hereNow(params: { channel: string } | string): Promise<HereNowResult> {
    const channel = typeof params === 'string' ? params : params?.channel;
    if (!isValidChannel(channel)) {
      throw new HearthError(ErrorCodes.INVALID_CHANNEL, `invalid channel name ${JSON.stringify(channel)?.slice(0, 80)}`);
    }
    const res = await this.request<HereNowResultFrame>({ t: 'herenow', channel });
    return {
      channel: res.channel,
      occupancy: res.occupancy,
      occupants: res.occupants,
      timetoken: res.timetoken,
    };
  }

  /** Application-level round trip check. Resolves with the round-trip time in ms. */
  async ping(): Promise<number> {
    const started = Date.now();
    await this.request<ServerFrame>({ t: 'ping' });
    return Date.now() - started;
  }

  // -------------------------------------------------------------------------
  // Static helpers
  // -------------------------------------------------------------------------

  /**
   * Build a client for a game page served by the Hearth server itself (or any
   * page where the server is on the same host). In browsers the host defaults
   * to `location.hostname`; pass `port` if the server is on a different port.
   */
  static fromLocation(options: HearthClientOptions = {}): HearthClient {
    const loc = (globalThis as { location?: { hostname?: string; protocol?: string } }).location;
    const secure = options.secure ?? loc?.protocol === 'https:';
    return new HearthClient({ ...options, host: options.host ?? loc?.hostname ?? '127.0.0.1', secure });
  }

  /** A fresh random device id (UUID v4). */
  static generateUUID(): string {
    return generateUuid();
  }
}

// Friendly alias: `import { Hearth } from '@hearth/client'`
export { HearthClient as Hearth };
export default HearthClient;
