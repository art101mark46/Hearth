package dev.hearth.server.core

import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.SocketException

/**
 * Answers UDP discovery probes on the LAN (see PROTOCOL.md).
 * A probe `{magic:"hearth/1", t:"discover"}` gets a unicast announce reply.
 */
class DiscoveryResponder(
    private val port: Int,
    private val announce: () -> JSONObject,
    private val log: (String) -> Unit = {},
) {
    private var socket: DatagramSocket? = null
    private var thread: Thread? = null

    @Volatile
    private var running = false

    /** Actual bound UDP port (differs from [port] only when 0 was requested). */
    var boundPort: Int = port
        private set

    @Throws(SocketException::class)
    fun start() {
        val s = DatagramSocket(null)
        s.reuseAddress = true
        s.bind(InetSocketAddress("0.0.0.0", port))
        boundPort = s.localPort
        socket = s
        running = true
        thread = Thread({ receiveLoop(s) }, "hearth-discovery").apply {
            isDaemon = true
            start()
        }
    }

    private fun receiveLoop(s: DatagramSocket) {
        val buffer = ByteArray(2048)
        while (running) {
            try {
                val packet = DatagramPacket(buffer, buffer.size)
                s.receive(packet)
                if (packet.length > Protocol.MAX_DISCOVERY_DATAGRAM_BYTES) continue
                val text = String(packet.data, packet.offset, packet.length, Charsets.UTF_8)
                val probe = try {
                    JSONObject(text)
                } catch (_: Exception) {
                    continue
                }
                if (probe.optString("magic") != Protocol.DISCOVERY_MAGIC || probe.optString("t") != "discover") continue
                val reply = announce().toString().toByteArray(Charsets.UTF_8)
                s.send(DatagramPacket(reply, reply.size, packet.address, packet.port))
            } catch (e: SocketException) {
                if (!running) break
                log("discovery socket error: ${e.message}")
                try {
                    Thread.sleep(50)
                } catch (_: InterruptedException) {
                    break
                }
            } catch (e: Exception) {
                if (!running) break
                log("discovery: ${e.message}")
            }
        }
    }

    fun stop() {
        running = false
        try {
            socket?.close()
        } catch (_: Exception) {
        }
        socket = null
        thread = null
    }
}
