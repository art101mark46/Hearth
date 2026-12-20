package dev.hearth.server

import android.content.Context
import android.os.Build
import dev.hearth.server.core.Protocol
import java.util.UUID

/** Persisted server configuration, edited on the main screen. */
data class ServerSettings(
    val name: String,
    val port: Int,
    val discoveryEnabled: Boolean,
    val discoveryPort: Int,
    val secret: String,
    val startOnBoot: Boolean,
    val serverId: String,
) {
    val secretOrNull: String? get() = secret.trim().ifEmpty { null }

    companion object {
        private const val PREFS = "hearth_settings"

        /** A friendly default like "Google Pixel 8", falling back to "Hearth". */
        fun defaultName(): String {
            val maker = Build.MANUFACTURER?.trim().orEmpty()
            val model = Build.MODEL?.trim().orEmpty()
            val combined = "$maker $model".trim()
            return if (combined.isEmpty() || combined.equals("unknown", ignoreCase = true)) "Hearth" else combined
        }

        fun load(context: Context): ServerSettings {
            val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            var id = p.getString("server_id", null)
            if (id.isNullOrBlank()) {
                id = UUID.randomUUID().toString()
                p.edit().putString("server_id", id).apply()
            }
            return ServerSettings(
                name = p.getString("name", null)?.takeIf { it.isNotBlank() } ?: defaultName(),
                port = p.getInt("port", Protocol.DEFAULT_HTTP_PORT).coerceIn(1024, 65535),
                discoveryEnabled = p.getBoolean("discovery_enabled", true),
                discoveryPort = p.getInt("discovery_port", Protocol.DEFAULT_DISCOVERY_PORT).coerceIn(1024, 65535),
                secret = p.getString("secret", "") ?: "",
                startOnBoot = p.getBoolean("start_on_boot", false),
                serverId = id!!,
            )
        }

        fun save(context: Context, settings: ServerSettings): ServerSettings {
            val normalized = settings.copy(
                name = settings.name.trim().ifEmpty { defaultName() }.take(48),
                port = settings.port.coerceIn(1, 65535),
                discoveryPort = settings.discoveryPort.coerceIn(1, 65535),
                secret = settings.secret.trim().take(64),
            )
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("name", normalized.name)
                .putInt("port", normalized.port)
                .putBoolean("discovery_enabled", normalized.discoveryEnabled)
                .putInt("discovery_port", normalized.discoveryPort)
                .putString("secret", normalized.secret)
                .putBoolean("start_on_boot", normalized.startOnBoot)
                .putString("server_id", normalized.serverId)
                .apply()
            return normalized
        }
    }
}
