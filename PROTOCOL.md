# Hearth protocol v1

This document is the normative description of what Hearth clients and servers say to each other. The TypeScript types in `packages/protocol/src/index.ts` and the Kotlin constants in `android/app/src/main/java/dev/hearth/server/core/Protocol.kt` mirror it; the Node server (`packages/server`) and the Android server (`android/.../core/HearthServer.kt`) are two independent implementations that pass the same conformance tests (see `scripts/android-cross-impl.mjs`).

- [1. Transport](#1-transport)
- [2. Connection lifecycle](#2-connection-lifecycle)
- [3. Frames](#3-frames)
- [4. Channels and subscriptions](#4-channels-and-subscriptions)
- [5. Publishing](#5-publishing)
- [6. Presence](#6-presence)
- [7. Timetokens](#7-timetokens)
- [8. Heartbeat and dead connections](#8-heartbeat-and-dead-connections)
- [9. Errors, limits and validation](#9-errors-limits-and-validation)
- [10. LAN discovery (UDP)](#10-lan-discovery-udp)
- [11. HTTP endpoints](#11-http-endpoints)
- [12. Example session](#12-example-session)
- [13. Versioning and implementation notes](#13-versioning-and-implementation-notes)

---

## 1. Transport

- **TCP port** default `8080` (HTTP and WebSocket share it; Android app uses ports 1024–65535).
- **WebSocket endpoint** `/ws`, RFC 6455, HTTP/1.1 upgrade. No subprotocol is requested or negotiated. Extensions such as `permessage-deflate` are not negotiated.
- **Frames** are UTF-8 JSON objects sent as WebSocket **text** frames. Binary frames are rejected with `BAD_FRAME` (the connection stays open). Fragmented messages are reassembled.
- **Flow direction:** the server may push frames (`msg`, `presence`, `error`) at any time. Frames for one connection are written in FIFO order.
- **Size limit:** default 65 536 bytes per WebSocket message (single frame or reassembled). A larger frame gets an `error` with `TOO_LARGE`, then the server closes with WebSocket code `1009`. Control frames follow RFC 6455 (≤ 125 bytes payload).
- Clients must mask frames (RFC 6455); servers must not. Violations close with `1002`.
- Message objects (`message`, `meta`, `state`) may be **any JSON value** — objects, arrays, strings, numbers, booleans, `null`.

Every frame is a JSON object with a string field `t` naming its type. Unknown fields are ignored.

---

## 2. Connection lifecycle

1. Client opens the WebSocket to `/ws`.
2. Client sends **`hello`** as its first frame.
3. Server replies **`welcome`** (or an `error`, possibly followed by close).
4. Client may then send `sub`, `unsub`, `pub`, `herenow`, `ping` at any time.
5. Either side may close the WebSocket. A clean close (code `1000`/`1001`) counts as leaving; an abrupt drop, other close codes, or a missed heartbeat count as a timeout (see [presence](#6-presence)).

Rules for `hello`:

- If no `hello` arrives within **`helloTimeoutMs`** (default 5 000 ms) of the upgrade, the server sends `error` `NOT_HELLO` and closes with `1008`.
- Any frame other than `hello` before `hello` → `error` `NOT_HELLO`, close `1008`.
- A second `hello` on the same connection → `error` `BAD_FRAME` (connection stays open, the first identity is kept).
- `protocol` must equal `1` → otherwise `error` `PROTOCOL_MISMATCH`, close `1002`.
- `uuid` must match the UUID pattern (see [validation](#9-errors-limits-and-validation)); invalid → `error` `BAD_FRAME` (connection stays open, `hello` may be retried).
- If the server was configured with a shared passcode (`secret`), `hello.secret` must equal it (compared in constant time over SHA-256 digests) → otherwise `error` `AUTH_FAILED`, close `1008`. When the server has no passcode, `secret` is ignored.

`welcome` tells the client the server's identity and the active timing parameters:

```json
{
  "t": "welcome", "protocol": 1, "uuid": "alice",
  "server": { "id": "server-7f3c…", "name": "Living Room", "version": "node-0.1.0" },
  "timetoken": "17977122837620000", "ts": 1797712283762,
  "heartbeatIntervalMs": 10000, "presenceGraceMs": 5000, "maxPayloadBytes": 65536
}
```

The hello identity carries optional metadata: `name` (≤ 64 chars), `device` (≤ 32), `app` (≤ 48), all trimmed (empty → omitted, longer → truncated) and `state` (any JSON). The public device info shown to other players is `{ uuid, name?, device?, app? }`; `state` is only exposed in `herenow` occupants and `presence` frames.

---

## 3. Frames

### Client → server

| `t` | Fields | Reply |
| --- | --- | --- |
| `hello` | `protocol: number`, `uuid: string`, `name?`, `device?`, `app?`, `state?`, `secret?` | `welcome` |
| `sub` | `id: string`, `channels: string[]` (1–100 valid names, duplicates ignored) | `subscribed` (+ `presence` broadcasts) |
| `unsub` | `id: string`, `channels: string[]` | `unsubscribed` |
| `pub` | `id: string`, `channel: string`, `message: any`, `meta?: any` | `puback` (+ `msg` broadcast) |
| `herenow` | `id: string`, `channel: string` | `herenow` |
| `ping` | `id?: string` | `pong` |

`id` is a client-chosen request id matching `^[A-Za-z0-9_.:-]{1,64}$`. Replies echo it. Requests are processed in arrival order; `id`s only need to be unique among in-flight requests. `unsub` and `herenow`/`pub`/`sub` require an `id`; `ping` does not.

### Server → client

| `t` | Fields | Meaning |
| --- | --- | --- |
| `welcome` | `protocol`, `uuid`, `server { id, name, version }`, `timetoken`, `ts`, `heartbeatIntervalMs`, `presenceGraceMs`, `maxPayloadBytes` | Reply to `hello`. |
| `subscribed` | `id`, `channels: { [name]: { timetoken } }` | Reply to `sub`. |
| `unsubscribed` | `id`, `channels: string[]` | Reply to `unsub`; echoes the requested (valid) channel names. |
| `puback` | `id`, `channel`, `timetoken` | Reply to `pub`; sent before the message is broadcast. |
| `herenow` | `id`, `channel`, `occupancy`, `occupants: DeviceInfo[]`, `timetoken` | Reply to `herenow`. Each occupant may include `state`. |
| `msg` | `channel`, `message`, `meta?`, `from: DeviceInfo`, `timetoken`, `ts` | A published message. `from` never includes `state`. |
| `presence` | `channel`, `action: "join" \| "leave" \| "timeout"`, `uuid`, `name?`, `state?`, `occupancy`, `timetoken`, `ts` | A device joined or left a channel. `state` is included when the member has one. |
| `pong` | `id?` | Reply to application-level `ping`. |
| `error` | `code`, `message`, `id?` | An error; `id` is set when it answers a specific request. |

Server-initiated errors may arrive at any time. A client should surface `error.code` to the application and must not assume that receiving an `error` means the connection was closed (some errors are fatal, most are not — see the table in [§9](#9-errors-limits-and-validation)).

---

## 4. Channels and subscriptions

- **Channel names** match `^[A-Za-z0-9._:~-]{1,128}$`. Channels are created on first use and garbage-collected when they have no subscribers, members (including grace-period members), or pending leaves.
- A `sub`/`unsub` request takes an array of 1–100 channel names; more than 100 → `TOO_MANY_CHANNELS`. Any invalid name rejects the whole request with `INVALID_CHANNEL` (nothing in it is applied). Duplicate names within one request are collapsed.
- Subscriptions are **per connection**. Subscribing again to a channel you already have is idempotent: you still get a `subscribed` ack with a fresh timetoken, but no presence event unless the device was not already a member of the channel (for example while inside its grace period — then the subscription is restored and the pending leave is cancelled, with no `join`).
- On success the server sends `subscribed` first, then any resulting `presence` `join` broadcasts.
- `unsub` replies with `unsubscribed` immediately; any resulting `presence` leave is sent after the grace period (see below). Unsubscribing from a channel you are not subscribed to is a no-op apart from the ack.
- A published `msg` is delivered to every connection subscribed to the channel at broadcast time, **including the publisher** if it is subscribed. Publishing does not require subscribing.

---

## 5. Publishing

`pub` must contain a `message` field (any JSON value, including `null`); `meta` is optional and passed through verbatim. After validation:

1. The server allocates a timetoken and sends `puback { id, channel, timetoken }` to the publisher.
2. It broadcasts one `msg` to every current subscriber of the channel:

```json
{
  "t": "msg", "channel": "lobby",
  "message": { "kind": "move", "x": 3 },
  "meta": { "seq": 12 },
  "from": { "uuid": "alice", "name": "Alice", "device": "Phone", "app": "Doodle Duel" },
  "timetoken": "17977122837620005", "ts": 1797712283762
}
```

Publishing to a channel with no subscribers just gets a `puback` (the message is not stored). There is no history/replay in v1.

---

## 6. Presence

Presence answers "who is online in this channel". It is tracked **per distinct `uuid` per channel**, with connection reference counting.

State kept per channel:

- `subscribers`: `uuid → set of live connections` currently subscribed.
- `members`: ordered map `uuid → member { uuid, name?, device?, app?, state? }`. Members are the occupants; a member exists while the device has at least one subscribed connection **or** is inside its leave grace period.
- `pendingLeaves`: `uuid → timer`.

Events:

- **`join`** — when a connection subscribes to a channel and its `uuid` is not currently a member. The joiner's member info (from its `hello`) is stored and a `presence` frame with `action: "join"` is broadcast to **all subscribers of that channel, including the joiner itself**. `occupancy` is the number of distinct members after the join (grace-period members count). Existing joins are **not replayed** to later subscribers; use `herenow` for the current list.
- **`leave`** — when a device unsubscribes explicitly, or its connection closes cleanly with WebSocket close code `1000` or `1001`, and it was the device's **last** subscribed connection on that channel.
- **`timeout`** — the same, but the last connection dropped abruptly, closed with another code, or was dropped by the heartbeat because it stopped answering pings.

The last two events are **delayed by the grace period** (`presenceGraceMs`, default 5 000 ms, `0` = immediate):

- When the last connection for `uuid` goes away, the device is *not* removed immediately. A leave timer is started with the event kind (`leave` or `timeout`) as it was observed. During this window the device still counts as an occupant and still appears in `herenow`.
- If the same `uuid` subscribes again before the timer fires (typically an automatic reconnect), the timer is cancelled, the member record is refreshed from the new `hello`, and **no `leave` is broadcast and no new `join` is broadcast** — other players see a seamless presence. `occupancy` is unchanged.
- If the timer fires, the member is removed and one `presence` frame is broadcast to the channel's remaining subscribers with `occupancy` decremented and the originally observed action.
- A device with several connections in the same channel (e.g. two tabs with the same `uuid`) stays present until the last of them goes away; one closing does not schedule a leave.
- A device may be present in multiple channels independently. Different channels have independent timers and occupancy.
- While a device is still a member (including in the grace period) and another connection of that `uuid` subscribes, the member's stored info is updated from the newest `hello`.

`herenow` returns the current view at any time and does **not** require subscribing:

```json
{
  "t": "herenow", "id": "h1", "channel": "lobby",
  "occupancy": 2,
  "occupants": [
    { "uuid": "alice", "name": "Alice", "device": "Phone", "app": "Doodle Duel", "state": { "ready": true } },
    { "uuid": "bob", "name": "Bob" }
  ],
  "timetoken": "17977122837620009"
}
```

Occupants are listed in the order they first joined the channel (while still present). `state` appears only for members that supplied one.

Presence frame example:

```json
{ "t": "presence", "channel": "lobby", "action": "join", "uuid": "alice",
  "name": "Alice", "state": { "ready": true }, "occupancy": 1,
  "timetoken": "17977122837620004", "ts": 1797712283762 }
```

---

## 7. Timetokens

Timetokens are opaque, monotonically increasing **decimal strings**: `unixMilliseconds * 10000 + sequence`, where `sequence` cycles through `0..9999` and the value is bumped by 1 if necessary to stay strictly greater than the previous token (even if the wall clock steps backwards). One server-wide counter supplies timetokens for `welcome`, `subscribed` acks, `puback`/`msg`, `herenow`, and `presence`. A `msg` carries the same timetoken as its `puback`. Clients should compare them only as ordered opaque values and not parse them.

---

## 8. Heartbeat and dead connections

- The server sends a WebSocket **Ping** frame (opcode `0x9`) every `heartbeatIntervalMs` (default 10 000 ms) to every connection that has completed `hello`. WebSocket clients (browsers, the JS SDK, `ws`) answer with a **Pong** automatically.
- The server tracks liveness per interval: after sending a ping it expects a pong (or a fresh `hello`) before the next tick. If not, the socket is closed immediately and treated as a **timeout** departure (presence `timeout` after the grace period). Detection therefore takes between one and two heartbeat intervals after the peer goes silent.
- The server also answers client Ping control frames with Pong transparently (RFC 6455). Client Pong frames from the server's pings are never surfaced to the application.
- Application-level `{"t":"ping","id":"…"}` → `{"t":"pong","id":"…"}` is separate: it checks that the server's request loop is responsive and is what the SDK's `client.ping()` measures.
- The SDK additionally notices a silent connection (no frames, including control frames, for a multiple of the negotiated `heartbeatIntervalMs`) and forces a reconnect.

---

## 9. Errors, limits and validation

### Error codes

| Code | When | Connection afterwards |
| --- | --- | --- |
| `AUTH_FAILED` | `hello.secret` missing/wrong on a passcode-protected server. | Closed with `1008` (retrying with the same secret will fail again). |
| `BAD_FRAME` | Not valid JSON; missing/non-string `t`; missing required fields or bad ids; invalid `uuid` in `hello`; duplicate `hello`; binary WebSocket frame. | Open (request was ignored). |
| `NOT_HELLO` | Any frame before `hello`, or `hello` not received within `helloTimeoutMs`. | Closed with `1008`. |
| `UNKNOWN_TYPE` | String `t` that is not a client frame type. | Open. |
| `INVALID_CHANNEL` | A channel name fails the pattern in `sub`/`unsub`/`pub`/`herenow`. | Open; request rejected. |
| `TOO_MANY_CHANNELS` | More than 100 entries in `sub`/`unsub`. | Open; request rejected. |
| `PROTOCOL_MISMATCH` | `hello.protocol !== 1`. | Closed with `1002`. |
| `TOO_LARGE` | WebSocket message exceeds `maxPayloadBytes`. | Closed with `1009`. |
| `SERVER_ERROR` | Unexpected server-side failure while handling a frame. | Open. |
| `CONNECTION_CLOSED` | *Client-side only:* the socket dropped while a request was in flight. The SDK retries subscriptions itself after reconnecting; `publish`/`herenow` promises reject. | — |
| `NOT_CONNECTED` | *Client-side only:* request attempted while the socket is down. | — |
| `REQUEST_TIMEOUT` | *Client-side only:* no reply within `requestTimeoutMs` (default 10 000 ms). | — |

An `error` frame echoes `id` when it directly answers a request that carried one (`sub`, `unsub`, `pub`, `herenow`). Errors without a request context (bad JSON, bad `hello`, unknown type without `id`) have no `id`.

### WebSocket close codes used by the server

| Code | Meaning |
| --- | --- |
| `1000` / `1001` | Normal/going-away close; client-initiated clean closes count as a presence `leave`. |
| `1002` | Protocol error (bad framing) or `PROTOCOL_MISMATCH`. |
| `1008` | Policy violation: `AUTH_FAILED`, `NOT_HELLO`, or `hello` timeout. |
| `1009` | Message too big (`TOO_LARGE`). |

### Validation summary

| Item | Rule |
| --- | --- |
| Channel | `^[A-Za-z0-9._:~-]{1,128}$` |
| UUID | `^[A-Za-z0-9_.:@-]{1,64}$` |
| Request `id` | `^[A-Za-z0-9_.:-]{1,64}$` |
| Channels per `sub`/`unsub` | 1–100 (duplicates collapsed) |
| WebSocket message size | ≤ `maxPayloadBytes`, default 65 536 bytes |
| UDP discovery datagram | ≤ 1 024 bytes (larger are ignored silently) |
| `hello.name` / `device` / `app` | Trimmed; empty omitted; truncated to 64 / 32 / 48 characters |
| `helloTimeoutMs` | Default 5 000 ms |
| `presenceGraceMs` | Default 5 000 ms (Node CLI allows 0–600 000) |
| `heartbeatIntervalMs` | Default 10 000 ms (Node CLI allows 500–600 000) |

---

## 10. LAN discovery (UDP)

Servers with discovery enabled listen on **UDP port 41234** (configurable) on all interfaces, IPv4. Discovery is plain JSON datagrams, independent of the WebSocket.

**Probe** (client → server; broadcast or unicast):

```json
{"magic":"hearth/1","t":"discover"}
```

A server ignores every datagram that is not valid JSON, exceeds 1 024 bytes, has a different `magic`, or `t !== "discover"` (so it ignores other servers' announces and its own replies). For a valid probe it sends one **unicast announce** back to the packet's source address and port:

```json
{
  "magic": "hearth/1", "t": "announce",
  "id": "server-7f3c…", "name": "Living Room",
  "port": 8080, "path": "/ws", "protocol": 1,
  "version": "android-0.1.0", "auth": false
}
```

- `port`/`path` locate the WebSocket (and HTTP API); `version` is informational (`node-0.1.0` for the Node server, `android-<versionName>` for the app); `auth` is `true` when the server requires a passcode.
- The client MUST use the UDP **source address** of the reply as the server host (a server may have several interfaces). Ready-to-use URLs are `ws://<host>:<port><path>` and `http://<host>:<port>/`.
- Clients deduplicate replies by `id@port` (one server may answer a broadcast and a subnet-broadcast probe). The Node helper `discover()` sends to `255.255.255.255`, each interface's directed broadcast address, and optional explicit hosts, waits `timeoutMs` (default 1 500 ms), ignores datagrams larger than 1 024 bytes or malformed, and returns the list found.
- Browsers cannot send UDP, so browser games cannot discover servers. They connect to `location.hostname` (when served by the Node server, `Hearth.fromLocation()`), or to a host/port configured by the user.
- Discovery is unauthenticated by design and only advertises the fields above. Set a passcode if you care who connects; disable discovery (`--no-discovery` / app checkbox) if you do not need it.
- Multiple servers on the same machine cannot both bind the same UDP discovery port; give one a different `discoveryPort` or disable discovery for it.

---

## 11. HTTP endpoints

Served on the same TCP port as the WebSocket, IPv4/IPv6 per bind address. Only `GET`, `HEAD` and `OPTIONS` are handled; other methods get `404` JSON. All responses include `Connection: close`, `Cache-Control: no-store`, and `Access-Control-Allow-Origin: *` (CORS preflight `OPTIONS` → `204` with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`). `HEAD` returns the same headers and `Content-Length` as `GET` with no body. Query strings are ignored.

| Request | Response |
| --- | --- |
| `GET /health` | `200` JSON snapshot: identity, protocol, `startedAt`, `uptimeMs`, `connections` (live connections past hello), `discovery { enabled, port? }`, `channels[] { name, occupancy, subscribers }`, `devices[] { uuid, name?, device?, app?, channels[], connections }`. |
| `GET /info` | `200` JSON `{ ok: true, id, name, version, protocol, wsPath, authRequired }`. |
| `GET /` | `200` `text/html` self-contained status page (server name escaped for HTML; polls `/health`). |
| `GET /ws` without a WebSocket upgrade | `426` JSON `{ ok: false, error: "Upgrade Required: connect with a WebSocket client to /ws" }`. |
| `GET /sdk/hearth.js` | **Node only:** the browser SDK bundle (if built). |
| `GET /<other>` | `404` JSON `{ ok: false, error: "not found" }`, except static files when the Node server runs with `--static <dir>` (`/` then serves the directory's `index.html` if present; path traversal is rejected). |

`/health` counts connections that have completed `hello`; devices are grouped by `uuid` with the channels they are subscribed to on any of their connections. Channel `occupancy` includes grace-period members; `subscribers` counts live subscribed connections. Example:

```json
{
  "ok": true, "id": "server-7f3c…", "name": "Living Room", "version": "node-0.1.0", "protocol": 1,
  "startedAt": 1797712200000, "uptimeMs": 83762,
  "wsPath": "/ws", "authRequired": false,
  "connections": 2,
  "discovery": { "enabled": true, "port": 41234 },
  "channels": [ { "name": "lobby", "occupancy": 2, "subscribers": 2 } ],
  "devices": [
    { "uuid": "alice", "name": "Alice", "device": "Phone", "app": "Doodle Duel", "channels": ["lobby"], "connections": 1 },
    { "uuid": "bob", "name": "Bob", "channels": ["lobby"], "connections": 1 }
  ]
}
```

---

## 12. Example session

```text
C→S  {"t":"hello","protocol":1,"uuid":"alice","name":"Alice","device":"Phone","app":"Doodle Duel","state":{"ready":true}}
S→C  {"t":"welcome","protocol":1,"uuid":"alice","server":{"id":"srv-1","name":"Living Room","version":"android-0.1.0"},"timetoken":"17977122837620000","ts":1797712283762,"heartbeatIntervalMs":10000,"presenceGraceMs":5000,"maxPayloadBytes":65536}

C→S  {"t":"sub","id":"s1","channels":["lobby"]}
S→C  {"t":"subscribed","id":"s1","channels":{"lobby":{"timetoken":"17977122837620001"}}}
S→C  {"t":"presence","channel":"lobby","action":"join","uuid":"alice","name":"Alice","state":{"ready":true},"occupancy":1,"timetoken":"17977122837620002","ts":1797712283763}

(second device "bob" connects and subscribes to "lobby")
S→C  {"t":"subscribed","id":"s1","channels":{"lobby":{"timetoken":"17977122837620003"}}}
S→C  {"t":"presence","channel":"lobby","action":"join","uuid":"bob","name":"Bob","occupancy":2,"timetoken":"17977122837620004","ts":1797712283768}
C→S  {"t":"pub","id":"p1","channel":"lobby","message":{"kind":"move","x":3},"meta":{"seq":1}}
S→C  {"t":"puback","id":"p1","channel":"lobby","timetoken":"17977122837620005"}
S→C  {"t":"msg","channel":"lobby","message":{"kind":"move","x":3},"meta":{"seq":1},"from":{"uuid":"alice","name":"Alice","device":"Phone","app":"Doodle Duel"},"timetoken":"17977122837620005","ts":1797712283769}

(bob's socket drops abruptly; the server holds his presence for the grace period)
(5000 ms later, bob did not return)
S→C  {"t":"presence","channel":"lobby","action":"timeout","uuid":"bob","name":"Bob","occupancy":1,"timetoken":"17977122837620006","ts":1797712293770}

C→S  {"t":"herenow","id":"h1","channel":"lobby"}
S→C  {"t":"herenow","id":"h1","channel":"lobby","occupancy":1,"occupants":[{"uuid":"alice","name":"Alice","device":"Phone","app":"Doodle Duel","state":{"ready":true}}],"timetoken":"17977122837620007"}
```

(A `puback` and its `msg` always carry the same timetoken; the other numbers are illustrative.)

---

## 13. Versioning and implementation notes

- `protocol` is `1`. Breaking changes to frames, semantics, or discovery bump it; additive optional fields do not. A client that receives `PROTOCOL_MISMATCH` or an unexpected `protocol` in `welcome` should tell the user to update.
- Implementation version strings (`welcome.server.version`, discovery `version`) are informational: `node-0.1.0` for the Node server, `android-<versionName>` for the Android app.
- The Kotlin core and the Node server intentionally share behaviour down to error codes, field names, the presence grace algorithm, and the HTTP JSON shapes. `android/app/src/test/java/.../HearthServerTest.kt` and `packages/*/test/*.test.ts` are the executable conformance suites; `scripts/android-cross-impl.mjs` verifies the JS SDK against the Kotlin server.
- JSON numbers: timestamps are Unix milliseconds (`ts`, `startedAt`); durations are milliseconds. Clients must not rely on field order in JSON objects.
- The Node server additionally exposes the JavaScript API (`createHearthServer(options)`, `server.address()`, `server.getDiscoveryPort()`, `server.stop()`) for embedding in tools and tests; the Android app exposes the same server through `ServerService`/`HearthServer` in Kotlin. These embedding APIs are not part of the wire protocol.
