package dev.hearth.server

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : Activity() {

    companion object {
        private const val TAG = "HearthUi"
    }

    private lateinit var statusText: TextView
    private lateinit var statusDetail: TextView
    private lateinit var ipList: TextView
    private lateinit var toggleButton: Button
    private lateinit var copyButton: Button
    private lateinit var openButton: Button
    private lateinit var devicesList: TextView
    private lateinit var nameInput: EditText
    private lateinit var portInput: EditText
    private lateinit var discoveryPortInput: EditText
    private lateinit var secretInput: EditText
    private lateinit var discoveryCheck: CheckBox
    private lateinit var bootCheck: CheckBox
    private lateinit var saveButton: Button

    private val mainHandler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "hearth-ui-http").apply { isDaemon = true } }

    private var polling = false
    private var lastHealthy = false
    /** The user asked for the server to run and we have not seen it fail since. */
    private var wantRunning = false
    private var currentAddresses: List<Pair<String, String>> = emptyList()
    private var currentPort: Int = 8080
    private var tick = 0

    private val pollTask = object : Runnable {
        override fun run() {
            if (!polling) return
            refreshStatus()
            mainHandler.postDelayed(this, 1500)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        statusText = findViewById(R.id.status_text)
        statusDetail = findViewById(R.id.status_detail)
        ipList = findViewById(R.id.ip_list)
        toggleButton = findViewById(R.id.toggle_button)
        copyButton = findViewById(R.id.copy_button)
        openButton = findViewById(R.id.open_button)
        devicesList = findViewById(R.id.devices_list)
        nameInput = findViewById(R.id.name_input)
        portInput = findViewById(R.id.port_input)
        discoveryPortInput = findViewById(R.id.discovery_port_input)
        secretInput = findViewById(R.id.secret_input)
        discoveryCheck = findViewById(R.id.discovery_check)
        bootCheck = findViewById(R.id.boot_check)
        saveButton = findViewById(R.id.save_button)

        populateFields(ServerSettings.load(this))

        toggleButton.setOnClickListener { onToggle() }
        copyButton.setOnClickListener { copyAddress() }
        openButton.setOnClickListener { openStatusPage() }
        saveButton.setOnClickListener { saveSettings(restartIfRunning = true) }

        copyButton.isEnabled = false
        openButton.isEnabled = false
        applyStoppedUi()
    }

    override fun onResume() {
        super.onResume()
        polling = true
        mainHandler.removeCallbacks(pollTask)
        mainHandler.post(pollTask)
    }

    override fun onPause() {
        polling = false
        mainHandler.removeCallbacks(pollTask)
        super.onPause()
    }

    override fun onDestroy() {
        polling = false
        mainHandler.removeCallbacks(pollTask)
        io.shutdownNow()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ settings fields

    private fun populateFields(s: ServerSettings) {
        nameInput.setText(s.name)
        portInput.setText(s.port.toString())
        discoveryPortInput.setText(s.discoveryPort.toString())
        secretInput.setText(s.secret)
        discoveryCheck.isChecked = s.discoveryEnabled
        bootCheck.isChecked = s.startOnBoot
    }

    /**
     * Validates the fields and persists them. Returns the saved settings, or
     * null when a field is invalid (the field is marked with an error).
     */
    private fun persistFields(): ServerSettings? {
        val existing = ServerSettings.load(this)
        val port = portInput.text.toString().trim().toIntOrNull()
        if (port == null || port !in 1024..65535) {
            portInput.error = "Use a port between 1024 and 65535"
            portInput.requestFocus()
            return null
        }
        val discoveryPort = discoveryPortInput.text.toString().trim().toIntOrNull()
        if (discoveryPort == null || discoveryPort !in 1024..65535) {
            discoveryPortInput.error = "Use a port between 1024 and 65535"
            discoveryPortInput.requestFocus()
            return null
        }
        val name = nameInput.text.toString().trim().ifEmpty { ServerSettings.defaultName() }
        return ServerSettings.save(
            this,
            existing.copy(
                name = name,
                port = port,
                discoveryEnabled = discoveryCheck.isChecked,
                discoveryPort = discoveryPort,
                secret = secretInput.text.toString().trim(),
                startOnBoot = bootCheck.isChecked,
            ),
        )
    }

    private fun saveSettings(restartIfRunning: Boolean) {
        val saved = persistFields() ?: return
        nameInput.setText(saved.name)
        secretInput.setText(saved.secret)
        if (restartIfRunning && (lastHealthy || wantRunning)) {
            wantRunning = true
            ServerService.lastError = null
            if (!ensureNotificationPermission()) return
            try {
                ServerService.start(this)
                toast("Saved — restarting the server")
            } catch (e: Exception) {
                toast("Saved, but the server could not be restarted: ${e.message}")
            }
        } else {
            toast("Settings saved")
        }
        mainHandler.postDelayed({ refreshStatus() }, 300)
    }

    // ------------------------------------------------------------------ start / stop

    private fun onToggle() {
        if (lastHealthy || wantRunning) {
            wantRunning = false
            ServerService.stop(this)
            lastHealthy = false
            applyStoppedUi()
            return
        }
        persistFields() ?: return
        if (!ensureNotificationPermission()) return
        ServerService.lastError = null
        wantRunning = true
        try {
            ServerService.start(this)
        } catch (e: Exception) {
            wantRunning = false
            toast("Could not start the server: ${e.message}")
            return
        }
        applyStartingUi()
        mainHandler.postDelayed({ refreshStatus() }, 600)
    }

    private fun ensureNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            // The server runs either way; the notification just stays hidden if denied.
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        }
        return true
    }

    // ------------------------------------------------------------------ status polling

    private fun refreshStatus() {
        tick++
        val port = ServerSettings.load(this).port
        currentPort = port
        io.execute {
            val health = fetchHealth(port)
            val addresses = NetworkUtils.localIpv4Addresses()
            mainHandler.post {
                if (isFinishing || isDestroyed) return@post
                applyHealth(health, addresses, port)
            }
        }
    }

    private fun fetchHealth(port: Int): JSONObject? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("http://127.0.0.1:$port/health").openConnection() as HttpURLConnection).apply {
                connectTimeout = 700
                readTimeout = 900
                useCaches = false
            }
            if (conn.responseCode != 200) return null
            val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            JSONObject(body)
        } catch (e: Exception) {
            Log.w(TAG, "health check failed: ${e.javaClass.simpleName}: ${e.message}")
            null
        } finally {
            conn?.disconnect()
        }
    }

    private fun applyHealth(health: JSONObject?, addresses: List<Pair<String, String>>, port: Int) {
        currentAddresses = addresses
        currentPort = port

        if (health == null) {
            val error = ServerService.lastError
            when {
                wantRunning && error != null -> {
                    // The start attempt failed: show why and go back to the "Start server" state.
                    lastHealthy = false
                    wantRunning = false
                    statusText.text = "● Couldn't start"
                    statusText.setTextColor(getColor(R.color.bad))
                    statusDetail.text = error
                    ipList.visibility = View.GONE
                    setToggle(stopMode = false)
                    copyButton.isEnabled = false
                    openButton.isEnabled = false
                    devicesList.text = "No devices yet."
                    return
                }
                wantRunning && ServerService.running -> {
                    // The service is up (the companion flag is set right after the
                    // listening sockets bind); a single /health poll can still miss
                    // while the device is busy. Keep whatever the screen shows.
                    return
                }
                wantRunning && !lastHealthy -> {
                    // Started, not listening yet: show the transition screen.
                    applyStartingUi()
                    return
                }
            }
            // Stopped from inside the app, or stopped elsewhere (notification action,
            // system): reconcile the screen with the service.
            lastHealthy = false
            wantRunning = false
            applyStoppedUi()
            return
        }

        lastHealthy = true
        wantRunning = true
        statusText.text = "● Running"
        statusText.setTextColor(getColor(R.color.ok))

        val name = health.optString("name", "Hearth")
        val connections = health.optInt("connections", 0)
        val deviceWord = if (connections == 1) "1 device" else "$connections devices"
        val auth = if (health.optBoolean("authRequired", false)) "Passcode required." else "Open to anyone on this Wi-Fi."
        statusDetail.text = "$name is serving $deviceWord. $auth"

        if (addresses.isEmpty()) {
            ipList.visibility = View.GONE
            statusDetail.append("\nNo Wi-Fi address found yet. Join a Wi-Fi network or turn on this phone's hotspot.")
        } else {
            ipList.visibility = View.VISIBLE
            ipList.text = addresses.joinToString("\n") { (_, ip) -> "http://$ip:$port\nws://$ip:$port/ws" }
        }

        setToggle(stopMode = true)
        copyButton.isEnabled = addresses.isNotEmpty()
        openButton.isEnabled = true
        devicesList.text = renderDevices(health.optJSONArray("devices"))
    }

    private fun renderDevices(devices: JSONArray?): String {
        if (devices == null || devices.length() == 0) {
            return "No devices yet.\nOpen a game or the demo page on another device and connect to the address above."
        }
        val lines = ArrayList<String>()
        for (i in 0 until devices.length()) {
            val d = devices.optJSONObject(i) ?: continue
            val uuid = d.optString("uuid", "device")
            val name = d.optString("name", "").ifBlank { uuid.take(8) }
            val kind = listOf(d.optString("device", ""), d.optString("app", "")).filter { it.isNotBlank() }.joinToString(" · ")
            val channels = ArrayList<String>()
            d.optJSONArray("channels")?.let { arr -> for (j in 0 until arr.length()) channels.add(arr.optString(j)) }
            val head = buildString {
                append("• ").append(name)
                if (kind.isNotEmpty()) append("  (").append(kind).append(")")
            }
            lines.add(head)
            if (channels.isNotEmpty()) lines.add("    " + channels.joinToString(", "))
        }
        return lines.joinToString("\n")
    }

    private fun applyStartingUi() {
        statusText.text = "● Starting…"
        statusText.setTextColor(getColor(R.color.warn))
        statusDetail.text = "Bringing the server up…"
        ipList.visibility = View.GONE
        setToggle(stopMode = true)
        copyButton.isEnabled = false
        openButton.isEnabled = false
    }

    private fun applyStoppedUi() {
        statusText.text = "● Stopped"
        statusText.setTextColor(getColor(R.color.muted))
        statusDetail.text = "The server is not running. Press Start server to let devices on this Wi-Fi connect."
        ipList.visibility = View.GONE
        setToggle(stopMode = false)
        copyButton.isEnabled = false
        openButton.isEnabled = false
        devicesList.text = "No devices yet."
    }

    private fun setToggle(stopMode: Boolean) {
        if (stopMode) {
            toggleButton.text = "Stop server"
            toggleButton.backgroundTintList = getColorStateList(R.color.accent_soft)
            toggleButton.setTextColor(getColor(R.color.accent))
        } else {
            toggleButton.text = "Start server"
            toggleButton.backgroundTintList = getColorStateList(R.color.accent)
            toggleButton.setTextColor(getColor(android.R.color.white))
        }
        // While starting (no health yet) the user can still cancel.
        toggleButton.isEnabled = true
    }

    // ------------------------------------------------------------------ actions

    private fun primaryUrl(): String? {
        val ip = currentAddresses.firstOrNull()?.second ?: return null
        return "http://$ip:$currentPort/"
    }

    private fun copyAddress() {
        val url = primaryUrl()
        if (url == null) {
            toast("No Wi-Fi address to copy yet")
            return
        }
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("Hearth server address", url))
        toast("Copied $url")
    }

    private fun openStatusPage() {
        val port = currentPort
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:$port/")))
        } catch (e: Exception) {
            toast("No browser available to open the status page")
        }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}
