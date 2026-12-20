import dgram from 'node:dgram';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  DISCOVERY_MAGIC,
  ErrorCodes,
  PROTOCOL_VERSION,
  type DiscoverAnnounce,
  type ServerFrame,
} from '@hearth/protocol';

// Raw-socket test client (does not use the SDK, so protocol regressions are caught independently).
class RawClient {
  readonly frames: ServerFrame[] = [];
  private waiters: Array<{ pred: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }> = [];
  closed = false;
  closeCode: number | null = null;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8')) as ServerFrame;
      const idx = this.waiters.findIndex((w) => w.pred(frame));
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        w!.resolve(frame);
      } else {
        this.frames.push(frame);
      }
    });
    ws.on('close', (code) => {
      this.closed = true;
      this.closeCode = code;
    });
  }

  static async open(url: string): Promise<RawClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new RawClient(ws);
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendRaw(text: string): void {
    this.ws.send(text);
  }

  /** Next frame matching pred, consuming it from the buffer or waiting for it. */
  next(pred: (f: ServerFrame) => boolean, timeoutMs = 2000): Promise<ServerFrame> {
    const idx = this.frames.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.frames.splice(idx, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.resolve === wrapped);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`timed out waiting for frame; buffered: ${JSON.stringify(this.frames)}`));
      }, timeoutMs);
      const wrapped = (f: ServerFrame) => {
        clearTimeout(timer);
        resolve(f);
      };
      this.waiters.push({ pred, resolve: wrapped });
    });
  }

  async nextType<T extends ServerFrame['t']>(t: T, timeoutMs?: number): Promise<Extract<ServerFrame, { t: T }>> {
    return (await this.next((f) => f.t === t, timeoutMs)) as Extract<ServerFrame, { t: T }>;
  }

  async hello(uuid: string, extra: Record<string, unknown> = {}): Promise<Extract<ServerFrame, { t: 'welcome' }>> {
    this.send({ t: 'hello', protocol: PROTOCOL_VERSION, uuid, name: `Device ${uuid}`, ...extra });
    return this.nextType('welcome');
  }

  async closeCleanly(): Promise<void> {
    if (this.closed) return;
    this.ws.close(1000, 'bye');
    await sleep(30);
  }
}

const started: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  while (started.length) await started.pop()!.stop();
});

async function makeServer(options: Record<string, unknown> = {}) {
  const { createHearthServer, silentLogger } = await import('../src/index.js');
  const server = createHearthServer({
    port: 0,
    discovery: { port: 0 },
    heartbeatIntervalMs: 300,
    presenceGraceMs: 60,
    name: 'Test Hearth',
    logger: silentLogger,
    ...options,
  });
  await server.start();
  started.push(server);
  return server;
}

async function openClient(server: Awaited<ReturnType<typeof makeServer>>): Promise<RawClient> {
  return RawClient.open(`${server.address().wsUrl}`);
}

describe('Hearth server protocol', () => {
  it('welcomes a client and reports server identity', async () => {
    const server = await makeServer({ id: 'srv-test', name: 'Living Room' });
    const c = await openClient(server);
    const welcome = await c.hello('alice', { name: 'Alice', device: 'tablet', app: 'Doodle Duel', state: { color: 'red' } });
    expect(welcome.protocol).toBe(PROTOCOL_VERSION);
    expect(welcome.uuid).toBe('alice');
    expect(welcome.server).toEqual({ id: 'srv-test', name: 'Living Room', version: 'node-0.1.0' });
    expect(welcome.heartbeatIntervalMs).toBe(300);
    expect(welcome.presenceGraceMs).toBe(60);
    expect(welcome.maxPayloadBytes).toBe(64 * 1024);
    expect(typeof welcome.timetoken).toBe('string');
    expect(welcome.timetoken.length).toBeGreaterThan(10);
    await c.closeCleanly();
  });

  it('delivers published messages to subscribers and acks the publisher', async () => {
    const server = await makeServer();
    const a = await openClient(server);
    const b = await openClient(server);
    await a.hello('alice', { name: 'Alice' });
    await b.hello('bob', { name: 'Bob', device: 'phone' });

    a.send({ t: 'sub', id: 's1', channels: ['lobby', 'lobby', 'room-2'] });
    const subAck = await a.nextType('subscribed');
    expect(subAck.id).toBe('s1');
    expect(Object.keys(subAck.channels)).toEqual(['lobby', 'room-2']);

    // Joining broadcasts a presence join to the subscriber itself too.
    const joinA = await a.next((f) => f.t === 'presence' && f.channel === 'lobby');
    expect(joinA).toMatchObject({ t: 'presence', channel: 'lobby', action: 'join', uuid: 'alice', name: 'Alice', occupancy: 1 });
    const joinA2 = await a.next((f) => f.t === 'presence' && f.channel === 'room-2');
    expect(joinA2).toMatchObject({ action: 'join', uuid: 'alice', occupancy: 1 });

    b.send({ t: 'sub', id: 's2', channels: ['lobby'] });
    await b.nextType('subscribed');
    const joinB = await b.next((f) => f.t === 'presence' && f.channel === 'lobby' && f.uuid === 'bob');
    expect(joinB).toMatchObject({ action: 'join', occupancy: 2 });
    // Alice hears about Bob joining.
    expect(await a.next((f) => f.t === 'presence' && f.uuid === 'bob')).toMatchObject({ action: 'join', occupancy: 2 });
    // Bob only hears his own join, not a replay of Alice's earlier join.
    expect(b.frames.filter((f) => f.t === 'presence')).toHaveLength(0);

    // Publisher does not need to be subscribed; meta is forwarded.
    const c = await openClient(server);
    await c.hello('carol', { name: 'Carol', state: { level: 3 } });
    c.send({ t: 'pub', id: 'p1', channel: 'lobby', message: { text: 'hi', n: 1, list: [1, null, true] }, meta: { tag: 'chat' } });
    const ack = await c.nextType('puback');
    expect(ack).toMatchObject({ t: 'puback', id: 'p1', channel: 'lobby' });
    expect(ack.timetoken).toMatch(/^\d+$/);

    for (const client of [a, b]) {
      const msg = await client.nextType('msg');
      expect(msg.channel).toBe('lobby');
      expect(msg.message).toEqual({ text: 'hi', n: 1, list: [1, null, true] });
      expect(msg.meta).toEqual({ tag: 'chat' });
      expect(msg.from).toEqual({ uuid: 'carol', name: 'Carol' });
      expect(msg.timetoken).toBe(ack.timetoken);
      expect(typeof msg.ts).toBe('number');
    }
    // Not subscribed to lobby -> no message.
    expect(c.frames.filter((f) => f.t === 'msg')).toHaveLength(0);
    // room-2 got nothing; a has no extra msg frames.
    expect(a.frames.filter((f) => f.t === 'msg')).toHaveLength(0);

    // Messages can be any JSON value, including null, primitives and arrays.
    for (const value of [null, 0, 'text', [1, 2], false]) {
      a.send({ t: 'pub', id: 'pn', channel: 'lobby', message: value });
      await a.nextType('puback');
      const m = await b.nextType('msg');
      expect(m.message).toEqual(value);
    }

    await Promise.all([a.closeCleanly(), b.closeCleanly(), c.closeCleanly()]);
  });

  it('answers herenow with occupants including device state', async () => {
    const server = await makeServer();
    const a = await openClient(server);
    const b = await openClient(server);
    await a.hello('alice', { name: 'Alice', device: 'tablet', state: { color: 'red' } });
    await b.hello('bob', { name: 'Bob', app: 'Doodle Duel', state: { color: 'blue' } });
    for (const c of [a, b]) {
      c.send({ t: 'sub', id: 's', channels: ['lobby'] });
      await c.nextType('subscribed');
    }
    // Consume each client's own join event (and Alice's notification of Bob) so only
    // new events remain in the buffers.
    await a.next((f) => f.t === 'presence' && f.uuid === 'alice');
    await b.next((f) => f.t === 'presence' && f.uuid === 'bob');
    await a.next((f) => f.t === 'presence' && f.uuid === 'bob');
    expect(b.frames.filter((f) => f.t === 'presence')).toHaveLength(0);

    // A second connection for the same device must not inflate presence.
    const a2 = await openClient(server);
    await a2.hello('alice', { name: 'Alice', device: 'tablet', state: { color: 'red' } });
    a2.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await a2.nextType('subscribed');
    await sleep(20);
    expect(a.frames.filter((f) => f.t === 'presence' && f.action === 'join')).toHaveLength(0);

    // Anyone can ask, even a client that never subscribed.
    const observer = await openClient(server);
    await observer.hello('observer');
    observer.send({ t: 'herenow', id: 'h1', channel: 'lobby' });
    const here = await observer.nextType('herenow');
    expect(here.id).toBe('h1');
    expect(here.occupancy).toBe(2);
    expect(here.occupants).toEqual([
      { uuid: 'alice', name: 'Alice', device: 'tablet', state: { color: 'red' } },
      { uuid: 'bob', name: 'Bob', app: 'Doodle Duel', state: { color: 'blue' } },
    ]);

    observer.send({ t: 'herenow', id: 'h2', channel: 'nobody-here' });
    const empty = await observer.nextType('herenow');
    expect(empty).toMatchObject({ id: 'h2', channel: 'nobody-here', occupancy: 0, occupants: [] });

    await Promise.all([a, a2, b, observer].map((c) => c.closeCleanly()));
  });

  it('handles unsubscribe: stops delivery and announces leave', async () => {
    const server = await makeServer({ presenceGraceMs: 30 });
    const a = await openClient(server);
    const b = await openClient(server);
    await a.hello('alice');
    await b.hello('bob');
    for (const c of [a, b]) {
      c.send({ t: 'sub', id: 's', channels: ['lobby'] });
      await c.nextType('subscribed');
    }
    await a.next((f) => f.t === 'presence' && f.uuid === 'bob');
    await b.next((f) => f.t === 'presence' && f.uuid === 'bob');

    b.send({ t: 'unsub', id: 'u1', channels: ['lobby', 'not-subscribed'] });
    const unsubAck = await b.nextType('unsubscribed');
    expect(unsubAck).toEqual({ t: 'unsubscribed', id: 'u1', channels: ['lobby', 'not-subscribed'] });

    const leave = await a.next((f) => f.t === 'presence' && f.action === 'leave');
    expect(leave).toMatchObject({ channel: 'lobby', uuid: 'bob', occupancy: 1 });

    a.send({ t: 'pub', id: 'p1', channel: 'lobby', message: 'only alice now' });
    await a.nextType('puback');
    const own = await a.nextType('msg');
    expect(own.message).toBe('only alice now');
    await sleep(40);
    expect(b.frames.filter((f) => f.t === 'msg')).toHaveLength(0);

    // Unsubscribing from a channel that was never joined is a harmless no-op.
    b.send({ t: 'unsub', id: 'u2', channels: ['never'] });
    expect(await b.nextType('unsubscribed')).toMatchObject({ id: 'u2', channels: ['never'] });

    await Promise.all([a.closeCleanly(), b.closeCleanly()]);
  });

  it('delays leave events by the grace period and suppresses them if the device comes back', async () => {
    const grace = 400;
    const server = await makeServer({ presenceGraceMs: grace });
    const watcher = await openClient(server);
    await watcher.hello('watcher');
    watcher.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await watcher.nextType('subscribed');
    await watcher.nextType('presence'); // watcher's own join

    const a = await openClient(server);
    await a.hello('alice', { name: 'Alice' });
    a.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await a.nextType('subscribed');
    const join = await watcher.next((f) => f.t === 'presence' && f.uuid === 'alice');
    expect(join).toMatchObject({ action: 'join', occupancy: 2 });

    // Alice drops abruptly (no close handshake).
    const droppedAt = Date.now();
    a.ws.terminate();
    await sleep(80);
    // Still within grace: her device is still listed.
    const observer = await openClient(server);
    await observer.hello('observer');
    observer.send({ t: 'herenow', id: 'h', channel: 'lobby' });
    expect((await observer.nextType('herenow')).occupancy).toBe(2);

    // Alice comes back and resubscribes before the grace period ends.
    const a2 = await openClient(server);
    await a2.hello('alice', { name: 'Alice' });
    a2.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await a2.nextType('subscribed');
    expect(Date.now() - droppedAt).toBeLessThan(grace);

    await sleep(Math.max(0, grace + 120 - (Date.now() - droppedAt))); // well past the grace deadline
    observer.send({ t: 'herenow', id: 'h2', channel: 'lobby' });
    expect((await observer.nextType('herenow')).occupancy).toBe(2);
    // Nobody ever saw a leave or a duplicate join for Alice.
    expect(a2.frames.filter((f) => f.t === 'presence' && f.uuid === 'alice')).toHaveLength(0);
    expect(watcher.frames.filter((f) => f.t === 'presence')).toHaveLength(0);

    // Now she leaves cleanly: the leave only arrives after the grace period.
    await a2.closeCleanly();
    await sleep(80);
    expect(watcher.frames.filter((f) => f.t === 'presence')).toHaveLength(0);
    const leave = await watcher.next((f) => f.t === 'presence' && f.action === 'leave');
    expect(leave).toMatchObject({ uuid: 'alice', occupancy: 1 });
    expect(watcher.frames.filter((f) => f.t === 'presence')).toHaveLength(0);

    await Promise.all([watcher.closeCleanly(), observer.closeCleanly()]);
  });

  it('only emits a leave when the last connection of a device goes away', async () => {
    const server = await makeServer({ presenceGraceMs: 30 });
    const watcher = await openClient(server);
    await watcher.hello('watcher');
    watcher.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await watcher.nextType('subscribed');
    await watcher.nextType('presence');

    const p1 = await openClient(server);
    const p2 = await openClient(server);
    for (const p of [p1, p2]) {
      await p.hello('player', { name: 'Player' });
      p.send({ t: 'sub', id: 's', channels: ['lobby'] });
      await p.nextType('subscribed');
    }
    const join = await watcher.next((f) => f.t === 'presence' && f.uuid === 'player');
    expect(join).toMatchObject({ action: 'join', occupancy: 2 });

    await p1.closeCleanly();
    await sleep(80);
    expect(watcher.frames.filter((f) => f.t === 'presence')).toHaveLength(0);

    await p2.closeCleanly();
    const leave = await watcher.next((f) => f.t === 'presence' && f.uuid === 'player');
    expect(leave).toMatchObject({ action: 'leave', occupancy: 1 });
    await watcher.closeCleanly();
  });

  it('validates frames and channels, and requires hello first', async () => {
    const server = await makeServer();
    const c = await openClient(server);

    // Anything before hello is rejected and the socket is closed.
    c.send({ t: 'sub', id: 'x', channels: ['lobby'] });
    expect(await c.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.NOT_HELLO });
    await sleep(40);
    expect(c.closed).toBe(true);

    const d = await openClient(server);
    await d.hello('dave');
    d.sendRaw('this is not json');
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.BAD_FRAME });
    d.sendRaw('[1,2,3]');
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.BAD_FRAME });
    d.send({ t: 'nonsense', id: 'n1' });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'n1', code: ErrorCodes.UNKNOWN_TYPE });

    // Invalid channel: rejected atomically, connection stays usable.
    d.send({ t: 'sub', id: 'bad', channels: ['ok', 'has space'] });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'bad', code: ErrorCodes.INVALID_CHANNEL });
    d.send({ t: 'pub', id: 'bad2', channel: '', message: 1 });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'bad2', code: ErrorCodes.INVALID_CHANNEL });
    d.send({ t: 'pub', id: 'bad3', channel: 'lobby' });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'bad3', code: ErrorCodes.BAD_FRAME });
    d.send({ t: 'herenow', id: 'bad4', channel: 'no/slash' });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'bad4', code: ErrorCodes.INVALID_CHANNEL });

    // Too many channels.
    const many = Array.from({ length: 101 }, (_, i) => `c${i}`);
    d.send({ t: 'sub', id: 'many', channels: many });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ id: 'many', code: ErrorCodes.TOO_MANY_CHANNELS });

    // Nothing from the rejected sub was applied.
    d.send({ t: 'herenow', id: 'h', channel: 'ok' });
    expect((await d.nextType('herenow')).occupancy).toBe(0);

    // Still alive and working.
    d.send({ t: 'ping', id: 'p' });
    expect(await d.nextType('pong')).toEqual({ t: 'pong', id: 'p' });
    d.send({ t: 'sub', id: 'good', channels: ['ok'] });
    expect((await d.nextType('subscribed')).id).toBe('good');

    await d.closeCleanly();
  });

  it('rejects protocol mismatches and bad uuids', async () => {
    const server = await makeServer();
    const c = await openClient(server);
    c.send({ t: 'hello', protocol: 99, uuid: 'x' });
    expect(await c.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.PROTOCOL_MISMATCH });
    await sleep(40);
    expect(c.closed).toBe(true);

    const d = await openClient(server);
    d.send({ t: 'hello', protocol: PROTOCOL_VERSION, uuid: 'not valid uuid!' });
    expect(await d.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.BAD_FRAME });
    // Can still retry hello on the same socket.
    await d.hello('dave');
    await d.closeCleanly();
  });

  it('enforces the shared passcode when configured', async () => {
    const server = await makeServer({ secret: 'family-secret' });
    const noSecret = await openClient(server);
    noSecret.send({ t: 'hello', protocol: PROTOCOL_VERSION, uuid: 'a' });
    expect(await noSecret.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.AUTH_FAILED });
    await sleep(40);
    expect(noSecret.closed).toBe(true);

    const wrong = await openClient(server);
    wrong.send({ t: 'hello', protocol: PROTOCOL_VERSION, uuid: 'a', secret: 'guess' });
    expect(await wrong.next((f) => f.t === 'error')).toMatchObject({ code: ErrorCodes.AUTH_FAILED });

    const right = await openClient(server);
    await right.hello('alice', { secret: 'family-secret' });
    await right.closeCleanly();
  });

  it('closes connections that do not send hello (and on oversized frames)', async () => {
    const server = await makeServer({ helloTimeoutMs: 120 });
    const silent = await openClient(server);
    expect(await silent.next((f) => f.t === 'error', 1000)).toMatchObject({ code: ErrorCodes.NOT_HELLO });
    await sleep(60);
    expect(silent.closed).toBe(true);

    const serverSmall = await makeServer({ maxPayloadBytes: 256 });
    const c = await openClient(serverSmall);
    await c.hello('alice');
    c.send({ t: 'pub', id: 'big', channel: 'lobby', message: 'x'.repeat(1000) });
    await sleep(80);
    expect(c.closed).toBe(true);
  });

  it('drops clients that stop answering pings and reports presence timeout', async () => {
    // Heartbeat every 100 ms; a raw TCP socket that completes the HTTP upgrade but never
    // answers WebSocket pings is detected as dead.
    const server = await makeServer({ heartbeatIntervalMs: 100, presenceGraceMs: 20 });    const watcher = await openClient(server);
    await watcher.hello('watcher');
    watcher.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await watcher.nextType('subscribed');
    await watcher.nextType('presence');

    // A healthy ws client connects and subscribes; we then pause its auto-pong by
    // pausing the underlying socket so it cannot read pings or send pongs.
    const mute = await openClient(server);
    await mute.hello('mute');
    mute.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await mute.nextType('subscribed');
    await watcher.next((f) => f.t === 'presence' && f.uuid === 'mute' && f.action === 'join');
    const rawSocket = (mute.ws as unknown as { _socket: import('node:net').Socket })._socket;
    rawSocket.pause();

    const leave = await watcher.next((f) => f.t === 'presence' && f.uuid === 'mute', 3000);
    expect(leave).toMatchObject({ action: 'timeout', occupancy: 1 });
    mute.ws.terminate();
    await watcher.closeCleanly();
  });
});

describe('Hearth server HTTP + discovery', () => {
  it('serves /health, /info, status page, and upgrade hints', async () => {
    const server = await makeServer({ name: 'Game Night', id: 'srv-http' });
    const c = await openClient(server);
    await c.hello('alice', { name: 'Alice', device: 'tablet', app: 'Doodle Duel' });
    c.send({ t: 'sub', id: 's', channels: ['lobby'] });
    await c.nextType('subscribed');

    const healthRes = await fetch(`${server.address().url}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBe('*');
    const health = (await healthRes.json()) as Record<string, any>;
    expect(health).toMatchObject({
      ok: true,
      id: 'srv-http',
      name: 'Game Night',
      protocol: 1,
      wsPath: '/ws',
      authRequired: false,
      connections: 1,
    });
    expect(health.channels).toEqual([{ name: 'lobby', occupancy: 1, subscribers: 1 }]);
    expect(health.devices).toEqual([
      { uuid: 'alice', name: 'Alice', device: 'tablet', app: 'Doodle Duel', channels: ['lobby'], connections: 1 },
    ]);

    const info = (await (await fetch(`${server.address().url}/info`)).json()) as Record<string, unknown>;
    expect(info).toMatchObject({ ok: true, id: 'srv-http', name: 'Game Night', protocol: 1, wsPath: '/ws' });

    const page = await fetch(`${server.address().url}/`);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('Game Night');

    const wsPlain = await fetch(`${server.address().url}/ws`);
    expect(wsPlain.status).toBe(426);

    const missing = await fetch(`${server.address().url}/nope`);
    expect(missing.status).toBe(404);

    const preflight = await fetch(`${server.address().url}/health`, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);

    await c.closeCleanly();
  });

  it('serves static files safely when staticDir is set', async () => {
    const { mkdtemp, writeFile, mkdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(tmpdir(), 'hearth-static-'));
    await mkdir(path.join(dir, 'game'));
    await writeFile(path.join(dir, 'index.html'), '<h1>My games</h1>');
    await writeFile(path.join(dir, 'game', 'app.js'), 'console.log("game");');
    await writeFile(path.join(dir, '..', 'hearth-secret-outside.txt'), 'secret').catch(() => {});
    const server = await makeServer({ staticDir: dir });

    const root = await fetch(`${server.address().url}/`);
    expect(await root.text()).toBe('<h1>My games</h1>');
    const js = await fetch(`${server.address().url}/game/app.js`);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(await js.text()).toBe('console.log("game");');
    // /health still wins over static files.
    expect((await fetch(`${server.address().url}/health`)).status).toBe(200);
    // Traversal attempts stay inside the root (or 404).
    for (const attack of ['/../hearth-secret-outside.txt', '/%2e%2e/hearth-secret-outside.txt', '/game/..%2f..%2fhearth-secret-outside.txt']) {
      const res = await fetch(`${server.address().url}${attack}`);
      const body = await res.text();
      expect(body).not.toBe('secret');
    }
  });

  it('answers UDP discovery probes and reports the real listening port', async () => {
    const server = await makeServer({ name: 'Kitchen Phone', id: 'srv-udp' });
    const discoveryPort = server.getDiscoveryPort();
    expect(discoveryPort).toBeGreaterThan(0);

    const probe = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, t: 'discover' }));
    const announce = await new Promise<DiscoverAnnounce>((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      const timer = setTimeout(() => {
        sock.close();
        reject(new Error('no discovery reply'));
      }, 1500);
      sock.on('message', (msg) => {
        clearTimeout(timer);
        sock.close();
        resolve(JSON.parse(msg.toString('utf8')) as DiscoverAnnounce);
      });
      sock.bind(0, () => sock.send(probe, discoveryPort, '127.0.0.1'));
    });

    expect(announce).toEqual({
      magic: DISCOVERY_MAGIC,
      t: 'announce',
      id: 'srv-udp',
      name: 'Kitchen Phone',
      port: server.address().port,
      path: '/ws',
      protocol: PROTOCOL_VERSION,
      version: 'node-0.1.0',
      auth: false,
    });

    // Garbage datagrams are ignored without crashing the responder.
    await new Promise<void>((resolve) => {
      const sock = dgram.createSocket('udp4');
      sock.send(Buffer.from('not json at all'), discoveryPort, '127.0.0.1', () => sock.close(() => resolve()));
    });
    // And it still answers afterwards.
    const again = await fetch(`${server.address().url}/health`);
    expect(again.status).toBe(200);
  });
});
