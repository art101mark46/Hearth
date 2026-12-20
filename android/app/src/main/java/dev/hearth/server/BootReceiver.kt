package dev.hearth.server

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** Starts the server after a reboot when "Start the server when this phone turns on" is enabled. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val settings = ServerSettings.load(context)
        if (!settings.startOnBoot) return
        try {
            ServerService.start(context)
        } catch (e: Exception) {
            // Some Android versions restrict foreground-service starts from boot; the
            // user can always open the app and start it manually.
            Log.w("HearthBoot", "could not start server on boot", e)
        }
    }
}
