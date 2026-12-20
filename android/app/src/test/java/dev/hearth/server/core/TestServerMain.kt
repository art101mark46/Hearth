package dev.hearth.server.core

/**
 * Runs the pure-Kotlin server core on a desktop JVM so other-language SDKs can
 * be tested against it. Used by `scripts/android-cross-impl.mjs`, which starts
 * this class and drives it with the real `@hearth/client` JS SDK.
 *
 * Args: [tcpPort] [discoveryPort] [name] [secret] [presenceGraceMs]
 * Prints `READY <tcpPort> <discoveryPort>` on stdout once listening.
 */
object TestServerMain {
    @JvmStatic
    fun main(args: Array<String>) {
        val port = args.getOrNull(0)?.toIntOrNull() ?: 0
        val discoveryPort = args.getOrNull(1)?.toIntOrNull() ?: 0
        val name = args.getOrNull(2)?.takeIf { it.isNotEmpty() } ?: "Kotlin Hearth"
        val secret = args.getOrNull(3)?.takeIf { it.isNotEmpty() }
        val grace = args.getOrNull(4)?.toLongOrNull() ?: 250L
        val server = HearthServer(
            HearthServerConfig(
                name = name,
                id = "kotlin-test-server",
                version = "android-0.1.0-test",
                port = port,
                discoveryPort = discoveryPort,
                secret = secret,
                presenceGraceMs = grace,
                heartbeatIntervalMs = 500,
            ),
            log = { System.err.println("[kotlin-server] $it") },
        )
        server.start()
        println("READY ${server.boundPort} ${server.boundDiscoveryPort ?: -1}")
        System.out.flush()
        Runtime.getRuntime().addShutdownHook(
            Thread {
                try {
                    server.stop()
                } catch (_: Exception) {
                }
            },
        )
        Thread.sleep(Long.MAX_VALUE)
    }
}
