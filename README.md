# Hearth

**A self-hosted, LAN-only PubNub alternative for family games.** One spare Android phone runs the server on Wi-Fi or its own hotspot; family phones and tablets find it on the network and exchange real-time messages and presence. No internet, no accounts, no cloud.

> **Hearth is a working name.** Branding, the Android application id (`dev.hearth.server`), and npm package names (`@hearth/*`) are placeholders — see [Renaming](#renaming).

This is milestone 1: **pub/sub channels, presence (who is online, join/leave/timeout), LAN discovery, automatic reconnection, and a configurable client SDK.** Rooms, message history/replay, and an auth manager are intentionally not included yet.

---

## What's in the box

| Path | What it is |
| --- | --- |
| `packages/protocol` | Wire protocol v1: constants, TypeScript frame types, validation, discovery types. Single source of truth shared by server and client. |
| `packages/server` | Node.js reference server + CLI (`ws` is its only runtime dependency). Serves the WebSocket endpoint, a small HTTP status API, LAN discovery, and optional static game files. |
| `packages/client` | Zero-dependency JavaScript/TypeScript SDK (browser and Node): pub/sub, presence, discovery (Node), auto-reconnect and auto-resubscribe. Ships a single-file browser bundle with a global `Hearth`. |
| `android/` | Native Android app (Kotlin, zero third-party runtime dependencies): foreground service running the same protocol, a start/stop/settings screen, keep-awake locks, boot start. |
| `examples/demo` | Browser lobby demo (chat + presence + quick signals) served by the Node server. |
| `scripts/android-cross-impl.mjs` | Runs the Kotlin server core on a desktop JVM and drives it with the real JS SDK, proving both implementations speak the same protocol. |
| `PROTOCOL.md` | The complete wire-protocol specification (frames, presence semantics, discovery, errors). |

```
  Android phone (server)                         Family devices
 ┌───────────────────────────┐          ┌───────────────────────────────┐
 │ Hearth app                │          │ Browser game                  │
 │  ServerService (foreground│          │  <script src=".../hearth.js"> │
 │  service, wake + Wi-Fi    │◄──ws────►│  Hearth.fromLocation()        │
 │  locks)                   │          │                               │
 │   └─ HearthServer (Kotlin)│          ├───────────────────────────────┤
 │       ├─ WebSocket /ws    │          │ Node bot / tool               │
 │       ├─ HTTP /health /   │◄──http──►│  @hearth/client + discovery   │
 │       └─ UDP discovery    │◄──udp───►│  discover()                   │
 └───────────────────────────┘          └───────────────────────────────┘
```

The Node server in `packages/server` implements the exact same protocol and is handy for development on a laptop.

---

## Quick start (Node server + demo)

Requires Node.js 20+.

```bash
npm install
npm run demo        # builds everything, starts the server at :8080 with examples/demo, discovery on UDP 41234
```

Open <http://localhost:8080/> on the laptop. To let other devices join, open `http://<laptop-ip>:8080/` on the same Wi-Fi. The server also prints its LAN addresses on startup.

Try a passcode, a different port, or another static folder:

```bash
npm run build
node packages/server/dist/cli.js --name "Living Room" --port 8080 --secret family-pass --static examples/demo
node packages/server/dist/cli.js --help
```

CLI options: `--port`, `--host`, `--name`, `--id`, `--secret`, `--discovery-port`, `--no-discovery`, `--static <dir>`, `--heartbeat-ms`, `--grace-ms`, `--quiet`.

HTTP endpoints on the server (Node and Android alike):

| Endpoint | Purpose |
| --- | --- |
| `GET /` | Self-contained status page (server name, connected devices, channels; refreshes itself). |
| `GET /health` | JSON snapshot for the app / monitoring: `connections`, `devices[]`, `channels[]`, `discovery`, `uptimeMs`, … |
| `GET /info` | Small JSON identity: `id`, `name`, `version`, `protocol`, `wsPath`, `authRequired`. |
| `GET /sdk/hearth.js` | Node server only: serves the built browser SDK (`packages/client/dist/hearth.js`). |
| `WS /ws` | The realtime endpoint. |
| `*` (other) | Node server with `--static <dir>`: static game files (directory traversal is blocked). |

---

## Client SDK in a game

### Browser

If a page is served by the Node server, load the SDK straight from it:

```html
<script src="/sdk/hearth.js"></script>
<script>
  // On a page served by the server: host defaults to location.hostname.
  const client = Hearth.fromLocation({
    name: 'Sam’s tablet',
    device: 'tablet',
    app: 'Doodle Duel',
  });

  // Pages hosted elsewhere on the LAN cannot use UDP discovery — give the server's host/IP.
  // const client = new Hearth({ host: '192.168.1.20', port: 8080, ... });

  client.addListener({
    status(e) {
      // e.category: connected | reconnected | reconnecting | disconnected | error
      if (e.category === 'disconnected' || e.category === 'reconnecting') showReconnectingBanner(e);
    },
    presence(e) {
      // e.action: 'join' | 'leave' | 'timeout'; e.uuid, e.name, e.state, e.occupancy
    },
    message(e) {
      // e.channel, e.message, e.meta, e.from { uuid, name, device, app }, e.timetoken, e.ts
    },
  });

  client.subscribe(['room-42', 'signals']);              // waits while connecting; auto-restored on reconnect
  client.publish({ channel: 'room-42', message: { kind: 'move', x: 3, y: 7 }, meta: { seq: 12 } });
  const here = await client.hereNow('room-42');          // { occupancy, occupants[], timetoken }
</script>
```

A single-file ESM build is also produced at `packages/client/dist/hearth.mjs` for bundlers / `<script type="module">`.

### Node

```ts
import { HearthClient, HearthError } from '@hearth/client';
import { discover } from '@hearth/client/discovery';

const servers = await discover({ timeoutMs: 1500 });     // UDP broadcast on port 41234 + unicast probes
const server = servers[0];

const client = new HearthClient({
  url: server.wsUrl,
  uuid: 'bot-1',
  name: 'Scorekeeper',
  app: 'Doodle Duel',
  secret: server.auth ? process.env.HEARTH_SECRET : undefined,
});

await client.connect();
await client.subscribe('room-42');
client.addListener({ message: (e) => console.log(e.from.name, e.message) });
await client.publish({ channel: 'room-42', message: { score: 10 } });
```

Without discovery, point the client at a host and port: `new HearthClient({ host: '192.168.1.20', port: 8080 })` or `{ url: 'ws://192.168.1.20:8080/ws' }`.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `host`, `port`, `secure`, `path`, `url` | `location.hostname` (browser) / `127.0.0.1` (Node), `8080`, `false`, `/ws` | Where the WebSocket lives. `url` overrides the rest. |
| `uuid` | generated | Stable per-device id. Reuse the same uuid across sessions (the demo stores it in `localStorage`). Presence is tracked per uuid. |
| `name`, `device`, `app`, `state` | – | Friendly metadata shown to other players. `state` is any JSON value (e.g. `{ level: 3 }`), included in `hereNow` and `join` presence. |
| `secret` | – | Shared passcode for servers started with one. |
| `autoConnect` | `true` | Connect on construction. Set `false` to call `connect()` yourself. |
| `reconnect` | `true` | Exponential backoff reconnect after drops. First delay 250 ms, doubling up to 5000 ms (`reconnectMinDelayMs`, `reconnectMaxDelayMs`). |
| `requestTimeoutMs` | `10000` | Per-request timeout (publish, hereNow, subscribe ack, hello). |
| `WebSocket` | global `WebSocket` | Inject a WebSocket implementation (e.g. React Native). |

### Methods and events

- `connect(): Promise<void>`, `disconnect(): void` (stays down until `connect()`/`reconnect()`), `reconnect(): Promise<void>`.
- `subscribe(input)`, `unsubscribe(input)` — a channel name, an array, or `{ channels }`. `subscribe()` called while connecting waits for the connection; subscriptions are remembered by the SDK (while connected they are listed in `client.channels`) and restored automatically after every reconnect.
- `publish({ channel, message, meta? }): Promise<{ channel, timetoken }>` — `message`/`meta` can be any JSON value. Rejects with `NOT_CONNECTED` while the socket is down.
- `hereNow(channel): Promise<{ channel, occupancy, occupants, timetoken }>` — works even if you are not subscribed.
- `ping(): Promise<number>` — application-level round trip in ms.
- `addListener({ status?, presence?, message? })`, `removeListener(listener)`.
- `Hearth.fromLocation(options)`, `Hearth.generateUUID()`.
- Errors are `HearthError` with a `.code` from `ErrorCodes` (e.g. `AUTH_FAILED`, `INVALID_CHANNEL`, `REQUEST_TIMEOUT`). `import { Hearth, HearthClient, ErrorCodes, HearthError } from '@hearth/client'` — `Hearth` is an alias of `HearthClient` and also the default export.

Presence and reconnect behaviour in one line: subscriptions and presence survive short drops **without other players noticing** — the server holds a device's presence for `presenceGraceMs` (default 5 s) and suppresses the `leave`/`join` pair if the device comes back in time.

---

## Running the server on an Android phone

The app in `android/` is the real target: a spare phone or tablet stays on the family Wi-Fi (or its own hotspot) and serves everyone else.

### Build

Prerequisites: JDK 17, Android SDK with platform 35 and build-tools (or Android Studio). Point Gradle at the SDK with `ANDROID_HOME` or `android/local.properties` (`sdk.dir=/path/to/android-sdk`).

```bash
cd android
./gradlew :app:assembleDebug        # debug build → app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease      # release build → app/build/outputs/apk/release/app-release.apk
./gradlew :app:testDebugUnitTest    # JVM tests for the server core
```

The first Gradle run downloads the Android Gradle Plugin and Kotlin compiler. The release APK is deliberately signed with the debug keystore so it can be sideloaded onto family devices; swap in your own keystore before distributing it widely.

### Install

- With USB debugging: `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`
- Or copy the APK to the phone (cloud drive, USB, `python3 -m http.server`) and open it, allowing installs from that source.

The debug build has application id `dev.hearth.server.debug` and can be installed beside the release build (`dev.hearth.server`).

### Use

1. Open **Hearth** and press **Start server**. The phone shows the address to use, e.g. `http://192.168.1.20:8080` (also `ws://192.168.1.20:8080/ws`).
2. Put every player's phone/tablet on the **same Wi-Fi** as the server phone — or turn on the server phone's **hotspot** and have everyone join that. (Hotspot clients usually cannot see each other directly; they can all reach the phone running the server.)
3. In the game, connect with the SDK using that host/port, or on Node call `discover()` to find the server automatically. `Copy address` copies the URL; `Open status page` opens `/` on the phone itself.
4. Keep the phone plugged in if possible. While the server runs it holds a partial wake lock and a high-performance Wi-Fi lock, and shows an ongoing notification with a **Stop** action. "Connected devices" on the main screen lists who is online and on which channels.

Settings on the main screen:

| Setting | Default | Notes |
| --- | --- | --- |
| Server name | device make + model, e.g. "Google Pixel 8" | Shown in discovery, `welcome.server.name`, and the status page. |
| Server port (TCP) | `8080` | Range 1024–65535 (no root needed). |
| Discovery port (UDP) | `41234` | Must match what clients probe. |
| Passcode | empty (open server) | When set, clients must send the same `secret` in `hello`; others get `AUTH_FAILED`. |
| LAN discovery | on | Answers UDP discovery probes so Node tools can find the server automatically. |
| Start on boot | off | Starts the server after the phone reboots (some Android versions restrict foreground-service starts from boot; if so, open the app and press Start). |

**Saving settings restarts the running server** on the new settings; connected clients reconnect and resubscribe automatically.

### Notes and limitations of the Android app

- The app serves the status page and JSON API (`/`, `/health`, `/info`), **not** game files — there is no static-file hosting or `/sdk/hearth.js` in the Android build yet. Host games separately on the LAN (laptop, another static server, or a local file) and load `packages/client/dist/hearth.js`; or use the Node server on a laptop when you want everything from one origin.
- A browser page cannot send UDP, so browser games need the server's host/IP (or `Hearth.fromLocation()` when the page is served by the Node server). Node tools and bots can use UDP `discover()`.
- Mobile browsers throttle background tabs; games should treat the `reconnecting`/`reconnected` status events as normal and rely on auto-resubscribe.
- Traffic is plain `ws://` JSON with an optional shared passcode. It is meant for a trusted home/family network, not for exposure to the internet.
- No message history/replay, rooms, or per-user accounts yet — see the roadmap.

---

## Architecture and project layout

```
packages/protocol/src/index.ts     protocol constants, frame types, validation, ErrorCodes
packages/server/src/server.ts      Node reference server: HTTP + WS upgrade, pub/sub, presence, heartbeat
packages/server/src/discovery.ts   UDP discovery responder (Node)
packages/server/src/static.ts      safe static file serving for --static
packages/server/src/status-page.ts Node status page at /
packages/server/src/cli.ts          hearth-server CLI
packages/client/src/index.ts       HearthClient SDK (zero dependencies)
packages/client/src/discovery.ts   Node UDP discover()
packages/client/build.mjs          esbuild → dist/hearth.js (IIFE, global Hearth) + dist/hearth.mjs (ESM)
examples/demo/                     browser lobby demo
android/app/src/main/java/dev/hearth/server/
  core/HearthServer.kt             Kotlin server core: WebSocket, pub/sub, presence, heartbeat, HTTP API
  core/WebSocketIo.kt              RFC 6455 framing/handshake (pure JVM, no third-party libs)
  core/HttpRequest.kt              minimal HTTP request-head parser
  core/DiscoveryResponder.kt       UDP discovery responder
  core/StatusPage.kt               HTML status page
  core/Protocol.kt                 protocol constants/validation (mirrors packages/protocol)
  ServerService.kt                 foreground service, wake/Wi-Fi/multicast locks, notification
  MainActivity.kt                  start/stop, live status, devices, settings
  ServerSettings.kt, NetworkUtils.kt, BootReceiver.kt
android/app/src/test/java/...      JVM tests for the core + TestServerMain for cross-impl testing
scripts/android-cross-impl.mjs     JS SDK ↔ Kotlin server compatibility test
PROTOCOL.md                        wire protocol specification
```

Key design points:

- **One protocol, two server implementations.** `packages/protocol` and `android/.../Protocol.kt` describe the same v1 protocol; `scripts/android-cross-impl.mjs` keeps them honest by running the JS SDK against the Kotlin core.
- **JSON text frames** keep games simple to debug. Channels are flat names; messages and `meta` are arbitrary JSON.
- **Presence is per device (`uuid`)**, not per connection: a device with two tabs open is one occupant; it leaves only after its last connection drops and the grace period expires.
- **The Android server runs its core on plain JVM sockets**, not Android APIs, so the whole server can be unit-tested on a laptop and cross-tested with the JS SDK.

---

## Testing

```bash
npm run build
npm test                    # 20 Vitest tests: Node server + JS SDK (pub/sub, presence, auth, discovery, reconnect, …)

cd android
./gradlew :app:testDebugUnitTest    # 9 JVM tests for the Kotlin server core (real sockets/HTTP/UDP)

# From the repo root, with JAVA_HOME (JDK 17) and the Android SDK available:
npm run test:android        # JS SDK ⇄ Kotlin server cross-implementation test on a desktop JVM
```

`npm test` spawns real servers on ephemeral ports and exercises the protocol with real WebSocket, HTTP, and UDP traffic. The Android JVM tests do the same against the Kotlin core (WebSocket framing, pub/sub, presence grace and reconnect suppression, heartbeat drop, auth/protocol errors, size limits, HTTP API, status-page escaping, UDP discovery, stop/restart on the same ports). The cross-implementation test starts `TestServerMain`, discovers it from Node with `discover()`, connects real `HearthClient`s, exercises messages/presence/hereNow, kills the server with `SIGKILL`, restarts it on the same ports, and checks that the SDK reconnects and resubscribes automatically; it then repeats the essentials behind a passcode.

Still untested: a **real physical phone**, **real Wi-Fi/hotspot networking**, Doze/OEM battery restrictions, boot start, and UDP discovery from a second machine on a LAN. The app was exercised on an Android 15 (API 35) emulator however: install and launch, Start/Stop, live status and device list, the JS SDK connecting over the network and exchanging messages/presence/`hereNow`, changing the server name + Save restarting the server while the SDK reconnected and resubscribed on its own, the foreground notification with its Stop action while the app was backgrounded, and stopping the service externally leaving the screen in a consistent Stopped state. UDP discovery is covered by the JVM tests.

---

## Renaming

Nothing depends on the name "Hearth" except strings and identifiers listed here:

- npm packages and imports: `@hearth/protocol`, `@hearth/server`, `@hearth/client` (package names, `workspace:*`/version refs in the three `package.json` files, imports throughout `packages/` and `examples/`, `vitest.config.ts` aliases, `tsconfig` path mappings if any).
- Android: `namespace`/`applicationId` in `android/app/build.gradle.kts`, `package dev.hearth.server…` in Kotlin sources and their directory paths, `android:name` in `AndroidManifest.xml` (relative names follow the namespace), strings such as `app_name`, `Hearth:server` wake-lock tags, notification channel text, and the `dev.hearth.server.action.*` intent actions.
- Protocol/discovery magic: `hearth/1` in `packages/protocol` and `Protocol.kt` (changing it requires updating both and all clients).
- SDK globals: `globalThis.Hearth`, banner text in `packages/client/build.mjs`, and the Android version prefix `android-…` / Node version prefix `node-…` if you care.
- Docs and UI copy: this file, `PROTOCOL.md`, demo page, status pages.

A project-wide search-and-replace of `hearth`/`Hearth` plus moving the Kotlin package directories covers almost everything.

---

## Roadmap ideas

- Static game hosting / `/sdk/hearth.js` from the Android app (so one phone serves games + server).
- QR code / deep link on the Android screen for joining a game.
- Message history & replay with timetokens, rooms/presence groups.
- Auth manager (per-device keys, rotating passcodes), TLS for untrusted networks.
- iOS/desktop wrapper, Android emulator/device CI, and Play Store-friendly release signing.


## License and attribution

Hearth is distributed under the [Apache License 2.0](LICENSE). Copyright 2026 Arthur Banks. See [NOTICE](NOTICE) for project attribution and [CITATION.cff](CITATION.cff) for citation metadata.

If you use Hearth in a game or other project, attribution is appreciated:

> Networking powered by Hearth — https://github.com/art101mark46/Hearth

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance and [SECURITY.md](SECURITY.md) for vulnerability reporting.
