package dev.hearth.server.core

/** Hearth wire protocol v1 constants. Keep in sync with packages/protocol (TypeScript). */
object Protocol {
    const val VERSION = 1
    const val DEFAULT_HTTP_PORT = 8080
    const val DEFAULT_DISCOVERY_PORT = 41234
    const val WS_PATH = "/ws"
    const val DISCOVERY_MAGIC = "hearth/1"
    const val DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000L
    const val DEFAULT_PRESENCE_GRACE_MS = 5_000L
    const val DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024
    const val DEFAULT_HELLO_TIMEOUT_MS = 5_000L
    const val MAX_CHANNELS_PER_REQUEST = 100
    const val MAX_DISCOVERY_DATAGRAM_BYTES = 1024

    private val CHANNEL_PATTERN = Regex("^[A-Za-z0-9._:~-]{1,128}$")
    private val UUID_PATTERN = Regex("^[A-Za-z0-9_.:@-]{1,64}$")
    private val REQUEST_ID_PATTERN = Regex("^[A-Za-z0-9_.:-]{1,64}$")

    fun isValidChannel(value: String?): Boolean = value != null && CHANNEL_PATTERN.matches(value)

    fun isValidUuid(value: String?): Boolean = value != null && UUID_PATTERN.matches(value)

    fun isValidRequestId(value: String?): Boolean = value != null && REQUEST_ID_PATTERN.matches(value)
}

object ErrorCodes {
    const val AUTH_FAILED = "AUTH_FAILED"
    const val BAD_FRAME = "BAD_FRAME"
    const val NOT_HELLO = "NOT_HELLO"
    const val UNKNOWN_TYPE = "UNKNOWN_TYPE"
    const val INVALID_CHANNEL = "INVALID_CHANNEL"
    const val TOO_MANY_CHANNELS = "TOO_MANY_CHANNELS"
    const val PROTOCOL_MISMATCH = "PROTOCOL_MISMATCH"
    const val TOO_LARGE = "TOO_LARGE"
    const val SERVER_ERROR = "SERVER_ERROR"
}
