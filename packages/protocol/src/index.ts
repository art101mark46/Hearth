/**
 * Hearth wire protocol, version 1.
 *
 * Everything the server and clients say to each other is defined here. The
 * Android server (Kotlin) implements the same protocol independently — see
 * PROTOCOL.md at the repository root for the prose specification.
 */

/** Bumped only for breaking changes. */
export const PROTOCOL_VERSION = 1;

/** Default TCP port for the HTTP + WebSocket server. */
export const DEFAULT_HTTP_PORT = 8080;

/** Default UDP port used for LAN discovery probes/announces. */
export const DEFAULT_DISCOVERY_PORT = 41234;

/** WebSocket endpoint path. */
export const WS_PATH = '/ws';

/** Magic value at the front of every UDP discovery datagram. */
export const DISCOVERY_MAGIC = 'hearth/1';

/** How often the server sends WebSocket Ping frames. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * How long presence for a device is held after its last connection goes away.
 * If the device reconnects and resubscribes within this window, the other
 * players never see a leave/join flap.
 */
export const DEFAULT_PRESENCE_GRACE_MS = 5_000;

/** Largest accepted WebSocket message, in bytes. */
export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Largest accepted UDP discovery datagram. */
export const MAX_DISCOVERY_DATAGRAM_BYTES = 1024;

/** Channel names: 1–128 chars from a conservative, URL/JSON-safe set. */
export const CHANNEL_PATTERN = /^[A-Za-z0-9._:~-]{1,128}$/;

export function isValidChannel(channel: unknown): channel is string {
  return typeof channel === 'string' && CHANNEL_PATTERN.test(channel);
}

/** Maximum number of channels in a single sub/unsub request. */
export const MAX_CHANNELS_PER_REQUEST = 100;

export const ErrorCodes = {
  /** hello carried the wrong shared secret (or none when one is required). */
  AUTH_FAILED: 'AUTH_FAILED',
  /** Frame was not valid JSON or did not match the frame schema. */
  BAD_FRAME: 'BAD_FRAME',
  /** A frame other than hello arrived before hello. */
  NOT_HELLO: 'NOT_HELLO',
  /** Well-formed frame with an unknown `t` value. */
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  /** Channel name failed validation. */
  INVALID_CHANNEL: 'INVALID_CHANNEL',
  /** A request carried too many channels. */
  TOO_MANY_CHANNELS: 'TOO_MANY_CHANNELS',
  /** Client speaks a protocol version the server does not. */
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  /** Frame exceeded the size limit (server closes the socket after this). */
  TOO_LARGE: 'TOO_LARGE',
  /** Client-side only: the connection dropped while the request was in flight. */
  CONNECTION_CLOSED: 'CONNECTION_CLOSED',
  /** Client-side only: request could not be sent because the socket is down. */
  NOT_CONNECTED: 'NOT_CONNECTED',
  /** Client-side only: no reply arrived within the request timeout. */
  REQUEST_TIMEOUT: 'REQUEST_TIMEOUT',
  /** Unexpected server-side failure while handling a request. */
  SERVER_ERROR: 'SERVER_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

export interface DeviceInfo {
  uuid: string;
  name?: string;
  device?: string;
  app?: string;
  state?: unknown;
}

export interface ServerIdentity {
  id: string;
  name: string;
  version: string;
}

// ---------------------------------------------------------------------------
// Client -> Server frames
// ---------------------------------------------------------------------------

export interface HelloFrame {
  t: 'hello';
  protocol: number;
  uuid: string;
  name?: string;
  device?: string;
  app?: string;
  secret?: string;
  state?: unknown;
}

export interface SubFrame {
  t: 'sub';
  id: string;
  channels: string[];
}

export interface UnsubFrame {
  t: 'unsub';
  id: string;
  channels: string[];
}

export interface PubFrame {
  t: 'pub';
  id: string;
  channel: string;
  message: unknown;
  meta?: unknown;
}

export interface HereNowFrame {
  t: 'herenow';
  id: string;
  channel: string;
}

export interface PingFrame {
  t: 'ping';
  id?: string;
}

export type ClientFrame = HelloFrame | SubFrame | UnsubFrame | PubFrame | HereNowFrame | PingFrame;

// ---------------------------------------------------------------------------
// Server -> Client frames
// ---------------------------------------------------------------------------

export interface WelcomeFrame {
  t: 'welcome';
  protocol: number;
  uuid: string;
  server: ServerIdentity;
  timetoken: string;
  /** Absolute server time (Unix ms) when this welcome was sent. */
  ts: number;
  heartbeatIntervalMs: number;
  presenceGraceMs: number;
  maxPayloadBytes: number;
}

export interface SubscribedFrame {
  t: 'subscribed';
  id: string;
  channels: Record<string, { timetoken: string }>;
}

export interface UnsubscribedFrame {
  t: 'unsubscribed';
  id: string;
  channels: string[];
}

export interface PubAckFrame {
  t: 'puback';
  id: string;
  channel: string;
  timetoken: string;
}

export interface Occupant extends DeviceInfo {}

export interface HereNowResultFrame {
  t: 'herenow';
  id: string;
  channel: string;
  occupancy: number;
  occupants: Occupant[];
  timetoken: string;
}

export interface MessageFrame {
  t: 'msg';
  channel: string;
  message: unknown;
  meta?: unknown;
  from: DeviceInfo;
  timetoken: string;
  ts: number;
}

export type PresenceAction = 'join' | 'leave' | 'timeout';

export interface PresenceFrame {
  t: 'presence';
  channel: string;
  action: PresenceAction;
  uuid: string;
  name?: string;
  state?: unknown;
  /** Number of distinct devices in the channel after this event. */
  occupancy: number;
  timetoken: string;
  ts: number;
}

export interface PongFrame {
  t: 'pong';
  id?: string;
}

export interface ErrorFrame {
  t: 'error';
  /** Present when the error is a direct reply to a request. */
  id?: string;
  code: ErrorCode | string;
  message: string;
}

export type ServerFrame =
  | WelcomeFrame
  | SubscribedFrame
  | UnsubscribedFrame
  | PubAckFrame
  | HereNowResultFrame
  | MessageFrame
  | PresenceFrame
  | PongFrame
  | ErrorFrame;

/** Frames that carry an `id` and are therefore direct replies to a request. */
export type ReplyFrame = SubscribedFrame | UnsubscribedFrame | PubAckFrame | HereNowResultFrame | PongFrame | ErrorFrame;

// ---------------------------------------------------------------------------
// UDP discovery (plain JSON datagrams, not WebSocket)
// ---------------------------------------------------------------------------

export interface DiscoverProbe {
  magic: typeof DISCOVERY_MAGIC;
  t: 'discover';
}

export interface DiscoverAnnounce {
  magic: typeof DISCOVERY_MAGIC;
  t: 'announce';
  id: string;
  name: string;
  /** TCP port of the HTTP + WebSocket server. */
  port: number;
  /** WebSocket path, normally `/ws`. */
  path: string;
  protocol: number;
  version: string;
  /** True when the server requires a shared secret in `hello`. */
  auth: boolean;
}

export function isDiscoverProbe(value: unknown): value is DiscoverProbe {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.magic === DISCOVERY_MAGIC && v.t === 'discover';
}

export function isDiscoverAnnounce(value: unknown): value is DiscoverAnnounce {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.magic === DISCOVERY_MAGIC &&
    v.t === 'announce' &&
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    typeof v.port === 'number' &&
    typeof v.path === 'string' &&
    typeof v.protocol === 'number'
  );
}

export const VERSION = '0.1.0';
