package dev.hearth.server

import java.net.Inet4Address
import java.net.NetworkInterface

object NetworkUtils {
    /**
     * IPv4 addresses other devices on the Wi-Fi can use to reach this phone,
     * most likely first. Prefers Wi-Fi / hotspot / ethernet interfaces over
     * cellular, and only returns private (site-local) addresses.
     */
    fun localIpv4Addresses(): List<Pair<String, String>> {
        val all = ArrayList<Pair<String, String>>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
            for (nif in interfaces) {
                if (!nif.isUp || nif.isLoopback) continue
                val name = nif.name ?: ""
                for (addr in nif.inetAddresses) {
                    val ip = addr as? Inet4Address ?: continue
                    val host = ip.hostAddress ?: continue
                    if (ip.isLoopbackAddress || !ip.isSiteLocalAddress) continue
                    all.add(name to host)
                }
            }
        } catch (e: Exception) {
            return emptyList()
        }
        val wifiOrHotspot = all.filter { isShareableInterface(it.first) }
        return (wifiOrHotspot.ifEmpty { all })
            .distinctBy { it.second }
            .sortedWith(compareBy({ priority(it.first) }, { it.second }))
    }

    private fun isShareableInterface(name: String): Boolean =
        name.startsWith("wlan") || name.startsWith("ap") || name.startsWith("swlan") ||
            name.startsWith("softap") || name.startsWith("wifi") || name.startsWith("eth") || name.startsWith("rndis")

    private fun priority(name: String): Int = when {
        name.startsWith("wlan") -> 0
        name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") -> 1
        name.startsWith("eth") -> 2
        name.startsWith("rndis") -> 3
        else -> 4
    }
}
