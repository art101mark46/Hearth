# Hearth integration contract

**Status:** v1 integration guidance, based on the implementation on `main` at commit `3fc04fd91f71e74fa990ced99780b236b750e3e3`.

This document describes the current, implemented Hearth contract for game/application developers. It does not define game rules, authoritative game state, matchmaking, durable storage, or application-level player accounts.

For wire-level frame definitions and validation details, see [PROTOCOL.md](PROTOCOL.md). This document is the application-facing companion.

## 1. What Hearth provides

Hearth v1 provides:

- A WebSocket-based JSON pub/sub transport.
- Named channels and per-connection subscriptions.
- Per-device, per-channel presence.
- A current-presence query (`hereNow`).
- Heartbeat-based dead-connection detection.
- Client reconnection and automatic subscription restoration.
- Optional shared-passcode admission.
- A Node.js server and a native Android server implementing protocol v1.

Hearth is **not** a game server framework. It does not provide game rooms as managed objects, player accounts, roles, permissions, authoritative game state, message persistence, message replay, matchmaking, or exactly-once delivery. The application must implement those concerns.

## 2. Connection lifecycle

### Transport

- Connect using WebSocket (RFC 6455) to `/ws`; default TCP port is `8080`.
- Wire frames are UTF-8 JSON text objects with a string `t` discriminator.
- Protocol version is currently integer `1`.
- A client must send `hello` as its first application frame. The server responds with `welcome` or an `error`.
- A connection that does not send `hello` within the configured timeout (default 5 seconds) is rejected.
- The negotiated welcome frame includes server identity/version, protocol version, timetoken, heartbeat interval, presence grace period and maximum payload size.

Example SDK connection:

```ts
import { HearthClient } from '@hearth/client';

const client = new HearthClient({
  host: '192.168.1.20',
  port: 8080,
  uuid: stableDeviceId,
  name: 'Sam’s tablet',
  app: 'Example Game',
  secret: configuredPasscode, // only when the host requires one
});

client.addListener({
  status(event) {
    // connected | reconnected | reconnecting | disconnected | error
  },
  presence(event) {
    // join | leave | timeout
  },
  message(event) {
    // channel, message, meta, from, timetoken, ts
  },
});

await client.connect();
await client.subscribe('game.example-room');
```

Use a stable, application-generated device UUID across reconnects. The SDK can generate a UUID, but an application that needs identity continuity must persist and reuse it. The UUID is a client-supplied identifier, not a verified account identity.

### Disconnect and reconnect

- Calling SDK `disconnect()` intentionally leaves the client disconnected until `connect()` or `reconnect()` is called.
- With the default `reconnect: true`, unexpected socket loss triggers exponential-backoff reconnection (default first delay 250 ms, capped at 5 seconds).
- The SDK remembers subscriptions and restores them after a successful reconnect.
- The server retains a device's channel presence for the configured grace period (default 5 seconds) after its last connection disappears.
- If the same UUID resubscribes before that grace period expires, the pending departure is cancelled. Other occupants see neither a leave/timeout nor a second join.
- If the grace period expires first, the server emits the departure event and removes the member.
- The server heartbeat defaults to 10 seconds. Missed heartbeat responses cause the connection to be dropped; presence timeout follows after the grace period.
- Mobile/browser background suspension can interrupt connectivity. Applications should treat reconnecting/reconnected as normal lifecycle events and refresh their own application state when appropriate.

**Application responsibility:** on reconnect, request or receive a fresh authoritative game snapshot from the game host. Hearth does not retain or replay messages published while the client was away.

## 3. Channels and room conventions

Hearth has **channels**, not first-class game rooms. A channel is created implicitly when used and is removed when it has no subscribers, members in the grace period, or pending departures.

Channel names must match:

```regex
^[A-Za-z0-9._:~-]{1,128}$
```

A subscribe/unsubscribe request accepts 1–100 channel names. Duplicate names are collapsed; an invalid name rejects the whole request.

### Recommended application convention

Treat a game room as an application-level namespace, for example:

- `game.<game-id>.lobby`
- `game.<game-id>.events`
- `game.<game-id>.presence`

These are conventions, not reserved Hearth names. Use opaque, sufficiently random room identifiers rather than sequential or guessable codes as the actual channel namespace. A short human-friendly join code should be resolved by the game host to an opaque room identifier; do not treat possession of a channel name as authorization.

Keep channels scoped to the minimum audience that needs each message. Hearth does not enforce room membership or per-channel access control beyond the shared server passcode.

## 4. Message envelopes and protocol versions

### Hearth wire envelope

Client publish:

```ts
await client.publish({
  channel: 'game.<opaque-room-id>.events',
  message: {
    kind: 'game.event',
    version: 1,
    // application-defined fields
  },
  meta: {
    // optional application-defined JSON metadata
  },
});
```

The server delivers a message event containing:

- `channel`
- `message` (any JSON value)
- optional `meta` (passed through)
- `from` (`uuid`, optional `name`, `device`, `app`; no `state`)
- `timetoken` (opaque decimal string)
- `ts` (server timestamp in milliseconds)

Hearth does not impose a schema on application messages. It validates the Hearth frame and channel, but game/application payload validation belongs to the receiving application or authoritative game host.

### Recommended application envelope

For interoperable game messages, applications should define and validate their own envelope inside `message`, for example:

```ts
type GameEnvelope<T> = {
  kind: string;
  version: number;       // version of this application's message schema
  gameId: string;
  sessionId: string;
  eventId: string;       // application-generated unique event identifier
  payload: T;
};
```

This is a recommendation for application-level interoperability, **not** a built-in Hearth type. Reject unknown or unsupported application message versions safely.

### Protocol compatibility

- A client sends `protocol: 1` in `hello`.
- A server currently accepts protocol version 1 and rejects a different value with `PROTOCOL_MISMATCH`.
- The server's `welcome.protocol` confirms the negotiated protocol.
- The UDP discovery announce also advertises `protocol: 1`.
- The package versions currently shown in the repository are `0.1.0`; the wire protocol version and package version are distinct concepts.
- Do not infer wire compatibility solely from npm/package version. Check `welcome.protocol` and the compatibility notes for the release being used.

## 5. Player identity and permissions

Hearth identifies a device using the `uuid` supplied in `hello`. It also accepts optional display metadata:

- `name` (trimmed, up to 64 characters)
- `device` (up to 32 characters)
- `app` (up to 48 characters)
- `state` (any JSON value)

The UUID pattern is `^[A-Za-z0-9_.:@-]{1,64}$`. The UUID is not authenticated: a client can choose an identifier and metadata. Do not use `from.uuid` as proof of a person's identity, ownership, role, or authority.

When the server is configured with a shared passcode, clients must supply the matching `secret` in `hello`. This is a single shared admission secret for the server, not per-player authentication or authorization. Without a configured passcode, the server is open to clients that can reach the WebSocket endpoint.

**Game host responsibility:** authenticate players if required, map authenticated accounts to game participants, enforce room membership and roles, validate every state-changing command, and never trust a client-published claim that it is a host/admin action. A game should have one clearly designated authoritative state owner.

## 6. Presence and reconnect handling

Presence is tracked per distinct UUID per channel, not per WebSocket connection:

- Multiple connections using the same UUID count as one occupant.
- A new member produces a `join` event broadcast to current channel subscribers, including the joining client.
- Existing join events are not replayed to new subscribers. Call `hereNow(channel)` to obtain the current occupants.
- Explicit unsubscribe or clean close (WebSocket close 1000/1001) schedules `leave`.
- Abrupt loss, abnormal close, or missed heartbeat schedules `timeout`.
- Departures are delayed by `presenceGraceMs` (default 5 seconds); the member remains in occupancy and `hereNow` during this period.
- Resubscription by the same UUID during the grace period cancels the pending departure and does not emit a new join.
- Presence is independent per channel.

Presence is useful for online indicators and lobby display. It is not an authoritative player roster, an authentication mechanism, or proof that a game participant is still able to act. The application should reconcile presence with its own session state.

## 7. Ordering, acknowledgements and duplicate delivery

The current protocol provides these limited ordering properties:

- A server processes requests from a given connection in arrival order.
- Frames written to a given connection are sent in FIFO order.
- For a publish, the server sends `puback` to the publisher before broadcasting the corresponding `msg`.
- The publish acknowledgement and corresponding message carry the same timetoken.
- Timetokens are opaque, server-wide monotonically increasing decimal strings. Compare them as ordered values; do not parse them as numbers.

The following are **not** guaranteed:

- No durable queue, message history, replay, or offline delivery exists.
- No exactly-once or at-least-once delivery guarantee is provided.
- No cross-connection or cross-channel total ordering guarantee is defined.
- Hearth does not deduplicate application events or make publish retries idempotent.
- A publish attempted while disconnected is rejected by the SDK; it is not queued for later delivery.
- If a connection drops around a publish, the application may not know whether the server accepted it unless it received the acknowledgement. Retrying can create a second application message.

**Application recommendation:** include an application-generated `eventId` and, where useful, a per-session sequence number. The authoritative game host should validate, deduplicate and order state-changing events according to game rules. Do not use transport delivery order alone as the game's source of truth.

## 8. Errors and recovery

Server errors use an `error` frame with `code`, `message`, and optional request `id`. Important codes include:

| Code | Meaning / application response |
| --- | --- |
| `AUTH_FAILED` | Shared passcode missing or incorrect; show an admission error and do not retry unchanged credentials. |
| `PROTOCOL_MISMATCH` | Client/server wire protocol versions differ; require a compatible client/server pair. |
| `NOT_HELLO` | Client did not complete the hello handshake in time or sent another frame first. |
| `BAD_FRAME` / `UNKNOWN_TYPE` | Invalid or unsupported wire frame; fix the client implementation. |
| `INVALID_CHANNEL` / `TOO_MANY_CHANNELS` | Invalid channel name or too many channels in a request. |
| `TOO_LARGE` | Message exceeded the configured payload limit; reduce payload size. |
| `SERVER_ERROR` | Unexpected server-side processing error. |

SDK-side request failures include:

- `NOT_CONNECTED`: attempted a request while disconnected.
- `CONNECTION_CLOSED`: connection dropped while a request was in flight.
- `REQUEST_TIMEOUT`: no response before the configured request timeout (default 10 seconds).

Some server errors leave the connection open; others close it. Consult [PROTOCOL.md](PROTOCOL.md) for the exact close-code and recovery behaviour. Do not assume every `error` frame means the socket has closed.

For application recovery:
1. Listen to SDK status events and expose a reconnecting state in the UI.
2. Wait for the SDK to reconnect and restore subscriptions.
3. Revalidate the application session with the game host.
4. Fetch/apply an authoritative snapshot and reconcile any pending local actions.
5. Retry only operations designed to be safe to retry; use application event IDs and host-side deduplication for state-changing commands.

## 9. Security and network boundaries

Hearth v1 is designed for a trusted local network:

- WebSocket traffic is plain `ws://` JSON; TLS is not provided by the current server implementations.
- Optional shared-passcode checking occurs during the hello handshake. It is not per-player identity or fine-grained authorization.
- UDP discovery is unauthenticated and advertises server metadata.
- HTTP status endpoints are informational and are not an authenticated administration API.
- Browser clients cannot perform UDP discovery; they need a known host/IP or a page served from the Node server.
- Do not expose the current service directly to the public internet or assume a reverse proxy makes the protocol secure.

Use a trusted LAN/hotspot, keep the passcode private, and place any internet-facing access behind a separately designed secure gateway with appropriate TLS, authentication, authorization and rate limiting. Do not put secrets in channel names or published game messages.

## 10. Current implementation and compatibility notes

At the documented commit:

- Node.js server and native Android Kotlin server implement protocol v1.
- JavaScript/TypeScript client SDK supports browser and Node environments; Node also has UDP discovery support.
- The Android app hosts the Hearth service. The README documents that Android currently does not serve game static files or the browser SDK bundle.
- Browser clients cannot send UDP discovery and must be given a host/IP, or use `Hearth.fromLocation()` when the page is served by the Node server.
- The cross-implementation test exercises the JS SDK against the Kotlin server core on a desktop JVM, including reconnect/resubscribe behaviour.
- Physical Android phone behaviour, real Wi-Fi/hotspot conditions, iOS support and a native Swift SDK are not established by this contract.

### Compatibility policy for integrators

1. Pin a known Hearth package/repository revision in your application.
2. Upgrade deliberately; do not silently track a moving branch.
3. Check the release notes and protocol version before upgrading.
4. Run the consuming application's build, adapter tests and real-session tests against the candidate version.
5. Treat a change to the wire frame schema or protocol version as an explicit compatibility change.
6. Report incompatibilities with the Hearth revision, client/server platform, relevant API/frame, reproduction steps, expected behaviour and actual result.

This document records the current v1 behaviour; it is not a promise that every future release will remain wire-compatible. Any formal supported-version window or deprecation period must be announced with a release rather than assumed.

## 11. Related documentation

- [Wire protocol specification](PROTOCOL.md)
- [Project README and SDK usage](README.md)
- [Security policy](SECURITY.md)
