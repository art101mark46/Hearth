#!/usr/bin/env node
/**
 * Cross-implementation test: runs the Kotlin server core (the exact classes the
 * Android app embeds) on a desktop JVM and drives it with the real JS SDK from
 * packages/client — WebSocket pub/sub, presence, HTTP status API, UDP discovery,
 * passcode auth, and reconnect-after-restart. Proves both implementations
 * speak the same wire protocol.
 *
 * Prerequisites: `npm run build` (client/protocol dist) and a JDK 17 + Android
 * SDK for Gradle (local.properties or ANDROID_HOME). Run with:
 *   node scripts/android-cross-impl.mjs      (or: npm run test:android)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(root, 'android');
const { HearthClient } = await import(pathToFileURL(path.join(root, 'packages/client/dist/index.js')).href);
const { discover } = await import(pathToFileURL(path.join(root, 'packages/client/dist/discovery.js')).href);

const children = new Set();
let stage = 'setup';

function gradleEnv() {
  const env = { ...process.env };
  if (!env.JAVA_HOME && existsSync('/home/arthur/tools/jdk-17')) env.JAVA_HOME = '/home/arthur/tools/jdk-17';
  if (!env.ANDROID_HOME && existsSync('/home/arthur/tools/android-sdk')) env.ANDROID_HOME = '/home/arthur/tools/android-sdk';
  if (env.JAVA_HOME) env.PATH = `${path.join(env.JAVA_HOME, 'bin')}:${env.PATH ?? ''}`;
  return env;
}

const env = gradleEnv();

function testClasspath() {
  const gradlew = path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const result = spawnSync(gradlew, ['-q', 'printTestClasspath', '--console=plain'], {
    cwd: androidDir,
    env,
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (result.status !== 0) {
    throw new Error(`Gradle failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('TEST_CLASSPATH='));
  if (!line) throw new Error(`TEST_CLASSPATH not found in Gradle output:\n${result.stdout}`);
  return line.slice('TEST_CLASSPATH='.length).trim();
}

function javaBinary() {
  const candidate = env.JAVA_HOME ? path.join(env.JAVA_HOME, 'bin', 'java') : 'java';
  const probe = spawnSync(candidate, ['-version'], { env, encoding: 'utf8' });
  if (probe.status !== 0) throw new Error(`java not runnable (${candidate}); set JAVA_HOME to a JDK 17+`);
  return candidate;
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '0.0.0.0', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

async function startKotlinServer(java, classpath, options) {
  const { port = 0, discoveryPort, name, secret = '', graceMs = 250 } = options;
  const child = spawn(java, ['-cp', classpath, 'dev.hearth.server.core.TestServerMain', String(port), String(discoveryPort), name, secret, String(graceMs)], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (process.env.HEARTH_TEST_VERBOSE) process.stderr.write(chunk);
  });
  const ready = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Kotlin server did not become ready in 20s:\n${stderr}`));
    }, 20_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/^READY (\d+) (-?\d+)/m);
      if (match) {
        clearTimeout(timer);
        resolve({ tcpPort: Number(match[1]), discoveryPort: Number(match[2]) });
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Kotlin server exited early (code=${code}, signal=${signal}):\n${stderr}`));
    });
  });
  return {
    child,
    ...ready,
    wsUrl: `ws://127.0.0.1:${ready.tcpPort}/ws`,
    httpUrl: `http://127.0.0.1:${ready.tcpPort}/`,
    logs: () => stderr,
    async kill(signal = 'SIGTERM') {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill(signal);
      await Promise.race([exited, sleep(3000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      children.delete(child);
    },
  };
}

async function until(what, fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function track(client) {
  const rec = { statuses: [], messages: [], presence: [] };
  client.addListener({
    status: (e) => rec.statuses.push(e),
    message: (e) => rec.messages.push(e),
    presence: (e) => rec.presence.push(e),
  });
  return rec;
}

async function getJson(url) {
  const res = await fetch(url);
  return { status: res.status, headers: res.headers, body: await res.text() };
}

async function main() {
  stage = 'building classpath';
  const classpath = testClasspath();
  const java = javaBinary();
  const created = [];

  const newClient = (options) => {
    const client = new HearthClient({ reconnectMinDelayMs: 80, reconnectMaxDelayMs: 200, requestTimeoutMs: 3000, ...options });
    created.push(client);
    return client;
  };

  try {
    // ================================================================ scenario 1: open server
    stage = 'open server: start + discovery + status API';
    const udpPort = await freeUdpPort();
    let server = await startKotlinServer(java, classpath, { discoveryPort: udpPort, name: 'Kotlin Hearth', graceMs: 250 });

    const health = JSON.parse((await getJson(`${server.httpUrl}health`)).body);
    assert.equal(health.ok, true);
    assert.equal(health.id, 'kotlin-test-server');
    assert.equal(health.name, 'Kotlin Hearth');
    assert.equal(health.version, 'android-0.1.0-test');
    assert.equal(health.protocol, 1);
    assert.equal(health.wsPath, '/ws');
    assert.equal(health.authRequired, false);
    assert.equal(health.connections, 0);
    assert.equal(health.discovery.enabled, true);
    assert.equal(health.discovery.port, udpPort);

    const page = await getJson(`${server.httpUrl}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(page.body, /Kotlin Hearth/);

    const discovered = await discover({ port: udpPort, hosts: ['127.0.0.1'], timeoutMs: 700 });
    const entry = discovered.find((d) => d.id === 'kotlin-test-server');
    assert.ok(entry, `JS discover() did not find the Kotlin server; got ${JSON.stringify(discovered)}`);
    assert.equal(entry.name, 'Kotlin Hearth');
    assert.equal(entry.port, server.tcpPort);
    assert.equal(entry.path, '/ws');
    assert.equal(entry.protocol, 1);
    assert.equal(entry.version, 'android-0.1.0-test');
    assert.equal(entry.auth, false);
    // discover() reports the source address of the reply, which may be the LAN address
    // (broadcast probe) rather than 127.0.0.1 (unicast probe).
    assert.match(entry.host, /^\d+\.\d+\.\d+\.\d+$/);
    assert.equal(entry.wsUrl, `ws://${entry.host}:${server.tcpPort}/ws`);
    assert.equal(entry.httpUrl, `http://${entry.host}:${server.tcpPort}/`);

    // ---------------------------------------------------------------- connect two JS clients
    stage = 'open server: connect, subscribe, presence';
    const alice = newClient({ url: entry.wsUrl, uuid: 'js-alice', name: 'JS Alice', device: 'Laptop', app: 'CrossTest', state: { level: 3 } });
    const recA = track(alice);
    await alice.connect();
    assert.equal(alice.connected, true);
    assert.equal(alice.server?.id, 'kotlin-test-server');
    assert.equal(alice.server?.version, 'android-0.1.0-test');
    await alice.subscribe('lobby');
    assert.deepEqual(alice.channels, ['lobby']);
    await until('alice join presence', () => recA.presence.find((p) => p.action === 'join' && p.uuid === 'js-alice' && p.occupancy === 1));
    const selfJoin = recA.presence.find((p) => p.action === 'join' && p.uuid === 'js-alice');
    assert.equal(selfJoin.name, 'JS Alice');
    assert.deepEqual(selfJoin.state, { level: 3 });
    assert.ok(typeof selfJoin.timetoken === 'string' && selfJoin.timetoken.length > 0);

    assert.ok((await alice.ping()) >= 0);

    const bob = newClient({ url: entry.wsUrl, uuid: 'js-bob', name: 'JS Bob', device: 'Tablet', app: 'CrossTest' });
    const recB = track(bob);
    await bob.connect();
    await bob.subscribe('lobby');
    const bobJoinForAlice = await until('alice sees bob join at occupancy 2', () => recA.presence.find((p) => p.action === 'join' && p.uuid === 'js-bob' && p.occupancy === 2));
    assert.equal(bobJoinForAlice.name, 'JS Bob');
    await until('bob sees own join at occupancy 2', () => recB.presence.find((p) => p.action === 'join' && p.uuid === 'js-bob' && p.occupancy === 2));
    // (Existing joins are not replayed to new subscribers; hereNow is the way to learn them.)

    // ---------------------------------------------------------------- pub/sub both ways
    stage = 'open server: publish / subscribe both ways';
    const pub = await alice.publish({ channel: 'lobby', message: { kind: 'move', x: 7 }, meta: { seq: 1 } });
    assert.equal(pub.channel, 'lobby');
    assert.ok(typeof pub.timetoken === 'string' && pub.timetoken.length > 0);
    const onBob = await until('bob receives alice message', () => recB.messages.find((m) => m.channel === 'lobby' && m.message?.kind === 'move'));
    assert.deepEqual(onBob.message, { kind: 'move', x: 7 });
    assert.deepEqual(onBob.meta, { seq: 1 });
    assert.equal(onBob.timetoken, pub.timetoken);
    assert.equal(onBob.from.uuid, 'js-alice');
    assert.equal(onBob.from.name, 'JS Alice');
    assert.equal(onBob.from.device, 'Laptop');
    assert.equal(onBob.from.app, 'CrossTest');
    assert.equal(onBob.from.state, undefined);
    assert.ok(typeof onBob.ts === 'number');
    await until('alice receives own message', () => recA.messages.find((m) => m.message?.kind === 'move' && m.timetoken === pub.timetoken));

    const pub2 = await bob.publish({ channel: 'lobby', message: ['a', 1, null] });
    const onAlice = await until('alice receives bob array message', () => recA.messages.find((m) => m.timetoken === pub2.timetoken));
    assert.deepEqual(onAlice.message, ['a', 1, null]);
    assert.equal(onAlice.from.uuid, 'js-bob');
    assert.equal(onAlice.from.name, 'JS Bob');

    // ---------------------------------------------------------------- hereNow + health
    stage = 'open server: hereNow + health snapshot';
    const here = await alice.hereNow('lobby');
    assert.equal(here.channel, 'lobby');
    assert.equal(here.occupancy, 2);
    const occA = here.occupants.find((o) => o.uuid === 'js-alice');
    const occB = here.occupants.find((o) => o.uuid === 'js-bob');
    assert.equal(occA?.name, 'JS Alice');
    assert.equal(occA?.device, 'Laptop');
    assert.equal(occA?.app, 'CrossTest');
    assert.deepEqual(occA?.state, { level: 3 });
    assert.equal(occB?.name, 'JS Bob');
    assert.equal(occB?.state, undefined);

    const health2 = JSON.parse((await getJson(`${server.httpUrl}health`)).body);
    assert.equal(health2.connections, 2);
    assert.equal(health2.devices.length, 2);
    const lobbyHealth = health2.channels.find((c) => c.name === 'lobby');
    assert.deepEqual(lobbyHealth, { name: 'lobby', occupancy: 2, subscribers: 2 });

    // ---------------------------------------------------------------- disconnect -> leave
    stage = 'open server: clean disconnect leaves after grace';
    const tLeave = Date.now();
    bob.disconnect();
    const leave = await until('alice sees bob leave', () => recA.presence.find((p) => p.action === 'leave' && p.uuid === 'js-bob'), 3000);
    assert.equal(leave.occupancy, 1);
    assert.ok(Date.now() - tLeave >= 150, 'leave arrived before the 250ms presence grace period');
    const health3 = JSON.parse((await getJson(`${server.httpUrl}health`)).body);
    assert.equal(health3.connections, 1);

    // ---------------------------------------------------------------- auto-resubscribe after server restart
    stage = 'open server: kill server, restart on same ports, SDK auto-reconnects and resubscribes';
    await alice.subscribe('game-2');
    assert.deepEqual([...alice.channels].sort(), ['game-2', 'lobby']);
    const oldTcpPort = server.tcpPort;
    await server.kill('SIGKILL');

    // The client should notice and start reconnecting.
    await until('alice status reconnecting', () => recA.statuses.find((s) => s.category === 'reconnecting'), 3000);
    assert.equal(alice.connected, false);

    const server2 = await startKotlinServer(java, classpath, { port: oldTcpPort, discoveryPort: udpPort, name: 'Kotlin Hearth', graceMs: 250 });
    server = server2;
    const reconnected = await until('alice reconnects', () => recA.statuses.find((s) => s.category === 'reconnected'), 12_000);
    assert.equal(reconnected.server?.id, 'kotlin-test-server');
    await until('alice resubscribed to both channels', () => alice.channels.length === 2 && alice.channels.includes('lobby') && alice.channels.includes('game-2'), 5000);
    assert.equal(alice.connected, true);

    // New device on the restarted server sees alice present and can exchange messages with her.
    const carol = newClient({ url: entry.wsUrl, uuid: 'js-carol', name: 'JS Carol' });
    const recC = track(carol);
    await carol.connect();
    await carol.subscribe('lobby');
    await until('carol sees own join', () => recC.presence.find((p) => p.action === 'join' && p.uuid === 'js-carol' && p.occupancy === 2), 5000);
    const here2 = await carol.hereNow('lobby');
    assert.equal(here2.occupancy, 2);
    assert.ok(here2.occupants.some((o) => o.uuid === 'js-alice' && o.state?.level === 3));
    const pub3 = await carol.publish({ channel: 'game-2', message: { hello: 'after-restart' } });
    const onAliceAfter = await until('alice receives message on auto-resubscribed channel', () => recA.messages.find((m) => m.timetoken === pub3.timetoken), 5000);
    assert.deepEqual(onAliceAfter.message, { hello: 'after-restart' });
    assert.equal(onAliceAfter.from.uuid, 'js-carol');

    carol.disconnect();
    alice.disconnect();
    await sleep(80);
    await server.kill();

    // ================================================================ scenario 2: passcode
    stage = 'secured server: auth failures and success';
    const udpPort2 = await freeUdpPort();
    const secured = await startKotlinServer(java, classpath, { discoveryPort: udpPort2, name: 'Locked Hearth', secret: 'family-pass', graceMs: 100 });
    const securedHealth = JSON.parse((await getJson(`${secured.httpUrl}health`)).body);
    assert.equal(securedHealth.authRequired, true);
    const found2 = await discover({ port: udpPort2, hosts: ['127.0.0.1'], timeoutMs: 700 });
    const securedEntry = found2.find((d) => d.id === 'kotlin-test-server');
    assert.ok(securedEntry, 'JS discover() did not find the secured Kotlin server');
    assert.equal(securedEntry.auth, true);

    const bad = newClient({ url: secured.wsUrl, uuid: 'js-bad', secret: 'wrong', reconnect: false });
    const recBad = track(bad);
    await assert.rejects(() => bad.connect(), (err) => err?.code === 'AUTH_FAILED');
    const errStatus = await until('AUTH_FAILED status event', () => recBad.statuses.find((s) => s.category === 'error' && s.error?.code === 'AUTH_FAILED'));
    assert.equal(errStatus.error?.code, 'AUTH_FAILED');
    assert.ok(recBad.statuses.some((s) => s.category === 'disconnected'));
    assert.equal(bad.connected, false);

    const missing = newClient({ url: secured.wsUrl, uuid: 'js-missing', reconnect: false });
    track(missing);
    await assert.rejects(() => missing.connect(), (err) => err?.code === 'AUTH_FAILED');

    const good = newClient({ url: secured.wsUrl, uuid: 'js-good', name: 'Good Client', secret: 'family-pass' });
    const recGood = track(good);
    await good.connect();
    assert.equal(good.connected, true);
    await good.subscribe('secret-room');
    await until('good client sees own join', () => recGood.presence.find((p) => p.action === 'join' && p.uuid === 'js-good' && p.occupancy === 1));
    const secretPub = await good.publish({ channel: 'secret-room', message: { ok: true } });
    const echoed = await until('good client receives own message', () => recGood.messages.find((m) => m.timetoken === secretPub.timetoken));
    assert.deepEqual(echoed.message, { ok: true });
    assert.ok((await good.hereNow('secret-room')).occupancy === 1);
    good.disconnect();
    await sleep(80);
    await secured.kill();

    console.log('Android/Kotlin server core <-> @hearth/client JS SDK cross-implementation test: OK');
  } catch (err) {
    console.error(`\nFAILED at stage: ${stage}\n`);
    throw err;
  } finally {
    for (const c of created) {
      try {
        c.disconnect();
      } catch {
        /* ignore */
      }
    }
    for (const child of children) child.kill('SIGKILL');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
