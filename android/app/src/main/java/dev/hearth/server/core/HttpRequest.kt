package dev.hearth.server.core

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale

/** A parsed HTTP/1.1 request head (request line + headers). */
class HttpRequest(
    val method: String,
    val target: String,
    val headers: Map<String, String>,
) {
    /** Request path without the query string. */
    val path: String get() = target.substringBefore('?')

    val isWebSocketUpgrade: Boolean
        get() = headers["upgrade"]?.lowercase(Locale.US)?.contains("websocket") == true &&
            !headers["sec-websocket-key"].isNullOrBlank()

    companion object {
        const val MAX_HEAD_BYTES = 16 * 1024

        /** Reads up to the blank line ending the request head. Returns null on a clean EOF. */
        @Throws(IOException::class)
        fun read(input: InputStream): HttpRequest? {
            val head = ByteArrayOutputStream(512)
            var matched = 0
            while (true) {
                val b = input.read()
                if (b < 0) {
                    if (head.size() == 0) return null
                    throw IOException("connection closed inside HTTP request head")
                }
                head.write(b)
                if (head.size() > MAX_HEAD_BYTES) throw IOException("HTTP request head too large")
                matched = when {
                    b == '\r'.code && (matched == 0 || matched == 2) -> matched + 1
                    b == '\n'.code && (matched == 1 || matched == 3) -> matched + 1
                    else -> if (b == '\r'.code) 1 else 0
                }
                if (matched == 4) break
            }

            val lines = head.toString(Charsets.ISO_8859_1.name()).split("\r\n")
            val requestLine = lines.firstOrNull()?.split(" ") ?: return null
            if (requestLine.size < 2) throw IOException("malformed HTTP request line")
            val headers = HashMap<String, String>()
            for (line in lines.drop(1)) {
                if (line.isEmpty()) continue
                val colon = line.indexOf(':')
                if (colon <= 0) continue
                val name = line.substring(0, colon).trim().lowercase(Locale.US)
                val value = line.substring(colon + 1).trim()
                headers[name] = if (headers.containsKey(name)) headers[name] + ", " + value else value
            }
            return HttpRequest(requestLine[0].uppercase(Locale.US), requestLine[1], headers)
        }

        /** Computes the Sec-WebSocket-Accept value for a client's Sec-WebSocket-Key. */
        fun websocketAccept(key: String): String {
            val sha1 = MessageDigest.getInstance("SHA-1")
                .digest((key.trim() + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.US_ASCII))
            return Base64.getEncoder().encodeToString(sha1)
        }
    }
}
