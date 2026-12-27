package dev.polyforge.android

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom

/**
 * A host this phone was paired with. `revoked`: the host refused the device credential (device removed, host key
 * rotated, AH §3.3 `device-invalid`); the credential is deleted and only a new scan brings the host back. `ca`: the
 * host's own certificate (PEM) pinned at pairing (PinnedCa), trusted for this host only; null = the system's roots.
 */
data class Host(
    val id: String,
    val name: String,
    val origin: String,
    val deviceId: String,
    val deviceName: String,
    val addedAt: Long,
    val lastOpenedAt: Long = 0,
    val revoked: Boolean = false,
    val ca: String? = null,
) {
    val cleartext get() = Origins.isCleartext(origin)
    /** The pinned certificate; null without one, or when the stored PEM is unreadable (then nothing beyond the system's is trusted). */
    val pinnedCa get() = ca?.let(PinnedCa::parse)
}

/**
 * hosts.json under noBackupFilesDir (plan §3.3), written atomically. Holds no secret: the credentials live in
 * CredentialStore. At most one host per origin: a new pairing with a known origin replaces that host's device.
 */
class HostStore(private val file: File) {
    private val rnd = SecureRandom()
    private var cache: List<Host>? = null

    @Synchronized
    fun all(): List<Host> = cache ?: read().also { cache = it }

    fun get(id: String) = all().firstOrNull { it.id == id }
    fun byOrigin(origin: String) = all().firstOrNull { it.origin == origin }

    /** The host shown last (启动时直接进上次打开的主机), unless it was revoked. */
    fun lastOpened(): Host? = all().filter { !it.revoked && it.lastOpenedAt > 0 }.maxByOrNull { it.lastOpenedAt }

    fun newId(): String {
        val b = ByteArray(8); rnd.nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }

    /** Adds `host`, or replaces the host with the same id or origin (keeping that id). Returns the stored host. */
    @Synchronized
    fun put(host: Host): Host {
        val list = all().toMutableList()
        val i = list.indexOfFirst { it.id == host.id || it.origin == host.origin }
        val stored = if (i >= 0) host.copy(id = list[i].id) else host
        if (i >= 0) list[i] = stored else list.add(stored)
        write(list)
        return stored
    }

    @Synchronized
    fun update(id: String, change: (Host) -> Host): Host? {
        val list = all().toMutableList()
        val i = list.indexOfFirst { it.id == id }
        if (i < 0) return null
        list[i] = change(list[i]).copy(id = id)
        write(list)
        return list[i]
    }

    /** The user's own name for a host; an empty one goes back to its address. */
    fun rename(id: String, name: String) = update(id) { it.copy(name = name.trim().ifEmpty { Origins.displayName(it.origin) }) }

    @Synchronized
    fun remove(id: String) { write(all().filter { it.id != id }) }

    private fun write(list: List<Host>) {
        val arr = JSONArray()
        list.forEach { h ->
            arr.put(JSONObject().put("id", h.id).put("name", h.name).put("origin", h.origin).put("deviceId", h.deviceId)
                .put("deviceName", h.deviceName).put("addedAt", h.addedAt).put("lastOpenedAt", h.lastOpenedAt).put("revoked", h.revoked)
                .apply { if (h.ca != null) put("ca", h.ca) })
        }
        Files.writeAtomic(file, JSONObject().put("version", 1).put("hosts", arr).toString(2).toByteArray())
        cache = list
    }

    private fun read(): List<Host> {
        if (!file.exists()) return emptyList()
        return try {
            val doc = JSONObject(file.readText())
            if (doc.optInt("version") != 1) return emptyList()
            val arr = doc.getJSONArray("hosts")
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.getJSONObject(i)
                val origin = Origins.origin(o.getString("origin")) ?: return@mapNotNull null
                Host(o.getString("id"), o.getString("name"), origin, o.getString("deviceId"), o.optString("deviceName"),
                    o.optLong("addedAt"), o.optLong("lastOpenedAt"), o.optBoolean("revoked"), o.optString("ca").ifEmpty { null })
            }
        } catch (_: Exception) {
            emptyList()
        }
    }
}
