package dev.hearth.server.core

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

data class HearthServerConfig(
    val name: String = "Hearth",
    val id: String,
    val version: String = "android-0.1.0",
    val port: Int = Protocol.DEFAULT_HTTP_PORT,
    val bindHost: String = "0.0.0.0",
    /** Shared passcode clients must send in hello; null = open server. */
    val secret: String? = null,
    val heartbeatIntervalMs: Long = Protocol.DEFAULT_HEARTBEAT_INTERVAL_MS,
    val presenceGraceMs: Long = Protocol.DEFAULT_PRESENCE_GRACE_MS,
    val maxPayloadBytes: Int = Protocol.DEFAULT_MAX_PAYLOAD_BYTES,
    val helloTimeoutMs: Long = Protocol.DEFAULT_HELLO_TIMEOUT_MS,
    val discoveryEnabled: Boolean = true,
    val discoveryPort: Int = Protocol.DEFAULT_DISCOVERY_PORT,
)

private data class Device(
    val uuid: String,
    val name: String?,
    val device: String?,
    val app: String?,
    val state: Any?,
)

private data class Member(
    val uuid: String,
    val name: String?,
    val device: String?,
    val app: String?,
    val state: Any?,
)

private sealed class ChannelParse {
    class Ok(val channels: List<String>) : ChannelParse()
    class Error(val code: String, val message: String) : ChannelParse()
}

/**
 * The Hearth server core: WebSocket pub/sub + presence, a tiny HTTP status API,
 * and UDP LAN discovery. Pure JVM (no Android APIs) so it can be unit-tested.
 */
class HearthServer(
    private val config: HearthServerConfig,
    private val log: (String) -> Unit = {},
) {
    private inner class Connection(
        val id: Long,
        val socket: Socket,
        val io: WebSocketIo,
    ) {
        @Volatile
        var device: Device? = null
        val channels = HashSet<String>() // guarded by lock

        @Volatile
        var alive = true

        @Volatile
        var closed = false

        /** Set when we initiated the close (error/close frame); read loop should exit. */
        @Volatile
        var closing = false

        /** "leave" or "timeout" to force, otherwise derived from how the socket ended. */
        @Volatile
        var closeAction: String? = null

        var helloTimer: ScheduledFuture<*>? = null // guarded by lock
    }

    private inner class ChannelState {
        /** uuid -> live connections subscribed to this channel. Guarded by the server lock. */
        val subscribers = HashMap<String, HashSet<Connection>>()

        /** Devices currently present (includes ones inside their leave grace period). */
        val members = LinkedHashMap<String, Member>()

        /** uuid -> scheduled leave. */
        val pendingLeaves = HashMap<String, ScheduledFuture<*>>()
    }

    private val lock = Any()
    private val connections = LinkedHashSet<Connection>()
    private val channels = HashMap<String, ChannelState>()
    private var nextConnectionId = 1L

    private var serverSocket: ServerSocket? = null
    private var discovery: DiscoveryResponder? = null
    private var acceptor: Thread? = null
    private var scheduler: ScheduledExecutorService? = null
    private var workers: ExecutorService? = null
    private val allSockets: MutableSet<Socket> = ConcurrentHashMap.newKeySet()

    private val timetokenLast = AtomicLong(0)
    private val timetokenSeq = AtomicLong(0)
    private var startedAt = 0L

    @Volatile
    private var running = false

    @Volatile
    private var stopping = false

    /** Actual TCP port the server is listening on (differs from config.port when 0 was requested). */
    @Volatile
    var boundPort: Int = 0
        private set

    /** Actual UDP discovery port, or null when discovery is off/unavailable. */
    @Volatile
    var boundDiscoveryPort: Int? = null
        private set

    val isRunning: Boolean get() = running

    /**
     * Binds the TCP server (and UDP discovery responder) and starts serving.
     * Throws IOException (e.g. port in use) without leaving anything running.
     */
    @Synchronized
    @Throws(IOException::class)
    fun start() {
        if (running) return
        stopping = false
        timetokenLast.set(0)
        timetokenSeq.set(0)

        val ss = ServerSocket()
        try {
            ss.reuseAddress = true
            ss.bind(InetSocketAddress(config.bindHost, config.port), 64)
        } catch (e: IOException) {
            closeQuietly(ss)
            throw e
        }
        serverSocket = ss
        boundPort = ss.localPort
        startedAt = System.currentTimeMillis()
        scheduler = Executors.newScheduledThreadPool(1) { r -> Thread(r, "hearth-timer").apply { isDaemon = true } }
        workers = Executors.newCachedThreadPool { r -> Thread(r, "hearth-conn").apply { isDaemon = true } }
        running = true

        if (config.discoveryEnabled) {
            val responder = DiscoveryResponder(config.discoveryPort, ::announceJson, log)
            try {
                responder.start()
                discovery = responder
                boundDiscoveryPort = responder.boundPort
            } catch (e: Exception) {
                log("LAN discovery disabled: could not bind UDP port ${config.discoveryPort} (${e.message})")
            }
        }

        scheduler?.scheduleAtFixedRate({ heartbeat() }, config.heartbeatIntervalMs, config.heartbeatIntervalMs, TimeUnit.MILLISECONDS)
        acceptor = Thread({ acceptLoop(ss) }, "hearth-accept").apply {
            isDaemon = true
            start()
        }
        log(
            "\"${config.name}\" listening on ${config.bindHost}:$boundPort${Protocol.WS_PATH}" +
                (boundDiscoveryPort?.let { ", discovery UDP $it" } ?: ", discovery off"),
        )
    }

    /** Stops accepting, closes every connection, and releases the ports. Never throws. */
    @Synchronized
    fun stop() {
        stopping = true
        running = false

        closeQuietly(serverSocket)
        serverSocket = null
        discovery?.stop()
        discovery = null
        boundDiscoveryPort = null

        scheduler?.shutdownNow()
        scheduler = null
        workers?.shutdownNow()
        workers = null

        for (s in allSockets) closeQuietly(s)
        allSockets.clear()

        synchronized(lock) {
            for (state in channels.values) for (f in state.pendingLeaves.values) f.cancel(false)
            for (c in connections) {
                c.helloTimer?.cancel(false)
                c.helloTimer = null
                c.closed = true
                c.channels.clear()
            }
            connections.clear()
            channels.clear()
        }
        acceptor = null
        boundPort = 0
        log("server stopped")
    }

    // -------------------------------------------------------------------------
    // Accept loop + per-socket handling
    // -------------------------------------------------------------------------

    private fun acceptLoop(ss: ServerSocket) {
        while (running) {
            val socket = try {
                ss.accept()
            } catch (e: IOException) {
                if (running) log("accept failed: ${e.message}")
                break
            }
            try {
                socket.tcpNoDelay = true
            } catch (_: Exception) {
            }
            allSockets.add(socket)
            val pool = workers
            if (pool == null || !running) {
                allSockets.remove(socket)
                closeQuietly(socket)
                continue
            }
            try {
                pool.execute { handleSocket(socket) }
            } catch (_: RejectedExecutionException) {
                allSockets.remove(socket)
                closeQuietly(socket)
            }
        }
    }

    private fun handleSocket(socket: Socket) {
        var conn: Connection? = null
        try {
            socket.soTimeout = 10_000
            val input = BufferedInputStream(socket.getInputStream(), 8192)
            val output = BufferedOutputStream(socket.getOutputStream(), 8192)
            val request = HttpRequest.read(input) ?: return

            if (request.method == "OPTIONS") {
                writeHttp(output, 204, "No Content", null, ByteArray(0), cors = true)
                return
            }

            if (!request.isWebSocketUpgrade || request.path != Protocol.WS_PATH) {
                if (request.method == "GET" || request.method == "HEAD") {
                    val headOnly = request.method == "HEAD"
                    when (request.path) {
                        "/health" -> writeJson(output, 200, healthJson(), headOnly)
                        "/info" -> writeJson(output, 200, infoJson(), headOnly)
                        "/" -> writeHttp(output, 200, "OK", "text/html; charset=utf-8", renderStatusPage(config.name).toByteArray(Charsets.UTF_8), headOnly = headOnly)
                        Protocol.WS_PATH -> writeJson(output, 426, JSONObject().put("ok", false).put("error", "Upgrade Required: connect with a WebSocket client to /ws"))
                        else -> writeJson(output, 404, JSONObject().put("ok", false).put("error", "not found"))
                    }
                } else {
                    writeJson(output, 404, JSONObject().put("ok", false).put("error", "not found"))
                }
                return
            }

            // --- WebSocket upgrade ---
            val key = request.headers["sec-websocket-key"] ?: return
            val accept = HttpRequest.websocketAccept(key)
            output.write(
                ("HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.ISO_8859_1),
            )
            output.flush()
            socket.soTimeout = 0

            val io = WebSocketIo(socket, input, output, config.maxPayloadBytes)
            val connection = Connection(nextConnectionId++, socket, io)
            conn = connection

            val sched = scheduler
            synchronized(lock) {
                if (!running) return
                connections.add(connection)
                connection.helloTimer = sched?.schedule({ onHelloTimeout(connection) }, config.helloTimeoutMs, TimeUnit.MILLISECONDS)
            }

            try {
                readLoop(connection)
            } catch (_: FrameTooLargeException) {
                sendError(connection, ErrorCodes.TOO_LARGE, "frame exceeds ${config.maxPayloadBytes} bytes")
                connection.io.sendClose(1009, "message too big")
            } catch (_: WebSocketProtocolException) {
                connection.io.sendClose(1002, "protocol error")
            }
        } catch (_: IOException) {
            // includes abrupt disconnects and handshake timeouts
        } catch (e: Exception) {
            log("connection error: ${e.message}")
        } finally {
            conn?.let { cleanupConnection(it) }
            closeQuietly(socket)
            allSockets.remove(socket)
        }
    }

    private fun readLoop(conn: Connection) {
        val io = conn.io
        while (!conn.closed && !conn.closing) {
            val frame = io.readFrame() ?: break
            when (frame) {
                is WsFrame.Text -> dispatch(conn, frame.text)
                is WsFrame.Binary -> sendError(conn, ErrorCodes.BAD_FRAME, "binary frames are not supported; send JSON text")
                is WsFrame.Pong -> conn.alive = true
                is WsFrame.Close -> {
                    conn.closeAction = if (frame.code == 1000 || frame.code == 1001) "leave" else "timeout"
                    io.sendClose(if (frame.code == 1005) 1000 else frame.code, "")
                    conn.closing = true
                }
            }
        }
    }

    private fun cleanupConnection(conn: Connection) {
        synchronized(lock) {
            if (conn.closed) return
            conn.closed = true
            conn.helloTimer?.cancel(false)
            conn.helloTimer = null
            connections.remove(conn)
            val device = conn.device
            val action = conn.closeAction ?: "timeout"
            for (channel in conn.channels.toList()) {
                val state = channels[channel] ?: continue
                removeConnectionFromChannelLocked(conn, state, channel, action, shuttingDown = stopping)
            }
            conn.channels.clear()
            if (device != null) log("connection ${conn.id} (${device.uuid}) closed: $action")
        }
    }

    private fun onHelloTimeout(conn: Connection) {
        synchronized(lock) {
            if (conn.device != null || conn.closed || conn.closing) return
            sendError(conn, ErrorCodes.NOT_HELLO, "hello frame not received in time")
            conn.io.sendClose(1008, "hello timeout")
            conn.closing = true
        }
        closeQuietly(conn.socket)
    }

    // -------------------------------------------------------------------------
    // Frame dispatch
    // -------------------------------------------------------------------------

    private fun dispatch(conn: Connection, text: String) {
        val f = try {
            JSONObject(text)
        } catch (_: Exception) {
            sendError(conn, ErrorCodes.BAD_FRAME, "frame is not valid JSON")
            return
        }
        val t = f.opt("t") as? String
        if (t == null) {
            sendError(conn, ErrorCodes.BAD_FRAME, "frame is missing a string \"t\" field")
            return
        }
        if (t == "hello") {
            handleHello(conn, f)
            return
        }
        if (conn.device == null) {
            sendError(conn, ErrorCodes.NOT_HELLO, "send a hello frame before anything else")
            conn.io.sendClose(1008, "hello required")
            conn.closing = true
            return
        }
        when (t) {
            "sub" -> handleSub(conn, f)
            "unsub" -> handleUnsub(conn, f)
            "pub" -> handlePub(conn, f)
            "herenow" -> handleHereNow(conn, f)
            "ping" -> {
                val pong = JSONObject().put("t", "pong")
                (f.opt("id") as? String)?.let { pong.put("id", it) }
                sendFrame(conn, pong)
            }
            else -> {
                val shown = JSONArray().put(t).toString().take(40)
                sendError(conn, ErrorCodes.UNKNOWN_TYPE, "unknown frame type $shown", requestId(f))
            }
        }
    }

    private fun handleHello(conn: Connection, f: JSONObject) {
        synchronized(lock) {
            if (conn.device != null) {
                sendError(conn, ErrorCodes.BAD_FRAME, "hello was already received on this connection")
                return
            }
            val protocol = f.optInt("protocol", -1)
            if (protocol != Protocol.VERSION) {
                sendError(conn, ErrorCodes.PROTOCOL_MISMATCH, "server speaks protocol ${Protocol.VERSION}")
                conn.io.sendClose(1002, "protocol mismatch")
                conn.closing = true
                return
            }
            val expected = config.secret
            if (expected != null) {
                val provided = f.opt("secret") as? String ?: ""
                if (!constantTimeEquals(provided, expected)) {
                    sendError(conn, ErrorCodes.AUTH_FAILED, "missing or incorrect secret")
                    conn.io.sendClose(1008, ErrorCodes.AUTH_FAILED)
                    conn.closing = true
                    return
                }
            }
            val uuid = f.opt("uuid") as? String
            if (!Protocol.isValidUuid(uuid)) {
                sendError(conn, ErrorCodes.BAD_FRAME, "uuid must be 1-64 chars of A-Z a-z 0-9 . _ : @ -")
                return
            }
            val device = Device(
                uuid = uuid!!,
                name = cleanString(f.opt("name"), 64),
                device = cleanString(f.opt("device"), 32),
                app = cleanString(f.opt("app"), 48),
                state = if (f.has("state")) f.opt("state") else null,
            )
            conn.device = device
            conn.helloTimer?.cancel(false)
            conn.helloTimer = null
            conn.alive = true

            sendFrame(
                conn,
                JSONObject()
                    .put("t", "welcome")
                    .put("protocol", Protocol.VERSION)
                    .put("uuid", device.uuid)
                    .put("server", JSONObject().put("id", config.id).put("name", config.name).put("version", config.version))
                    .put("timetoken", nextTimetoken())
                    .put("ts", System.currentTimeMillis())
                    .put("heartbeatIntervalMs", config.heartbeatIntervalMs)
                    .put("presenceGraceMs", config.presenceGraceMs)
                    .put("maxPayloadBytes", config.maxPayloadBytes),
            )
        }
    }

    private fun handleSub(conn: Connection, f: JSONObject) = synchronized(lock) {
        val id = requestId(f)
        if (id == null) {
            sendError(conn, ErrorCodes.BAD_FRAME, "sub requires a string id (1-64 chars of A-Z a-z 0-9 . _ : -)")
            return
        }
        val parsed = parseChannels(f.opt("channels"))
        if (parsed is ChannelParse.Error) {
            sendError(conn, parsed.code, parsed.message, id)
            return
        }
        val channelNames = (parsed as ChannelParse.Ok).channels
        val joins = ArrayList<JSONObject>()
        val ackChannels = JSONObject()
        for (channel in channelNames) {
            addSubscriptionLocked(conn, channel)?.let { joins.add(it) }
            ackChannels.put(channel, JSONObject().put("timetoken", nextTimetoken()))
        }
        sendFrame(conn, JSONObject().put("t", "subscribed").put("id", id).put("channels", ackChannels))
        for (join in joins) {
            broadcastToChannelLocked((join.opt("channel") as String), join)
        }
    }

    private fun handleUnsub(conn: Connection, f: JSONObject) = synchronized(lock) {
        val id = requestId(f)
        if (id == null) {
            sendError(conn, ErrorCodes.BAD_FRAME, "unsub requires a string id")
            return
        }
        val parsed = parseChannels(f.opt("channels"))
        if (parsed is ChannelParse.Error) {
            sendError(conn, parsed.code, parsed.message, id)
            return
        }
        val channelNames = (parsed as ChannelParse.Ok).channels
        for (channel in channelNames) {
            if (conn.channels.contains(channel)) removeSubscriptionLocked(conn, channel, "leave")
        }
        sendFrame(conn, JSONObject().put("t", "unsubscribed").put("id", id).put("channels", JSONArray(channelNames)))
    }

    private fun handlePub(conn: Connection, f: JSONObject) = synchronized(lock) {
        val id = requestId(f)
        if (id == null) {
            sendError(conn, ErrorCodes.BAD_FRAME, "pub requires a string id")
            return
        }
        val channel = f.opt("channel") as? String
        if (!Protocol.isValidChannel(channel)) {
            sendError(conn, ErrorCodes.INVALID_CHANNEL, "invalid channel name", id)
            return
        }
        if (!f.has("message")) {
            sendError(conn, ErrorCodes.BAD_FRAME, "pub requires a \"message\" field", id)
            return
        }
        val timetoken = nextTimetoken()
        sendFrame(conn, JSONObject().put("t", "puback").put("id", id).put("channel", channel).put("timetoken", timetoken))

        val state = channels[channel] ?: return
        if (state.subscribers.isEmpty()) return
        val device = conn.device ?: return
        val frame = JSONObject()
            .put("t", "msg")
            .put("channel", channel)
            .put("message", f.opt("message"))
            .put("from", publicDeviceJson(memberFromDevice(device)))
            .put("timetoken", timetoken)
            .put("ts", System.currentTimeMillis())
        if (f.has("meta")) frame.put("meta", f.opt("meta"))
        broadcastToChannelLocked(channel!!, frame)
    }

    private fun handleHereNow(conn: Connection, f: JSONObject) = synchronized(lock) {
        val id = requestId(f)
        if (id == null) {
            sendError(conn, ErrorCodes.BAD_FRAME, "herenow requires a string id")
            return
        }
        val channel = f.opt("channel") as? String
        if (!Protocol.isValidChannel(channel)) {
            sendError(conn, ErrorCodes.INVALID_CHANNEL, "invalid channel name", id)
            return
        }
        val occupants = JSONArray()
        channels[channel]?.members?.values?.forEach { member ->
            val o = publicDeviceJson(member)
            if (member.state != null) o.put("state", member.state)
            occupants.put(o)
        }
        sendFrame(
            conn,
            JSONObject()
                .put("t", "herenow")
                .put("id", id)
                .put("channel", channel)
                .put("occupancy", occupants.length())
                .put("occupants", occupants)
                .put("timetoken", nextTimetoken()),
        )
    }

    // -------------------------------------------------------------------------
    // Presence + channels (all *Locked functions require holding [lock])
    // -------------------------------------------------------------------------

    private fun broadcastToChannelLocked(channel: String, frame: JSONObject) {
        val state = channels[channel] ?: return
        val text = frame.toString()
        for (set in state.subscribers.values) {
            for (conn in set) {
                if (!conn.closed) sendText(conn, text)
            }
        }
    }

    private fun presenceFrameLocked(channel: String, action: String, member: Member, occupancy: Int): JSONObject {
        val frame = JSONObject()
            .put("t", "presence")
            .put("channel", channel)
            .put("action", action)
            .put("uuid", member.uuid)
            .put("occupancy", occupancy)
            .put("timetoken", nextTimetoken())
            .put("ts", System.currentTimeMillis())
        if (member.name != null) frame.put("name", member.name)
        if (member.state != null) frame.put("state", member.state)
        return frame
    }

    /** Adds conn to the channel. Returns a join presence frame when this is a new device. */
    private fun addSubscriptionLocked(conn: Connection, channel: String): JSONObject? {
        val device = conn.device ?: return null
        val state = channels.getOrPut(channel) { ChannelState() }
        state.subscribers.getOrPut(device.uuid) { HashSet() }.add(conn)
        conn.channels.add(channel)

        val member = memberFromDevice(device)
        val existing = state.members.containsKey(device.uuid)
        if (existing) {
            // Same device reconnecting/resubscribing: keep presence stable, refresh details,
            // and cancel any leave that was waiting out the grace period.
            state.members[device.uuid] = member
            state.pendingLeaves.remove(device.uuid)?.cancel(false)
            return null
        }
        state.members[device.uuid] = member
        return presenceFrameLocked(channel, "join", member, state.members.size)
    }

    /** Removes conn from the channel; schedules a grace-delayed leave if it was the last connection. */
    private fun removeSubscriptionLocked(conn: Connection, channel: String, action: String) {
        conn.channels.remove(channel)
        val state = channels[channel] ?: return
        removeConnectionFromChannelLocked(conn, state, channel, action, shuttingDown = false)
    }

    private fun removeConnectionFromChannelLocked(
        conn: Connection,
        state: ChannelState,
        channel: String,
        action: String,
        shuttingDown: Boolean,
    ) {
        val uuid = conn.device?.uuid ?: return
        val set = state.subscribers[uuid]
        if (set != null) {
            set.remove(conn)
            if (set.isEmpty()) state.subscribers.remove(uuid)
        }
        if (shuttingDown) return
        if (!state.subscribers.containsKey(uuid)) scheduleLeaveLocked(state, channel, uuid, action)
    }

    private fun scheduleLeaveLocked(state: ChannelState, channel: String, uuid: String, action: String) {
        if (state.pendingLeaves.containsKey(uuid) || state.subscribers.containsKey(uuid) || !state.members.containsKey(uuid)) return
        val grace = config.presenceGraceMs
        if (grace <= 0) {
            fireLeaveLocked(state, channel, uuid, action)
            return
        }
        val sched = scheduler ?: return
        try {
            state.pendingLeaves[uuid] = sched.schedule(
                { synchronized(lock) { fireLeaveLocked(state, channel, uuid, action) } },
                grace,
                TimeUnit.MILLISECONDS,
            )
        } catch (_: RejectedExecutionException) {
            // server is stopping
        }
    }

    private fun fireLeaveLocked(state: ChannelState, channel: String, uuid: String, action: String) {
        // A stop()/start() may have replaced the channel while this timer was queued.
        if (channels[channel] !== state) return
        state.pendingLeaves.remove(uuid)
        // Reconnected and resubscribed in time? Then there is nothing to announce.
        if (state.subscribers.containsKey(uuid)) return
        val member = state.members.remove(uuid) ?: return
        broadcastToChannelLocked(channel, presenceFrameLocked(channel, action, member, state.members.size))
        cleanupChannelLocked(channel, state)
    }

    private fun cleanupChannelLocked(channel: String, state: ChannelState) {
        if (state.members.isEmpty() && state.subscribers.isEmpty() && state.pendingLeaves.isEmpty() && channels[channel] === state) {
            channels.remove(channel)
        }
    }

    // -------------------------------------------------------------------------
    // Heartbeat
    // -------------------------------------------------------------------------

    private fun heartbeat() {
        synchronized(lock) {
            if (!running) return
            for (conn in connections) {
                if (conn.closed || conn.device == null) continue
                if (!conn.alive) {
                    conn.closeAction = "timeout"
                    log("connection ${conn.id} (${conn.device?.uuid}) missed heartbeat; dropping")
                    closeQuietly(conn.socket)
                    continue
                }
                conn.alive = false
                try {
                    conn.io.sendPing()
                } catch (_: Exception) {
                    closeQuietly(conn.socket)
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // JSON snapshots (HTTP API, health, discovery)
    // -------------------------------------------------------------------------

    private fun discoveryJson(): JSONObject {
        val port = boundDiscoveryPort
        return if (port != null) JSONObject().put("enabled", true).put("port", port) else JSONObject().put("enabled", false)
    }

    fun announceJson(): JSONObject = JSONObject()
        .put("magic", Protocol.DISCOVERY_MAGIC)
        .put("t", "announce")
        .put("id", config.id)
        .put("name", config.name)
        .put("port", boundPort)
        .put("path", Protocol.WS_PATH)
        .put("protocol", Protocol.VERSION)
        .put("version", config.version)
        .put("auth", config.secret != null)

    fun infoJson(): JSONObject = JSONObject()
        .put("ok", true)
        .put("id", config.id)
        .put("name", config.name)
        .put("version", config.version)
        .put("protocol", Protocol.VERSION)
        .put("wsPath", Protocol.WS_PATH)
        .put("authRequired", config.secret != null)

    fun healthJson(): JSONObject = synchronized(lock) {
        val channelArr = JSONArray()
        channels.entries
            .filter { it.value.members.isNotEmpty() || it.value.subscribers.isNotEmpty() }
            .sortedBy { it.key }
            .forEach { (name, state) ->
                channelArr.put(
                    JSONObject()
                        .put("name", name)
                        .put("occupancy", state.members.size)
                        .put("subscribers", state.subscribers.values.sumOf { it.size }),
                )
            }

        val deviceNames = LinkedHashMap<String, Device>()
        val deviceChannels = HashMap<String, HashSet<String>>()
        val deviceConnections = HashMap<String, Int>()
        var liveConnections = 0
        for (conn in connections) {
            val device = conn.device ?: continue
            if (conn.closed) continue
            liveConnections++
            deviceNames[device.uuid] = device
            deviceChannels.getOrPut(device.uuid) { HashSet() }.addAll(conn.channels)
            deviceConnections[device.uuid] = (deviceConnections[device.uuid] ?: 0) + 1
        }
        val devices = JSONArray()
        for ((uuid, device) in deviceNames) {
            val d = JSONObject().put("uuid", uuid)
            if (device.name != null) d.put("name", device.name)
            if (device.device != null) d.put("device", device.device)
            if (device.app != null) d.put("app", device.app)
            d.put("channels", JSONArray((deviceChannels[uuid] ?: emptySet()).sorted()))
            d.put("connections", deviceConnections[uuid] ?: 0)
            devices.put(d)
        }

        JSONObject()
            .put("ok", true)
            .put("id", config.id)
            .put("name", config.name)
            .put("version", config.version)
            .put("protocol", Protocol.VERSION)
            .put("startedAt", startedAt)
            .put("uptimeMs", if (startedAt > 0) System.currentTimeMillis() - startedAt else 0)
            .put("wsPath", Protocol.WS_PATH)
            .put("authRequired", config.secret != null)
            .put("connections", liveConnections)
            .put("discovery", discoveryJson())
            .put("channels", channelArr)
            .put("devices", devices)
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private fun nextTimetoken(): String = synchronized(lock) {
        var tt = System.currentTimeMillis() * 10000L + timetokenSeq.get()
        timetokenSeq.set((timetokenSeq.get() + 1) % 10000)
        if (tt <= timetokenLast.get()) tt = timetokenLast.get() + 1
        timetokenLast.set(tt)
        tt.toString()
    }

    private fun requestId(f: JSONObject): String? {
        val id = f.opt("id") as? String
        return if (Protocol.isValidRequestId(id)) id else null
    }

    private fun parseChannels(value: Any?): ChannelParse {
        val arr = value as? JSONArray ?: return ChannelParse.Error(ErrorCodes.BAD_FRAME, "channels must be an array of channel names")
        if (arr.length() > Protocol.MAX_CHANNELS_PER_REQUEST) {
            return ChannelParse.Error(ErrorCodes.TOO_MANY_CHANNELS, "at most ${Protocol.MAX_CHANNELS_PER_REQUEST} channels per request")
        }
        val seen = LinkedHashSet<String>()
        for (i in 0 until arr.length()) {
            val raw = arr.opt(i)
            val channel = raw as? String
            if (!Protocol.isValidChannel(channel)) {
                val shown = JSONArray().put(if (raw == null) JSONObject.NULL else raw).toString().take(80)
                return ChannelParse.Error(
                    ErrorCodes.INVALID_CHANNEL,
                    "invalid channel name $shown (allowed: A-Z a-z 0-9 . _ : ~ - ; 1-128 chars)",
                )
            }
            seen.add(channel!!)
        }
        return ChannelParse.Ok(seen.toList())
    }

    private fun cleanString(value: Any?, max: Int): String? {
        val s = (value as? String)?.trim() ?: return null
        if (s.isEmpty()) return null
        return if (s.length > max) s.substring(0, max) else s
    }

    private fun memberFromDevice(device: Device) = Member(device.uuid, device.name, device.device, device.app, device.state)

    private fun publicDeviceJson(member: Member): JSONObject = JSONObject()
        .put("uuid", member.uuid)
        .putOpt("name", member.name)
        .putOpt("device", member.device)
        .putOpt("app", member.app)

    private fun constantTimeEquals(a: String, b: String): Boolean {
        val md = MessageDigest.getInstance("SHA-256")
        return MessageDigest.isEqual(md.digest(a.toByteArray(Charsets.UTF_8)), md.digest(b.toByteArray(Charsets.UTF_8)))
    }

    private fun sendFrame(conn: Connection, frame: JSONObject) = sendText(conn, frame.toString())

    private fun sendText(conn: Connection, text: String) {
        try {
            conn.io.sendText(text)
        } catch (_: Exception) {
            closeQuietly(conn.socket)
        }
    }

    private fun sendError(conn: Connection, code: String, message: String, id: String? = null) {
        val frame = JSONObject().put("t", "error").put("code", code).put("message", message)
        if (id != null) frame.put("id", id)
        sendFrame(conn, frame)
    }

    private fun writeJson(output: OutputStream, status: Int, body: JSONObject, headOnly: Boolean = false) {
        writeHttp(output, status, statusReason(status), "application/json; charset=utf-8", body.toString().toByteArray(Charsets.UTF_8), cors = true, headOnly = headOnly)
    }

    private fun statusReason(status: Int): String = when (status) {
        200 -> "OK"
        204 -> "No Content"
        404 -> "Not Found"
        426 -> "Upgrade Required"
        else -> "OK"
    }

    private fun writeHttp(
        output: OutputStream,
        status: Int,
        reason: String,
        contentType: String?,
        body: ByteArray,
        cors: Boolean = false,
        headOnly: Boolean = false,
    ) {
        val sb = StringBuilder("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        if (contentType != null) sb.append("Content-Type: ").append(contentType).append("\r\n")
        sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("Connection: close\r\n")
        sb.append("Cache-Control: no-store\r\n")
        if (cors) {
            sb.append("Access-Control-Allow-Origin: *\r\n")
            sb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n")
            sb.append("Access-Control-Allow-Headers: Content-Type\r\n")
        }
        sb.append("\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (!headOnly && body.isNotEmpty()) output.write(body)
        output.flush()
    }

    private fun closeQuietly(c: java.io.Closeable?) {
        try {
            c?.close()
        } catch (_: IOException) {
        }
    }
}
