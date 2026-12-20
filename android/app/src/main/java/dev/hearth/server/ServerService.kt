package dev.hearth.server

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import dev.hearth.server.core.HearthServer
import dev.hearth.server.core.HearthServerConfig

/**
 * Keeps the Hearth server alive while the phone sleeps or another app is in
 * front. Runs as a foreground service with a partial wake lock and a Wi-Fi
 * lock, and shows the address other devices should connect to.
 */
class ServerService : Service() {

    companion object {
        private const val TAG = "HearthService"
        private const val ACTION_START = "dev.hearth.server.action.START"
        private const val ACTION_STOP = "dev.hearth.server.action.STOP"
        private const val CHANNEL_ID = "hearth_server"
        private const val NOTIFICATION_ID = 4101

        /** True while the server is actually listening. */
        @Volatile
        var running: Boolean = false
            private set

        /** Why the last start attempt failed, if it did. */
        @Volatile
        var lastError: String? = null

        fun start(context: Context) {
            val intent = Intent(context, ServerService::class.java).setAction(ACTION_START)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, ServerService::class.java))
        }
    }

    private var server: HearthServer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var multicastLock: WifiManager.MulticastLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            shutdownServer()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        // Must call startForeground promptly after startForegroundService().
        startForeground(NOTIFICATION_ID, buildNotification("Hearth", "Starting the server…"))

        if (server != null) {
            // ACTION_START while already running means "apply new settings".
            shutdownServer()
            startServer()
        } else if (intent?.action == ACTION_START || lastError == null) {
            startServer()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        shutdownServer()
        super.onDestroy()
    }

    private fun startServer() {
        val settings = ServerSettings.load(this)
        val config = HearthServerConfig(
            name = settings.name,
            id = settings.serverId,
            version = "android-${BuildConfig.VERSION_NAME}",
            port = settings.port,
            secret = settings.secretOrNull,
            discoveryEnabled = settings.discoveryEnabled,
            discoveryPort = settings.discoveryPort,
        )
        lastError = null
        val s = HearthServer(config) { message -> Log.i(TAG, message) }
        try {
            s.start()
            server = s
            running = true
            acquireLocks()
            notifyState("Hearth is running", runningText())
        } catch (e: Exception) {
            Log.e(TAG, "could not start server", e)
            running = false
            server = null
            lastError = friendlyError(e)
            notifyState("Hearth couldn't start", lastError ?: "Unknown error")
        }
    }

    private fun friendlyError(e: Exception): String {
        val raw = e.message ?: e.javaClass.simpleName
        val port = ServerSettings.load(this).port
        return if (raw.contains("EADDRINUSE", ignoreCase = true) || raw.contains("Address already in use", ignoreCase = true) || raw.contains("BindException", ignoreCase = true)) {
            "Port $port is already in use. Pick another port in Settings."
        } else {
            "Could not start the server: $raw"
        }
    }

    private fun shutdownServer() {
        try {
            server?.stop()
        } catch (e: Exception) {
            Log.w(TAG, "error while stopping server", e)
        }
        server = null
        running = false
        releaseLocks()
    }

    private fun runningText(): String {
        val s = server ?: return "Starting…"
        val ip = NetworkUtils.localIpv4Addresses().firstOrNull()?.second
        return if (ip != null) {
            "http://$ip:${s.boundPort}"
        } else {
            "Port ${s.boundPort} — join a Wi-Fi network so devices can reach it"
        }
    }

    // ------------------------------------------------------------------ locks

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Hearth:server").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            if (wifiLock == null) {
                @Suppress("DEPRECATION")
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Hearth:wifi").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
            if (multicastLock == null) {
                multicastLock = wm.createMulticastLock("Hearth:multicast").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "could not acquire all wake/wifi locks", e)
        }
    }

    private fun releaseLocks() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "error releasing wake lock", e)
        }
        try {
            wifiLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "error releasing wifi lock", e)
        }
        try {
            multicastLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "error releasing multicast lock", e)
        }
        wakeLock = null
        wifiLock = null
        multicastLock = null
    }

    // ----------------------------------------------------------- notification

    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Hearth server",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Shows that the Hearth game server is running"
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun notifyState(title: String, text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, buildNotification(title, text))
    }

    private fun buildNotification(title: String, text: String): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, ServerService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_stat_hearth),
            "Stop",
            stopIntent,
        ).build()
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_hearth)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(openApp)
            .addAction(stopAction)
            .build()
    }
}
