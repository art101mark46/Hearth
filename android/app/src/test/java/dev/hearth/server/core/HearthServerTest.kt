package dev.hearth.server.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.security.MessageDigest
import java.util.Base64
import java.util.Random
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * JVM tests for the pure-Kotlin server core (the same classes the Android app
 * embeds). Peers are real WebSocket/HTTP/UDP clients, so these exercise the
 * wire format, RFC 6455 framing, presence timing and discovery end to end.
 */
class HearthServerTest {
    private val servers = ArrayList<HearthServer>()
    private val clients = ArrayList<WsClient>()

    @After
    fun tearDown() {
        for (c in clients) c.close()
        clients.clear()
        for (s in servers) {
            try {
                s.stop()
            } catch (_: Exception) {
            }
        }
        servers.clear()
    }

    private fun config(
        port: Int = 0,
        discoveryPort: Int = 0,
        name: String = "Test Hearth",
        id: String = "test-server",
        secret: String? = null,
        presenceGraceMs: Long = 300,
        heartbeatIntervalMs: Long = 10_000,
        helloTimeoutMs: Long = 2_000,
        maxPayloadBytes: Int = Protocol.DEFAULT_MAX_PAYLOAD_BYTES,
        discoveryEnabled: Boolean = true,
    ) = HearthServerConfig(
        name = name,
        id = id,
        port = port,
        discoveryPort = discoveryPort,
        secret = secret,
        presenceGraceMs = presenceGraceMs,
        heartbeatIntervalMs = heartbeatIntervalMs,
        helloTimeoutMs = helloTimeoutMs,
        maxPayloadBytes = maxPayloadBytes,
        discoveryEnabled = discoveryEnabled,
    )

    private fun startServer(cfg: HearthServerConfig = config()): HearthServer {
        val server = HearthServer(cfg)
        server.start()
        servers.add(server)
        return server
    }

    private fun wsUrl(server: HearthServer) = "ws://127.0.0.1:${server.boundPort}/ws"

    private fun connect(server: HearthServer): WsClient = WsClient(wsUrl(server)).connect().also { clients.add(it) }

    // ------------------------------------------------------------------ pub/sub + presence

    @Test
    fun `hello subscribe presence pubsub and herenow`() {
        val server = startServer()
        val a = connect(server)
        val welcome = a.hello("alice") {
            put("name", "Alice")
            put("device", "Phone")
            put("app", "TestGame")
            put("state", JSONObject().put("ready", true))
        }
        assertEquals("welcome", welcome.getString("t"))
        assertEquals(1, welcome.getInt("protocol"))
        assertEquals("alice", welcome.getString("uuid"))
        assertEquals("test-server", welcome.getJSONObject("server").getString("id"))
        assertEquals("Test Hearth", welcome.getJSONObject("server").getString("name"))
        assertEquals("android-0.1.0", welcome.getJSONObject("server").getString("version"))
        assertEquals(10_000, welcome.getInt("heartbeatIntervalMs"))
        assertEquals(300, welcome.getInt("presenceGraceMs"))
        assertEquals(Protocol.DEFAULT_MAX_PAYLOAD_BYTES, welcome.getInt("maxPayloadBytes"))
        assertTrue(welcome.has("ts"))
        val welcomeToken = welcome.getString("timetoken")
        assertTrue(welcomeToken.isNotEmpty() && welcomeToken.all { it.isDigit() })

        // Subscribe: ack first, then the join presence broadcast (including to self).
        a.sub("s1", "lobby")
        val ack = a.nextOfType("subscribed")
        assertEquals("s1", ack.getString("id"))
        val ackToken = ack.getJSONObject("channels").getJSONObject("lobby").getString("timetoken")
        assertTrue(ackToken.toLong() > welcomeToken.toLong())
        val joinA = a.nextOfType("presence")
        assertEquals("presence", joinA.getString("t"))
        assertEquals("lobby", joinA.getString("channel"))
        assertEquals("join", joinA.getString("action"))
        assertEquals("alice", joinA.getString("uuid"))
        assertEquals("Alice", joinA.getString("name"))
        assertEquals(1, joinA.getInt("occupancy"))
        assertTrue(joinA.getJSONObject("state").getBoolean("ready"))
        assertTrue(joinA.has("timetoken") && joinA.has("ts"))

        // Second device joins the same channel.
        val b = connect(server)
        b.hello("bob")
        b.sub("s2", "lobby")
        assertEquals("s2", b.nextOfType("subscribed").getString("id"))
        val joinBOnB = b.nextOfType("presence")
        assertEquals("bob", joinBOnB.getString("uuid"))
        assertEquals("join", joinBOnB.getString("action"))
        assertEquals(2, joinBOnB.getInt("occupancy"))
        val joinBOnA = a.nextOfType("presence")
        assertEquals("bob", joinBOnA.getString("uuid"))
        assertEquals(2, joinBOnA.getInt("occupancy"))

        // Publish from A reaches both subscribers with sender info and meta.
        a.pub("p1", "lobby", JSONObject().put("kind", "move").put("x", 3), meta = JSONObject().put("seq", 1))
        val puback = a.nextOfType("puback")
        assertEquals("p1", puback.getString("id"))
        assertEquals("lobby", puback.getString("channel"))
        val pubToken = puback.getString("timetoken")
        for (m in listOf(a.nextOfType("msg"), b.nextOfType("msg"))) {
            assertEquals("lobby", m.getString("channel"))
            assertEquals("move", m.getJSONObject("message").getString("kind"))
            assertEquals(3, m.getJSONObject("message").getInt("x"))
            val from = m.getJSONObject("from")
            assertEquals("alice", from.getString("uuid"))
            assertEquals("Alice", from.getString("name"))
            assertEquals("Phone", from.getString("device"))
            assertEquals("TestGame", from.getString("app"))
            assertFalse("state must not leak through msg.from", from.has("state"))
            assertEquals(1, m.getJSONObject("meta").getInt("seq"))
            assertEquals(pubToken, m.getString("timetoken"))
            assertTrue(m.has("ts"))
        }

        // Any JSON value is allowed as a message (arrays, strings, numbers, null...).
        b.pub("p2", "lobby", JSONArray().put(1).put("two").put(JSONObject.NULL))
        assertEquals("p2", b.nextOfType("puback").getString("id"))
        for (m in listOf(a.nextOfType("msg"), b.nextOfType("msg"))) {
            val arr = m.getJSONArray("message")
            assertEquals(3, arr.length())
            assertEquals(1, arr.getInt(0))
            assertEquals("two", arr.getString(1))
            assertTrue(arr.isNull(2))
            assertFalse("msg without meta must not invent one", m.has("meta"))
            assertEquals("bob", m.getJSONObject("from").getString("uuid"))
            assertEquals("Bob", m.getJSONObject("from").getString("name"))
        }

        // herenow lists every present member with state, without needing a subscription.
        b.send(JSONObject().put("t", "herenow").put("id", "h1").put("channel", "lobby"))
        val here = b.nextOfType("herenow")
        assertEquals("h1", here.getString("id"))
        assertEquals("lobby", here.getString("channel"))
        assertEquals(2, here.getInt("occupancy"))
        val occupants = here.getJSONArray("occupants")
        assertEquals(2, occupants.length())
        val alice = (0 until occupants.length()).map { occupants.getJSONObject(it) }.first { it.getString("uuid") == "alice" }
        assertEquals("Alice", alice.getString("name"))
        assertEquals("Phone", alice.getString("device"))
        assertEquals("TestGame", alice.getString("app"))
        assertTrue(alice.getJSONObject("state").getBoolean("ready"))
        val bob = (0 until occupants.length()).map { occupants.getJSONObject(it) }.first { it.getString("uuid") == "bob" }
        assertFalse(bob.has("state"))

        // A device that never subscribed can still ask who is here.
        val c = connect(server)
        assertEquals("carol", c.hello("carol").getString("uuid"))
        c.send(JSONObject().put("t", "herenow").put("id", "h2").put("channel", "lobby"))
        val hereC = c.nextOfType("herenow")
        assertEquals(2, hereC.getInt("occupancy"))
    }

    @Test
    fun `unsubscribe disconnect grace period and reconnect suppression`() {
        val server = startServer(config(presenceGraceMs = 600))
        val a = connect(server)
        val b = connect(server)

        a.hello("alice")
        a.sub("s1", "lobby")
        a.nextOfType("subscribed")
        assertEquals("alice", a.nextOfType("presence").getString("uuid"))

        b.hello("bob")
        b.sub("s1", "lobby")
        b.nextOfType("subscribed")
        assertEquals("bob", b.nextOfType("presence").getString("uuid"))
        assertEquals("bob", a.nextOfType("presence").getString("uuid"))

        // Explicit unsubscribe: ack is immediate, leave arrives only after the grace period.
        a.unsub("u1", "lobby")
        assertEquals("u1", a.nextOfType("unsubscribed").getString("id"))
        val leave = b.nextOfType("presence", 3000)
        assertEquals("leave", leave.getString("action"))
        assertEquals("alice", leave.getString("uuid"))
        assertEquals(1, leave.getInt("occupancy"))
        a.expectNoFrame(150)

        // Resubscribe -> a fresh join broadcast to everyone.
        a.sub("s2", "lobby")
        assertEquals("s2", a.nextOfType("subscribed").getString("id"))
        val rejoinB = b.nextOfType("presence")
        assertEquals("join", rejoinB.getString("action"))
        assertEquals("alice", rejoinB.getString("uuid"))
        assertEquals(2, rejoinB.getInt("occupancy"))
        assertEquals("alice", a.nextOfType("presence").getString("uuid"))

        // Abrupt socket loss: nothing inside the grace period, then a "timeout" leave.
        a.abort()
        b.expectNoFrame(150)
        val timeout = b.nextOfType("presence", 3000)
        assertEquals("timeout", timeout.getString("action"))
        assertEquals("alice", timeout.getString("uuid"))
        assertEquals(1, timeout.getInt("occupancy"))

        // Abrupt loss followed by a quick reconnect: the pending leave is suppressed,
        // no join is re-announced, and the other device sees no blip at all.
        val a2 = connect(server)
        a2.hello("alice")
        a2.sub("s1", "lobby")
        a2.nextOfType("subscribed")
        assertEquals("alice", a2.nextOfType("presence").getString("uuid"))
        assertEquals("alice", b.nextOfType("presence").getString("uuid"))

        a2.abort()
        b.expectNoFrame(120)
        val a3 = connect(server)
        a3.hello("alice")
        a3.sub("s1", "lobby")
        assertEquals("s1", a3.nextOfType("subscribed").getString("id"))
        a3.expectNoFrame(250) // no join for a device that is already present
        b.expectNoFrame(800) // ...and no leave when the old grace timer fires
        a3.send(JSONObject().put("t", "herenow").put("id", "h").put("channel", "lobby"))
        assertEquals(2, a3.nextOfType("herenow").getInt("occupancy"))

        // Clean close (code 1000) is announced as a "leave" after the grace period.
        b.closeNormally()
        val cleanLeave = a3.nextOfType("presence", 3000)
        assertEquals("leave", cleanLeave.getString("action"))
        assertEquals("bob", cleanLeave.getString("uuid"))
        assertEquals(1, cleanLeave.getInt("occupancy"))
        // a3 itself is now alone and nobody is left to notice its cleanup.
    }

    // ------------------------------------------------------------------ heartbeat

    @Test
    fun `silent client is dropped after missed heartbeats and announced as timeout`() {
        val server = startServer(config(presenceGraceMs = 100, heartbeatIntervalMs = 150))
        val b = connect(server)
        b.hello("bob")
        b.sub("s", "lobby")
        b.nextOfType("subscribed")
        assertEquals("bob", b.nextOfType("presence").getString("uuid"))

        // A real WebSocket client that completes hello/sub and then never reads or pongs.
        val silent = SilentWs("127.0.0.1", server.boundPort)
        try {
            silent.sendText(JSONObject().put("t", "hello").put("protocol", 1).put("uuid", "alice").toString())
            silent.sendText(
                JSONObject().put("t", "sub").put("id", "s1").put("channels", JSONArray().put("lobby")).toString(),
            )
            val join = b.nextOfType("presence", 3000)
            assertEquals("join", join.getString("action"))
            assertEquals("alice", join.getString("uuid"))
            assertEquals(2, join.getInt("occupancy"))

            // 150ms: ping sent. 300ms: missed -> dropped. +100ms grace: timeout leave.
            val leave = b.nextOfType("presence", 5000)
            assertEquals("timeout", leave.getString("action"))
            assertEquals("alice", leave.getString("uuid"))
            assertEquals(1, leave.getInt("occupancy"))
        } finally {
            silent.close()
        }
    }

    // ------------------------------------------------------------------ errors, auth, limits

    @Test
    fun `auth failures protocol mismatch and missing hello are rejected`() {
        val secured = startServer(config(secret = "open-sesame"))
        val wrong = connect(secured)
        wrong.helloNoWait("alice")
        val err1 = wrong.nextOfType("error")
        assertEquals(ErrorCodes.AUTH_FAILED, err1.getString("code"))
        assertEquals(1008, wrong.awaitClose())

        val wrong2 = connect(secured)
        wrong2.helloNoWait("alice") { put("secret", "nope") }
        assertEquals(ErrorCodes.AUTH_FAILED, wrong2.nextOfType("error").getString("code"))
        assertEquals(1008, wrong2.awaitClose())

        val right = connect(secured)
        val w = right.hello("alice") { put("secret", "open-sesame") }
        assertEquals("alice", w.getString("uuid"))

        // Protocol version mismatch: error + close 1002.
        val otherVersion = connect(secured)
        otherVersion.send(
            JSONObject().put("t", "hello").put("protocol", 2).put("uuid", "bob").put("secret", "open-sesame"),
        )
        assertEquals(ErrorCodes.PROTOCOL_MISMATCH, otherVersion.nextOfType("error").getString("code"))
        assertEquals(1002, otherVersion.awaitClose())

        // A request before hello: error + close 1008.
        val eager = connect(secured)
        eager.sub("s1", "lobby")
        assertEquals(ErrorCodes.NOT_HELLO, eager.nextOfType("error").getString("code"))
        assertEquals(1008, eager.awaitClose())

        // Silent connections are closed when hello does not arrive in time.
        val slowServer = startServer(config(helloTimeoutMs = 250))
        val slow = connect(slowServer)
        val err = slow.nextOfType("error", 3000)
        assertEquals(ErrorCodes.NOT_HELLO, err.getString("code"))
        assertTrue(err.getString("message").contains("hello"))
        assertEquals(1008, slow.awaitClose())
    }

    @Test
    fun `malformed frames and bad requests return structured errors`() {
        val server = startServer()
        val c = connect(server)

        // Not JSON.
        c.sendRaw("this is not json")
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))

        // Non-string t.
        c.send(JSONObject().put("t", 5))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))

        // Binary frames are rejected but do not kill the connection.
        c.sendBinary(byteArrayOf(1, 2, 3))
        val binaryErr = c.nextOfType("error")
        assertEquals(ErrorCodes.BAD_FRAME, binaryErr.getString("code"))
        assertTrue(binaryErr.getString("message").contains("binary"))

        // Invalid uuid: error, connection stays open, a valid hello still works.
        c.helloNoWait("bad uuid!")
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))
        val welcome = c.hello("alice")
        assertEquals("alice", welcome.getString("uuid"))

        // Second hello on the same connection.
        c.helloNoWait("bob")
        val again = c.nextOfType("error")
        assertEquals(ErrorCodes.BAD_FRAME, again.getString("code"))
        assertTrue(again.getString("message").contains("already"))

        // sub validation.
        c.send(JSONObject().put("t", "sub").put("channels", JSONArray().put("lobby")))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))
        c.send(JSONObject().put("t", "sub").put("id", "bad id!").put("channels", JSONArray().put("lobby")))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))
        c.sub("s1", "ok", "bad channel!")
        val badChannel = c.nextOfType("error")
        assertEquals(ErrorCodes.INVALID_CHANNEL, badChannel.getString("code"))
        assertEquals("s1", badChannel.getString("id"))
        c.send(JSONObject().put("t", "sub").put("id", "s2").put("channels", "lobby"))
        val notArray = c.nextOfType("error")
        assertEquals(ErrorCodes.BAD_FRAME, notArray.getString("code"))
        assertEquals("s2", notArray.getString("id"))
        val many = JSONArray()
        for (i in 0 until Protocol.MAX_CHANNELS_PER_REQUEST + 1) many.put("chan$i")
        c.send(JSONObject().put("t", "sub").put("id", "s3").put("channels", many))
        val tooMany = c.nextOfType("error")
        assertEquals(ErrorCodes.TOO_MANY_CHANNELS, tooMany.getString("code"))
        assertEquals("s3", tooMany.getString("id"))

        // Nothing from the invalid sub above should have subscribed us.
        c.send(JSONObject().put("t", "herenow").put("id", "h0").put("channel", "ok"))
        assertEquals(0, c.nextOfType("herenow").getInt("occupancy"))

        // unsub validation.
        c.send(JSONObject().put("t", "unsub").put("channels", JSONArray().put("lobby")))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))
        c.send(JSONObject().put("t", "unsub").put("id", "u1").put("channels", JSONArray().put("bad channel!")))
        val badUnsub = c.nextOfType("error")
        assertEquals(ErrorCodes.INVALID_CHANNEL, badUnsub.getString("code"))
        assertEquals("u1", badUnsub.getString("id"))
        // The ack echoes the requested channels even when we were not subscribed to them.
        c.unsub("u2", "never-joined")
        val unsubAck = c.nextOfType("unsubscribed")
        assertEquals("u2", unsubAck.getString("id"))
        assertEquals(1, unsubAck.getJSONArray("channels").length())
        assertEquals("never-joined", unsubAck.getJSONArray("channels").getString(0))

        // pub validation.
        c.send(JSONObject().put("t", "pub").put("channel", "lobby").put("message", "x"))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))
        c.send(JSONObject().put("t", "pub").put("id", "p1").put("channel", "bad channel!").put("message", "x"))
        val invalidPub = c.nextOfType("error")
        assertEquals(ErrorCodes.INVALID_CHANNEL, invalidPub.getString("code"))
        assertEquals("p1", invalidPub.getString("id"))
        c.send(JSONObject().put("t", "pub").put("id", "p2").put("channel", "lobby"))
        val noMessage = c.nextOfType("error")
        assertEquals(ErrorCodes.BAD_FRAME, noMessage.getString("code"))
        assertEquals("p2", noMessage.getString("id"))

        // herenow validation.
        c.send(JSONObject().put("t", "herenow").put("id", "h1").put("channel", "bad channel!"))
        val badHere = c.nextOfType("error")
        assertEquals(ErrorCodes.INVALID_CHANNEL, badHere.getString("code"))
        assertEquals("h1", badHere.getString("id"))
        c.send(JSONObject().put("t", "herenow").put("channel", "lobby"))
        assertEquals(ErrorCodes.BAD_FRAME, c.nextOfType("error").getString("code"))

        // Unknown frame type, with request id echoed.
        c.send(JSONObject().put("t", "nope").put("id", "x1"))
        val unknown = c.nextOfType("error")
        assertEquals(ErrorCodes.UNKNOWN_TYPE, unknown.getString("code"))
        assertEquals("x1", unknown.getString("id"))

        // ping -> pong, with and without id.
        c.send(JSONObject().put("t", "ping").put("id", "ping-1"))
        assertEquals("ping-1", c.nextOfType("pong").getString("id"))
        c.send(JSONObject().put("t", "ping"))
        assertFalse(c.nextOfType("pong").has("id"))

        // The connection is still healthy: a real subscription works after all those errors.
        c.sub("s4", "lobby", "lobby")
        val ack = c.nextOfType("subscribed")
        assertEquals("s4", ack.getString("id"))
        assertEquals(1, ack.getJSONObject("channels").length())
        assertEquals("alice", c.nextOfType("presence").getString("uuid"))
    }

    @Test
    fun `oversized frames are rejected with TOO_LARGE and close 1009`() {
        val server = startServer(config(maxPayloadBytes = 512))
        val c = connect(server)
        c.hello("alice")
        c.pub("p1", "lobby", "x".repeat(600))
        val err = c.nextOfType("error")
        assertEquals(ErrorCodes.TOO_LARGE, err.getString("code"))
        assertEquals(1009, c.awaitClose())
    }

    // ------------------------------------------------------------------ HTTP + status page

    @Test
    fun `http status api serves health info status page and handles errors`() {
        val server = startServer(config(name = "<Hearth & Co>", id = "http-test", presenceGraceMs = 100))
        val base = "http://127.0.0.1:${server.boundPort}"

        fun get(path: String): HttpResult = httpRequest(base + path)

        val health = get("/health")
        assertEquals(200, health.status)
        assertTrue(health.contentType.orEmpty().startsWith("application/json"))
        assertEquals("*", health.allowOrigin)
        val hj = JSONObject(health.body)
        assertTrue(hj.getBoolean("ok"))
        assertEquals("http-test", hj.getString("id"))
        assertEquals("<Hearth & Co>", hj.getString("name"))
        assertEquals(1, hj.getInt("protocol"))
        assertEquals("/ws", hj.getString("wsPath"))
        assertFalse(hj.getBoolean("authRequired"))
        assertEquals(0, hj.getInt("connections"))
        assertEquals(0, hj.getJSONArray("devices").length())
        assertEquals(0, hj.getJSONArray("channels").length())
        assertTrue(hj.getLong("startedAt") > 0)
        assertTrue(hj.getJSONObject("discovery").getBoolean("enabled"))
        assertEquals(server.boundDiscoveryPort, hj.getJSONObject("discovery").getInt("port"))

        // Query strings are ignored and HEAD returns headers only.
        assertEquals(200, get("/health?cache=bust").status)
        val head = httpRequest("$base/health", "HEAD")
        assertEquals(200, head.status)
        assertEquals("", head.body)

        // One live device on one channel.
        val c = connect(server)
        c.hello("carol") {
            put("name", "Carol")
            put("app", "Game")
        }
        c.sub("s", "lobby", "table-2")
        c.nextOfType("subscribed")
        c.nextOfType("presence")

        val hj2 = JSONObject(get("/health").body)
        assertEquals(1, hj2.getInt("connections"))
        val dev = hj2.getJSONArray("devices").getJSONObject(0)
        assertEquals("carol", dev.getString("uuid"))
        assertEquals("Carol", dev.getString("name"))
        assertEquals("Game", dev.getString("app"))
        assertFalse(dev.has("device"))
        assertEquals(1, dev.getInt("connections"))
        assertEquals("lobby", dev.getJSONArray("channels").getString(0))
        assertEquals("table-2", dev.getJSONArray("channels").getString(1))
        val channels = hj2.getJSONArray("channels")
        assertEquals(2, channels.length())
        val lobby = (0 until channels.length()).map { channels.getJSONObject(it) }.first { it.getString("name") == "lobby" }
        assertEquals(1, lobby.getInt("occupancy"))
        assertEquals(1, lobby.getInt("subscribers"))
        assertTrue(hj2.getLong("uptimeMs") >= 0)

        val info = JSONObject(get("/info").body)
        assertTrue(info.getBoolean("ok"))
        assertEquals("http-test", info.getString("id"))
        assertEquals("<Hearth & Co>", info.getString("name"))
        assertEquals(1, info.getInt("protocol"))
        assertEquals("/ws", info.getString("wsPath"))
        assertFalse(info.getBoolean("authRequired"))
        assertEquals("android-0.1.0", info.getString("version"))

        // Status page is HTML and escapes the configured name.
        val page = get("/")
        assertEquals(200, page.status)
        assertTrue(page.contentType.orEmpty().contains("text/html"))
        assertTrue(page.body.contains("&lt;Hearth &amp; Co&gt;"))
        assertFalse(page.body.contains("<Hearth & Co>"))
        assertTrue(page.body.contains("/health"))

        // Unknown paths, plain GET on /ws and non-GET/HEAD/OPTIONS methods.
        val missing = get("/nope")
        assertEquals(404, missing.status)
        assertFalse(JSONObject(missing.body).getBoolean("ok"))
        val plainWs = get("/ws")
        assertEquals(426, plainWs.status)
        assertTrue(JSONObject(plainWs.body).getString("error").contains("Upgrade"))
        assertEquals(404, httpRequest("$base/health", "POST").status)

        val options = httpRequest("$base/anything", "OPTIONS")
        assertEquals(204, options.status)
        assertEquals("*", options.allowOrigin)
    }

    // ------------------------------------------------------------------ UDP discovery

    @Test
    fun `udp discovery answers probes with an announce and ignores everything else`() {
        val server = startServer(config(id = "disc-test", name = "Discovery Den"))
        val port = server.boundDiscoveryPort
        assertNotNull("discovery socket should be bound", port)

        DatagramSocket().use { sock ->
            sock.soTimeout = 1500
            val address = InetAddress.getByName("127.0.0.1")
            fun send(text: String) {
                val data = text.toByteArray(Charsets.UTF_8)
                sock.send(DatagramPacket(data, data.size, address, port!!))
            }
            fun receive(): JSONObject {
                val buf = ByteArray(2048)
                val packet = DatagramPacket(buf, buf.size)
                sock.receive(packet)
                return JSONObject(String(packet.data, packet.offset, packet.length, Charsets.UTF_8))
            }

            send("not json at all")
            send("""{"magic":"other/1","t":"discover"}""")
            send("""{"magic":"hearth/1","t":"announce"}""")
            sock.soTimeout = 300
            try {
                receive()
                fail("server should ignore datagrams that are not discovery probes")
            } catch (_: SocketTimeoutException) {
                // expected
            }

            sock.soTimeout = 1500
            send("""{"magic":"hearth/1","t":"discover"}""")
            val announce = receive()
            assertEquals("hearth/1", announce.getString("magic"))
            assertEquals("announce", announce.getString("t"))
            assertEquals("disc-test", announce.getString("id"))
            assertEquals("Discovery Den", announce.getString("name"))
            assertEquals(server.boundPort, announce.getInt("port"))
            assertEquals("/ws", announce.getString("path"))
            assertEquals(1, announce.getInt("protocol"))
            assertEquals("android-0.1.0", announce.getString("version"))
            assertFalse(announce.getBoolean("auth"))
        }

        // A passcode-protected server advertises auth=true in announce, /info and /health.
        val secured = startServer(config(id = "disc-auth", name = "Locked", secret = "sesame"))
        DatagramSocket().use { sock ->
            sock.soTimeout = 1500
            val data = """{"magic":"hearth/1","t":"discover"}""".toByteArray(Charsets.UTF_8)
            sock.send(DatagramPacket(data, data.size, InetAddress.getByName("127.0.0.1"), secured.boundDiscoveryPort!!))
            val buf = ByteArray(2048)
            val packet = DatagramPacket(buf, buf.size)
            sock.receive(packet)
            val announce = JSONObject(String(packet.data, packet.offset, packet.length, Charsets.UTF_8))
            assertEquals("disc-auth", announce.getString("id"))
            assertTrue(announce.getBoolean("auth"))
        }
        val info = httpRequest("http://127.0.0.1:${secured.boundPort}/info")
        assertEquals(200, info.status)
        assertTrue(JSONObject(info.body).getBoolean("authRequired"))
    }

    // ------------------------------------------------------------------ lifecycle

    @Test
    fun `stop releases ports and the same instance can start again`() {
        val server = HearthServer(config(presenceGraceMs = 50))
        server.start()
        servers.add(server)
        val tcpPort = server.boundPort
        val udpPort = server.boundDiscoveryPort!!
        assertTrue(server.isRunning)
        assertTrue(tcpPort > 0 && udpPort > 0)

        val first = WsClient(wsUrl(server)).connect()
        clients.add(first)
        first.hello("alice")
        first.sub("s", "lobby")
        first.nextOfType("subscribed")
        first.nextOfType("presence")

        server.stop()
        assertFalse(server.isRunning)
        assertEquals(0, server.boundPort)
        assertNull(server.boundDiscoveryPort)

        // Probe the TCP port using the same SO_REUSEADDR setting as Hearth.
        // A recently closed client connection can leave the tuple in TIME_WAIT;
        // a default ServerSocket (reuseAddress=false) would incorrectly report
        // that as a still-bound listener even though Hearth has released it.
        ServerSocket().use { probe ->
            probe.reuseAddress = true
            probe.bind(InetSocketAddress("0.0.0.0", tcpPort))
        }
        DatagramSocket(udpPort).use { }

        // Starting the same instance again works and serves new clients.
        server.start()
        assertTrue(server.isRunning)
        val second = WsClient(wsUrl(server)).connect()
        clients.add(second)
        second.hello("bob")
        second.sub("s", "lobby")
        second.nextOfType("subscribed")
        val join = second.nextOfType("presence")
        assertEquals("bob", join.getString("uuid"))
        assertEquals(1, join.getInt("occupancy"))

        // Starting an already running server is a no-op that keeps the ports.
        val portBefore = server.boundPort
        server.start()
        assertEquals(portBefore, server.boundPort)
    }
}

/** Result of a single HTTP request made with [httpRequest]. */
private data class HttpResult(
    val status: Int,
    val contentType: String?,
    val allowOrigin: String?,
    val body: String,
)

private fun httpRequest(url: String, method: String = "GET"): HttpResult {
    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = method
        connectTimeout = 3000
        readTimeout = 3000
        instanceFollowRedirects = false
        useCaches = false
    }
    try {
        val status = conn.responseCode
        val stream = if (status >= 400) conn.errorStream else conn.inputStream
        val body = if (method == "HEAD" || stream == null) {
            ""
        } else {
            stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        }
        return HttpResult(status, conn.contentType, conn.getHeaderField("Access-Control-Allow-Origin"), body)
    } finally {
        conn.disconnect()
    }
}

/**
 * Minimal RFC 6455 client for tests, built directly on java.net.Socket so it
 * compiles against android.jar (the JDK 17 java.net.http client does not).
 */
private class WsClient(private val url: String) : AutoCloseable {
    private val socket = Socket()
    private val inbox = LinkedBlockingQueue<JSONObject>()
    private val closeCodes = LinkedBlockingQueue<Int>()
    private val random = Random()
    private val sendLock = Any()
    private lateinit var input: InputStream
    private lateinit var output: java.io.OutputStream

    @Volatile
    private var error: Throwable? = null

    @Volatile
    private var closeSent = false

    fun connect(): WsClient {
        // java.net.URL does not know the ws:// scheme, so parse it by hand.
        val rest = url.removePrefix("ws://")
        val slash = rest.indexOf('/')
        val authority = if (slash >= 0) rest.substring(0, slash) else rest
        val path = if (slash >= 0) rest.substring(slash) else "/"
        val host = authority.substringBefore(':')
        val port = authority.substringAfter(':', "80").toInt()
        try {
            socket.connect(java.net.InetSocketAddress(host, port), 3000)
            socket.soTimeout = 3000
            output = socket.getOutputStream()
            input = socket.getInputStream()
            val keyBytes = ByteArray(16).also { random.nextBytes(it) }
            val key = Base64.getEncoder().encodeToString(keyBytes)
            val expectedAccept = Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.US_ASCII)),
            )
            val request = "GET $path HTTP/1.1\r\n" +
                "Host: $host:$port\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Key: $key\r\n" +
                "Sec-WebSocket-Version: 13\r\n\r\n"
            output.write(request.toByteArray(Charsets.ISO_8859_1))
            output.flush()
            val head = StringBuilder()
            while (!head.endsWith("\r\n\r\n")) {
                val b = input.read()
                if (b < 0) throw IOException("EOF during WebSocket handshake")
                head.append(b.toChar())
            }
            require(head.startsWith("HTTP/1.1 101")) { "unexpected handshake response: $head" }
            val acceptLine = head.lines().firstOrNull { it.lowercase().startsWith("sec-websocket-accept:") }
                ?: throw IOException("missing Sec-WebSocket-Accept in handshake: $head")
            require(acceptLine.substringAfter(':').trim() == expectedAccept) { "bad Sec-WebSocket-Accept: $acceptLine" }
            socket.soTimeout = 0
        } catch (e: Exception) {
            try {
                socket.close()
            } catch (_: Exception) {
            }
            throw e
        }
        Thread({ readLoop() }, "test-ws-reader").apply {
            isDaemon = true
            start()
        }
        return this
    }

    // ------------------------------------------------------------------ reading

    private fun readByte(): Int {
        val b = input.read()
        if (b < 0) throw IOException("EOF")
        return b
    }

    private fun readFully(buffer: ByteArray) {
        var offset = 0
        while (offset < buffer.size) {
            val n = input.read(buffer, offset, buffer.size - offset)
            if (n < 0) throw IOException("EOF")
            offset += n
        }
    }

    private fun readLoop() {
        val fragments = ByteArrayOutputStream()
        var messageOpcode = -1
        try {
            while (true) {
                val b1 = readByte()
                val b2 = readByte()
                val fin = (b1 and 0x80) != 0
                val opcode = b1 and 0x0f
                if ((b2 and 0x80) != 0) throw IOException("server sent a masked frame")
                var length = (b2 and 0x7f).toLong()
                if (length == 126L) {
                    length = ((readByte() shl 8) or readByte()).toLong()
                } else if (length == 127L) {
                    var v = 0L
                    repeat(8) { v = (v shl 8) or readByte().toLong() }
                    length = v
                }
                val payload = ByteArray(length.toInt())
                readFully(payload)
                when (opcode) {
                    0x1, 0x2 -> {
                        if (fin) {
                            deliver(opcode, payload)
                        } else {
                            messageOpcode = opcode
                            fragments.write(payload)
                        }
                    }
                    0x0 -> {
                        fragments.write(payload)
                        if (fin) {
                            deliver(messageOpcode, fragments.toByteArray())
                            fragments.reset()
                            messageOpcode = -1
                        }
                    }
                    0x9 -> sendFrame(0xA, payload) // ping -> pong
                    0xA -> { /* pong: proves the connection is alive */ }
                    0x8 -> {
                        val code = if (payload.size >= 2) {
                            ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
                        } else {
                            1005
                        }
                        echoCloseIfNeeded(payload)
                        closeCodes.add(code)
                        return
                    }
                    else -> throw IOException("unexpected opcode $opcode")
                }
            }
        } catch (e: Exception) {
            error = e
        } finally {
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun deliver(opcode: Int, payload: ByteArray) {
        if (opcode != 0x1) return // the server never sends binary frames
        val text = String(payload, Charsets.UTF_8)
        try {
            inbox.add(JSONObject(text))
        } catch (_: Exception) {
            inbox.add(JSONObject().put("t", "__bad_json").put("raw", text))
        }
    }

    // ------------------------------------------------------------------ writing

    private fun sendFrame(opcode: Int, payload: ByteArray) {
        synchronized(sendLock) {
            if (socket.isClosed) throw IOException("socket closed")
            val mask = ByteArray(4).also { random.nextBytes(it) }
            val header = ByteArrayOutputStream()
            header.write(0x80 or opcode)
            when {
                payload.size <= 125 -> header.write(0x80 or payload.size)
                payload.size <= 0xffff -> {
                    header.write(0x80 or 126)
                    header.write((payload.size shr 8) and 0xff)
                    header.write(payload.size and 0xff)
                }
                else -> {
                    header.write(0x80 or 127)
                    for (shift in 56 downTo 0 step 8) header.write(((payload.size.toLong() shr shift) and 0xff).toInt())
                }
            }
            header.write(mask)
            val masked = ByteArray(payload.size) { i -> (payload[i].toInt() xor mask[i and 3].toInt()).toByte() }
            output.write(header.toByteArray())
            output.write(masked)
            output.flush()
        }
    }

    private fun echoCloseIfNeeded(payload: ByteArray) {
        synchronized(sendLock) {
            if (closeSent) return
            closeSent = true
            try {
                sendFrame(0x8, payload.copyOf(minOf(payload.size, 2)))
            } catch (_: Exception) {
            }
        }
    }

    fun sendRaw(text: String) {
        try {
            sendFrame(0x1, text.toByteArray(Charsets.UTF_8))
        } catch (e: IOException) {
            // The peer may already have closed after an error we are about to assert on.
            if (error == null) error = e
        }
    }

    fun send(frame: JSONObject) = sendRaw(frame.toString())

    fun sendBinary(bytes: ByteArray) {
        sendFrame(0x2, bytes)
    }

    fun next(timeoutMs: Long = 3000): JSONObject =
        inbox.poll(timeoutMs, TimeUnit.MILLISECONDS) ?: throw AssertionError("timed out waiting for a frame (error=$error)")

    fun nextOfType(type: String, timeoutMs: Long = 3000): JSONObject {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        val seen = ArrayList<String>()
        while (true) {
            val remaining = (deadline - System.nanoTime()) / 1_000_000
            if (remaining <= 0) throw AssertionError("no '$type' frame; saw $seen (error=$error)")
            val frame = inbox.poll(remaining, TimeUnit.MILLISECONDS)
                ?: throw AssertionError("no '$type' frame; saw $seen (error=$error)")
            if (frame.optString("t") == type) return frame
            seen.add(frame.toString())
        }
    }

    fun expectNoFrame(ms: Long = 300) {
        val frame = inbox.poll(ms, TimeUnit.MILLISECONDS)
        assertNull("unexpected frame: $frame", frame)
    }

    fun awaitClose(timeoutMs: Long = 3000): Int =
        closeCodes.poll(timeoutMs, TimeUnit.MILLISECONDS) ?: throw AssertionError("timed out waiting for close (error=$error)")

    /** Sends hello and waits for the welcome; returns the welcome frame. */
    fun hello(uuid: String, extra: JSONObject.() -> Unit = {}): JSONObject {
        helloNoWait(uuid, extra)
        return nextOfType("welcome")
    }

    fun helloNoWait(uuid: String, extra: JSONObject.() -> Unit = {}) {
        val frame = JSONObject()
            .put("t", "hello")
            .put("protocol", Protocol.VERSION)
            .put("uuid", uuid)
            .put("name", uuid.replaceFirstChar { it.uppercase() })
        frame.extra()
        send(frame)
    }

    fun sub(id: String, vararg channels: String) {
        send(JSONObject().put("t", "sub").put("id", id).put("channels", JSONArray(channels.toList())))
    }

    fun unsub(id: String, vararg channels: String) {
        send(JSONObject().put("t", "unsub").put("id", id).put("channels", JSONArray(channels.toList())))
    }

    fun pub(id: String, channel: String, message: Any, meta: Any? = null) {
        val frame = JSONObject().put("t", "pub").put("id", id).put("channel", channel).put("message", message)
        if (meta != null) frame.put("meta", meta)
        send(frame)
    }

    /** Sends a clean close (1000) and waits briefly for the server's echo. */
    fun closeNormally() {
        try {
            synchronized(sendLock) {
                if (closeSent) return
                closeSent = true
                val payload = ByteArray(2 + 3)
                payload[0] = (1000 shr 8).toByte()
                payload[1] = (1000 and 0xff).toByte()
                System.arraycopy("bye".toByteArray(Charsets.UTF_8), 0, payload, 2, 3)
                sendFrame(0x8, payload)
            }
            closeCodes.poll(2, TimeUnit.SECONDS)
        } catch (_: Exception) {
        }
    }

    /** Drops the TCP connection without a WebSocket close handshake. */
    fun abort() {
        try {
            socket.close()
        } catch (_: Exception) {
        }
    }

    override fun close() = abort()
}

/**
 * Raw WebSocket client that completes the handshake and can send masked text
 * frames, but never reads or answers pings. Used to simulate a dead peer.
 */
private class SilentWs(host: String, port: Int) : AutoCloseable {
    private val socket = Socket(host, port)
    private val out = socket.getOutputStream()
    private val random = Random()

    init {
        socket.soTimeout = 3000
        val key = Base64.getEncoder().encodeToString(ByteArray(16).also { random.nextBytes(it) })
        val request = "GET /ws HTTP/1.1\r\n" +
            "Host: $host:$port\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: $key\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n"
        out.write(request.toByteArray(Charsets.ISO_8859_1))
        out.flush()
        val input = socket.getInputStream()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val b = input.read()
            if (b < 0) throw IOException("EOF during WebSocket handshake")
            head.append(b.toChar())
        }
        check(head.startsWith("HTTP/1.1 101")) { "unexpected handshake response: $head" }
        socket.soTimeout = 0
    }

    @Synchronized
    fun sendText(text: String) {
        val payload = text.toByteArray(Charsets.UTF_8)
        val mask = ByteArray(4).also { random.nextBytes(it) }
        val header = ByteArrayOutputStream()
        header.write(0x81) // FIN + text
        when {
            payload.size <= 125 -> header.write(0x80 or payload.size)
            payload.size <= 0xffff -> {
                header.write(0x80 or 126)
                header.write((payload.size shr 8) and 0xff)
                header.write(payload.size and 0xff)
            }
            else -> {
                header.write(0x80 or 127)
                for (shift in 56 downTo 0 step 8) header.write(((payload.size.toLong() shr shift) and 0xff).toInt())
            }
        }
        header.write(mask)
        val masked = ByteArray(payload.size) { i -> (payload[i].toInt() xor mask[i and 3].toInt()).toByte() }
        out.write(header.toByteArray())
        out.write(masked)
        out.flush()
    }

    override fun close() {
        try {
            socket.close()
        } catch (_: Exception) {
        }
    }
}
