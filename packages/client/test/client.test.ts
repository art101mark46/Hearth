import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { HearthClient, HearthError } from '@hearth/client';
import { discover } from '@hearth/client/discovery';
import { createHearthServer, silentLogger, type HearthServer } from '@hearth/server';
import type { HearthMessageEvent, HearthPresenceEvent, HearthStatusEvent } from '@hearth/client';

const servers: HearthServer[] = [];
const clients: HearthClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      c.disconnect();
    } catch {
      /* ignore */
    }
  }
  for (const s of servers.splice(0)) await s.stop();
});

async function startServer(options: Record<string, unknown> = {}): Promise<HearthServer> {
  const server = createHearthServer({
    port: 0,
    discovery: { port: 0 },
    heartbeatIntervalMs: 250,
    presenceGraceMs: 40,
    name: 'Test Hearth',
    logger: silentLogger,
    ...options,
  });
  await server.start();
  servers.push(server);
  return server;
}

interface Recorder {
  statuses: HearthStatusEvent[];
  messages: HearthMessageEvent[];
  presence: HearthPresenceEvent[];
}

function track(client: HearthClient): Recorder {
  clients.push(client);
  const rec: Recorder = { statuses: [], messages: [], presence: [] };
  client.addListener({
    status: (e) => rec.statuses.push(e),
    message: (e) => rec.messages.push(e),
    presence: (e) => rec.presence.push(e),
  });
  return rec;
}

async function until<T>(what: string, fn: () => T | undefined | false | null, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

async function connectedClient(server: HearthServer, options: Record<string, unknown> = {}) {
  const client = new HearthClient({
    url: server.address().wsUrl,
    name: 'Tester',
    device: 'test-runner',
    app: 'vitest',
    reconnectMinDelayMs: 40,
    reconnectMaxDelayMs: 80,
    ...options,
  });
  const rec = track(client);
  await client.connect();
  return { client, rec };
}

describe('@hearth/client SDK', () => {
  it('discovers a server over UDP, then connects, subscribes, publishes and tracks presence', async () => {
    const server = await startServer({ name: 'Kitchen Counter', id: 'srv-e2e' });

    const found = await discover({
      port: server.getDiscoveryPort()!,
      hosts: ['127.0.0.1'],
      timeoutMs: 350,
    });
    expect(found.length).toBeGreaterThanOrEqual(1);
    const hit = found.find((s) => s.id === 'srv-e2e')!;
    expect(hit).toMatchObject({
      name: 'Kitchen Counter',
      port: server.address().port,
      path: '/ws',
      protocol: 1,
      auth: false,
      version: 'node-0.1.0',
    });
    expect(hit.host).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(hit.wsUrl).toBe(`ws://${hit.host}:${server.address().port}/ws`);
    expect(hit.httpUrl).toBe(`http://${hit.host}:${server.address().port}/`);

    const alice = new HearthClient({
      url: hit.wsUrl,
      uuid: 'alice-uuid',
      name: 'Alice',
      device: 'tablet',
      app: 'Doodle Duel',
      state: { color: 'red' },
    });
    const a = track(alice);
    await alice.connect();
    expect(alice.connected).toBe(true);
    expect(alice.uuid).toBe('alice-uuid');
    expect(alice.server).toEqual({ id: 'srv-e2e', name: 'Kitchen Counter', version: 'node-0.1.0' });
    expect(a.statuses[0]).toMatchObject({ category: 'connected', server: { id: 'srv-e2e' } });

    await alice.subscribe({ channels: ['lobby', 'room-1'] });
    expect(alice.channels.sort()).toEqual(['lobby', 'room-1']);
    await until('alice join', () => a.presence.find((p) => p.action === 'join' && p.uuid === 'alice-uuid' && p.channel === 'lobby'));
    expect(a.presence.find((p) => p.channel === 'lobby' && p.uuid === 'alice-uuid')!.name).toBe('Alice');

    const bob = new HearthClient({
      url: hit.wsUrl,
      uuid: 'bob-uuid',
      name: 'Bob',
      device: 'phone',
      app: 'Doodle Duel',
    });
    const b = track(bob);
    await bob.subscribe({ channels: ['lobby'] }); // called before the socket is even welcome
    await bob.connect();
    await until('bob subscribed', () => bob.channels.includes('lobby'));

    // Both see Bob join lobby; Alice's occupancy goes 1 -> 2.
    const bobJoinOnAlice = await until('alice sees bob join', () =>
      a.presence.find((p) => p.uuid === 'bob-uuid' && p.action === 'join'),
    );
    expect(bobJoinOnAlice).toMatchObject({ channel: 'lobby', occupancy: 2 });
    const bobOwnJoin = await until('bob own join', () => b.presence.find((p) => p.uuid === 'bob-uuid' && p.action === 'join'));
    expect(bobOwnJoin).toMatchObject({ occupancy: 2 });

    // Alice publishes; Bob receives, and the ack carries a timetoken.
    const ack = await alice.publish({
      channel: 'lobby',
      message: { move: { x: 3, y: 4 }, player: 'alice' },
      meta: { seq: 7 },
    });
    expect(ack.channel).toBe('lobby');
    expect(ack.timetoken).toMatch(/^\d+$/);

    const received = await until('bob message', () => b.messages[0]);
    expect(received.channel).toBe('lobby');
    expect(received.message).toEqual({ move: { x: 3, y: 5 - 1 }, player: 'alice' });
    expect(received.meta).toEqual({ seq: 7 });
    expect(received.from).toEqual({ uuid: 'alice-uuid', name: 'Alice', device: 'tablet', app: 'Doodle Duel' });
    expect(received.timetoken).toBe(ack.timetoken);
    expect(typeof received.ts).toBe('number');
    // Alice is subscribed to lobby too and gets her own message.
    await until('alice own message', () => a.messages.find((m) => m.timetoken === ack.timetoken));
    // room-1 gets nothing.
    expect(a.messages.filter((m) => m.channel === 'room-1')).toHaveLength(0);

    // hereNow
    const here = await bob.hereNow({ channel: 'lobby' });
    expect(here.occupancy).toBe(2);
    expect(here.occupants).toEqual([
      { uuid: 'alice-uuid', name: 'Alice', device: 'tablet', app: 'Doodle Duel', state: { color: 'red' } },
      { uuid: 'bob-uuid', name: 'Bob', device: 'phone', app: 'Doodle Duel' },
    ]);
    expect(await bob.hereNow('empty-channel')).toMatchObject({ occupancy: 0, occupants: [] });

    // App-level ping.
    expect(await alice.ping()).toBeGreaterThanOrEqual(0);

    // Bob unsubscribes: Alice sees a leave, Bob stops receiving.
    await bob.unsubscribe({ channels: ['lobby'] });
    const bobLeave = await until('alice sees bob leave', () => a.presence.find((p) => p.uuid === 'bob-uuid' && p.action === 'leave'));
    expect(bobLeave).toMatchObject({ channel: 'lobby', occupancy: 1 });

    await alice.publish({ channel: 'lobby', message: 'after-unsub' });
    await until('alice own second message', () => a.messages.find((m) => m.message === 'after-unsub'));
    await sleep(60);
    expect(b.messages.find((m) => m.message === 'after-unsub')).toBeUndefined();

    // Bob re-subscribes, then disconnects. Only the connection drop should announce him leaving.
    const joinsBefore = a.presence.filter((p) => p.uuid === 'bob-uuid' && p.action === 'join').length;
    const leavesBefore = a.presence.filter((p) => p.uuid === 'bob-uuid' && p.action === 'leave').length;
    await bob.subscribe('lobby');
    await until('alice sees bob rejoin', () => a.presence.filter((p) => p.uuid === 'bob-uuid' && p.action === 'join').length > joinsBefore);
    expect((await alice.hereNow('lobby')).occupancy).toBe(2);

    await bob.disconnect();
    const leaveAfterDisconnect = await until('alice sees bob disconnect', () =>
      a.presence.filter((p) => p.uuid === 'bob-uuid' && p.action === 'leave').length > leavesBefore
        ? a.presence.filter((p) => p.uuid === 'bob-uuid' && p.action === 'leave').at(-1)
        : undefined,
    );
    expect(leaveAfterDisconnect).toMatchObject({ channel: 'lobby', occupancy: 1 });
    expect((await alice.hereNow('lobby')).occupancy).toBe(1);
    expect(b.statuses.some((s) => s.category === 'disconnected')).toBe(true);

    // Subscribing again with the same client after an explicit disconnect is refused.
    await expect(bob.subscribe('lobby')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(bob.publish({ channel: 'lobby', message: 1 })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    await alice.disconnect();
  });

  it('reconnects automatically after the server restarts and restores subscriptions', async () => {
    const first = await startServer({ id: 'srv-restart', name: 'Restartable' });
    const port = first.address().port;

    const alice = new HearthClient({
      url: `ws://127.0.0.1:${port}/ws`,
      name: 'Alice',
      reconnect: true,
      reconnectMinDelayMs: 40,
      reconnectMaxDelayMs: 80,
      requestTimeoutMs: 400,
    });
    const a = track(alice);
    await alice.connect();
    await alice.subscribe('lobby');
    await until('initial join', () => a.presence.find((p) => p.action === 'join'));

    await first.stop(); // server goes away
    const statusesDuring = await until('reconnecting status', () => a.statuses.find((s) => s.category === 'reconnecting'));
    expect(statusesDuring.attempt).toBe(1);
    expect(statusesDuring.delayMs).toBe(40);
    expect(alice.connected).toBe(false);
    await expect(alice.publish({ channel: 'lobby', message: 'lost' })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    // Come back on the same port (retry briefly in case the OS is still releasing it).
    let second: HearthServer | null = null;
    for (let i = 0; i < 20 && !second; i++) {
      const candidate = createHearthServer({
        port,
        discovery: false,
        name: 'Restartable',
        id: 'srv-restart',
        heartbeatIntervalMs: 250,
        presenceGraceMs: 40,
        logger: silentLogger,
      });
      try {
        await candidate.start();
        second = candidate;
      } catch {
        await sleep(25);
      }
    }
    if (!second) throw new Error('could not restart server on the same port');
    servers.push(second);

    const reconnected = await until('reconnected status', () => a.statuses.find((s) => s.category === 'reconnected'), 4000);
    expect(reconnected.server?.id).toBe('srv-restart');
    expect(alice.connected).toBe(true);
    // The subscription was restored without the app doing anything.
    await until('resubscribed', () => alice.channels.includes('lobby'));
    await until('join on the new server', () =>
      a.presence.filter((p) => p.action === 'join' && p.uuid === alice.uuid).length >= 2,
    );

    const bob = new HearthClient({ url: `ws://127.0.0.1:${port}/ws`, name: 'Bob', reconnect: false });
    const b = track(bob);
    await bob.connect();
    await bob.subscribe('lobby');
    await bob.publish({ channel: 'lobby', message: 'welcome back' });
    const got = await until('message after reconnect', () => a.messages.find((m) => m.message === 'welcome back'));
    expect(got.from.name).toBe('Bob');
    // Both devices are present together on the restarted server.
    expect((await bob.hereNow('lobby')).occupancy).toBe(2);
    expect(a.presence.some((p) => p.uuid === bob.uuid && p.action === 'join')).toBe(true);

    await alice.disconnect();
    await bob.disconnect();
  });

  it('surfaces an auth failure and connects with the right passcode', async () => {
    const server = await startServer({ secret: 'open-sesame', id: 'srv-auth' });

    const bad = new HearthClient({
      url: server.address().wsUrl,
      secret: 'wrong',
      reconnect: false,
      requestTimeoutMs: 1500,
    });
    const badRec = track(bad);
    await expect(bad.connect()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    const errStatus = await until('error status', () => badRec.statuses.find((s) => s.category === 'error'));
    expect(errStatus.error?.code).toBe('AUTH_FAILED');
    expect(badRec.statuses.some((s) => s.category === 'disconnected')).toBe(true);
    expect(bad.connected).toBe(false);

    const good = new HearthClient({ url: server.address().wsUrl, secret: 'open-sesame' });
    track(good);
    await good.connect();
    expect(good.connected).toBe(true);
    await good.subscribe('lobby');
    await expect(good.ping()).resolves.toBeGreaterThanOrEqual(0);
    await good.disconnect();
  });

  it('validates arguments and refuses work before connecting when autoConnect is off', async () => {
    const server = await startServer();
    const client = new HearthClient({ url: server.address().wsUrl, autoConnect: false });
    track(client);

    expect(client.connected).toBe(false);
    await expect(client.subscribe('lobby')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(client.publish({ channel: 'lobby', message: 1 })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(client.hereNow('lobby')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    await client.connect();
    await expect(client.subscribe('bad channel')).rejects.toBeInstanceOf(HearthError);
    await expect(client.subscribe('bad channel')).rejects.toMatchObject({ code: 'INVALID_CHANNEL' });
    await expect(client.publish({ channel: 'bad channel', message: 1 })).rejects.toMatchObject({ code: 'INVALID_CHANNEL' });
    await expect(client.publish({ channel: 'lobby', message: undefined })).rejects.toMatchObject({ code: 'BAD_FRAME' });
    await expect(client.hereNow('')).rejects.toMatchObject({ code: 'INVALID_CHANNEL' });
    // None of the rejected calls broke the connection.
    expect(client.connected).toBe(true);
    await client.subscribe('lobby');
    expect(client.channels).toEqual(['lobby']);

    // Subscribing twice is harmless and idempotent.
    await client.subscribe(['lobby', 'lobby']);
    expect(client.channels).toEqual(['lobby']);

    await client.unsubscribe('never-subscribed');
    expect(client.channels).toEqual(['lobby']);
    await client.disconnect();
  });

  it('stops reconnecting after disconnect() and can be connect()ed again', async () => {
    const server = await startServer();
    const client = new HearthClient({
      url: server.address().wsUrl,
      reconnectMinDelayMs: 30,
      reconnectMaxDelayMs: 60,
    });
    const rec = track(client);
    await client.connect();
    await client.subscribe('lobby');
    await client.disconnect();
    expect(client.channels).toEqual([]);
    const statusCount = rec.statuses.length;
    await sleep(150);
    expect(rec.statuses.length).toBe(statusCount); // no reconnect attempts

    // Explicit reconnect works and previous subscriptions were forgotten.
    await client.connect();
    expect(client.connected).toBe(true);
    expect(client.channels).toEqual([]);
    await client.subscribe('lobby');
    expect(client.channels).toEqual(['lobby']);
    await client.disconnect();
  });

  it('handles a server that rejects the passcode on a reconnect-enabled client without crashing', async () => {
    const server = await startServer({ secret: 'right' });
    const client = new HearthClient({
      url: server.address().wsUrl,
      secret: 'wrong',
      reconnect: true,
      reconnectMinDelayMs: 30,
      reconnectMaxDelayMs: 40,
    });
    const rec = track(client);
    await sleep(220);
    expect(rec.statuses.filter((s) => s.category === 'error').every((s) => s.error?.code === 'AUTH_FAILED')).toBe(true);
    expect(rec.statuses.some((s) => s.category === 'reconnecting')).toBe(true);
    expect(client.connected).toBe(false);
    client.disconnect();
    await sleep(80);
    const count = rec.statuses.length;
    await sleep(100);
    expect(rec.statuses.length).toBe(count); // fully stopped
  });
});
