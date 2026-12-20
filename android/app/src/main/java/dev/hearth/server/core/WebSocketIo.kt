package dev.hearth.server.core

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket

/** Peer violated the WebSocket protocol; answer with close code 1002 and hang up. */
class WebSocketProtocolException(message: String) : IOException(message)

/** A frame (or reassembled message) exceeded the configured limit; close with 1009. */
class FrameTooLargeException(message: String) : IOException(message)

sealed class WsFrame {
    data class Text(val text: String) : WsFrame()
    data class Binary(val payload: ByteArray) : WsFrame()
    data class Close(val code: Int, val reason: String) : WsFrame()
    object Pong : WsFrame()
}

/**
 * Server-side WebSocket (RFC 6455) connection I/O over a plain socket.
 *
 * Server-to-client frames are never masked; client-to-server frames must be.
 * Only the features Hearth needs are implemented: text/binary data frames with
 * fragmentation, ping/pong, close, and size limits. Extensions (permessage-deflate)
 * are not negotiated.
 */
class WebSocketIo(
    private val socket: Socket,
    private val input: InputStream,
    private val output: OutputStream,
    private val maxPayloadBytes: Int,
) {
    private val sendLock = Any()

    @Volatile
    private var closeSent = false

    /**
     * Reads until a complete text/binary/close frame arrives. Ping frames from
     * the client are answered with Pong transparently. Returns null on EOF.
     */
    fun readFrame(): WsFrame? {
        val fragments = ByteArrayOutputStream()
        var fragmentOpcode = -1

        while (true) {
            val b1 = input.read()
            if (b1 < 0) return null
            val b2 = input.read()
            if (b2 < 0) return null

            val fin = (b1 and 0x80) != 0
            if ((b1 and 0x70) != 0) throw WebSocketProtocolException("reserved bits set")
            val opcode = b1 and 0x0f
            val masked = (b2 and 0x80) != 0
            if (!masked) throw WebSocketProtocolException("client frames must be masked")

            var length = (b2 and 0x7f).toLong()
            if (length == 126L) {
                length = ((input.readByteStrict() shl 8) or input.readByteStrict()).toLong()
            } else if (length == 127L) {
                var v = 0L
                repeat(8) { v = (v shl 8) or input.readByteStrict().toLong() }
                length = v
            }
            if (length < 0) throw WebSocketProtocolException("invalid frame length")

            val isControl = opcode >= 0x8
            if (isControl && (!fin || length > 125L)) {
                throw WebSocketProtocolException("invalid control frame")
            }
            if (length > maxPayloadBytes.toLong()) {
                throw FrameTooLargeException("frame of $length bytes exceeds $maxPayloadBytes")
            }

            val mask = ByteArray(4)
            readFully(mask)
            val payload = ByteArray(length.toInt())
            if (payload.isNotEmpty()) readFully(payload)
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
            }

            when (opcode) {
                0x8 -> {
                    val code = if (payload.size >= 2) {
                        ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
                    } else 1005
                    val reason = if (payload.size > 2) String(payload, 2, payload.size - 2, Charsets.UTF_8) else ""
                    return WsFrame.Close(code, reason)
                }
                0x9 -> {
                    sendPong(payload)
                    continue
                }
                0xA -> return WsFrame.Pong
                0x1, 0x2 -> {
                    if (fragmentOpcode != -1) throw WebSocketProtocolException("new data frame inside a fragmented message")
                    if (fin) {
                        return dataFrame(opcode, payload)
                    }
                    fragmentOpcode = opcode
                    fragments.write(payload)
                }
                0x0 -> {
                    if (fragmentOpcode == -1) throw WebSocketProtocolException("unexpected continuation frame")
                    if (fragments.size() + payload.size > maxPayloadBytes) {
                        throw FrameTooLargeException("fragmented message exceeds $maxPayloadBytes bytes")
                    }
                    fragments.write(payload)
                    if (fin) {
                        return dataFrame(fragmentOpcode, fragments.toByteArray())
                    }
                }
                else -> throw WebSocketProtocolException("unknown opcode $opcode")
            }
        }
    }

    private fun dataFrame(opcode: Int, payload: ByteArray): WsFrame =
        if (opcode == 0x1) WsFrame.Text(String(payload, Charsets.UTF_8)) else WsFrame.Binary(payload)

    fun sendText(text: String) {
        synchronized(sendLock) {
            if (closeSent || socket.isClosed) return
            writeFrameLocked(0x1, text.toByteArray(Charsets.UTF_8))
        }
    }

    fun sendPing(payload: ByteArray = ByteArray(0)) {
        synchronized(sendLock) {
            if (closeSent || socket.isClosed) return
            writeFrameLocked(0x9, payload)
        }
    }

    fun sendPong(payload: ByteArray) {
        synchronized(sendLock) {
            if (closeSent || socket.isClosed) return
            writeFrameLocked(0xA, payload)
        }
    }

    /** Sends a Close frame at most once. Never throws. */
    fun sendClose(code: Int, reason: String = "") {
        synchronized(sendLock) {
            if (closeSent) return
            closeSent = true
            try {
                var r = reason.toByteArray(Charsets.UTF_8)
                if (r.size > 123) r = r.copyOf(123)
                val payload = ByteArray(2 + r.size)
                payload[0] = ((code shr 8) and 0xff).toByte()
                payload[1] = (code and 0xff).toByte()
                System.arraycopy(r, 0, payload, 2, r.size)
                writeFrameLocked(0x8, payload)
            } catch (_: IOException) {
                // peer is already gone
            }
        }
    }

    private fun writeFrameLocked(opcode: Int, payload: ByteArray) {
        val out = output
        out.write(0x80 or opcode)
        val len = payload.size
        when {
            len <= 125 -> out.write(len)
            len <= 0xffff -> {
                out.write(126)
                out.write((len shr 8) and 0xff)
                out.write(len and 0xff)
            }
            else -> {
                out.write(127)
                for (shift in 56 downTo 0 step 8) {
                    out.write(((len.toLong() shr shift) and 0xff).toInt())
                }
            }
        }
        if (len > 0) out.write(payload)
        out.flush()
    }

    private fun InputStream.readByteStrict(): Int {
        val b = read()
        if (b < 0) throw EOFException("unexpected end of stream")
        return b
    }

    private fun readFully(buffer: ByteArray) {
        var offset = 0
        while (offset < buffer.size) {
            val n = input.read(buffer, offset, buffer.size - offset)
            if (n < 0) throw EOFException("unexpected end of stream")
            offset += n
        }
    }
}
