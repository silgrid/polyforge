package dev.polyforge.android

import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.GeneralSecurityException

/** Authenticated encryption with associated data; on the phone an AndroidKeyStore AES-256-GCM key (KeystoreBox). */
interface SecretBox {
    fun seal(aad: ByteArray, plain: ByteArray): ByteArray
    /** Throws GeneralSecurityException when the bytes were not sealed by this key with this AAD. */
    fun open(aad: ByteArray, sealed: ByteArray): ByteArray
}

/** Write-to-temp, fsync, rename: a reader sees the old file or the new one, never half of one. */
object Files {
    fun writeAtomic(file: File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, ".${file.name}.tmp")
        FileOutputStream(tmp).use { out -> out.write(bytes); out.fd.sync() }
        if (!tmp.renameTo(file)) { tmp.delete(); throw java.io.IOException("rename failed: ${file.name}") }
    }
}

/** A paired device's long-lived credential for one host (AH §3.2): never in the WebView, never in a log. */
data class DeviceCredential(val deviceId: String, val credential: String) {
    override fun toString() = "DeviceCredential($deviceId, credential=…)"
}

/**
 * One `cred-<hostId>.enc` per host under noBackupFilesDir (plan §3.3): the credential sealed with `box`, AAD =
 * `<package>:cred:<hostId>`, so a file moved to another host id does not open. A file that no longer opens (key gone
 * after a restore, corrupt) is deleted and reads as absent: the host then needs a new scan.
 */
class CredentialStore(private val dir: File, private val box: SecretBox, private val pkg: String) {
    private val idRe = Regex("^[a-z0-9]{1,32}$")

    @Volatile var lastError: String? = null
        private set

    private fun file(hostId: String): File {
        require(idRe.matches(hostId)) { "bad host id" }
        return File(dir, "cred-$hostId.enc")
    }

    private fun aad(hostId: String) = "$pkg:cred:$hostId".toByteArray()

    @Synchronized
    fun save(hostId: String, cred: DeviceCredential) {
        val plain = JSONObject().put("v", 1).put("deviceId", cred.deviceId).put("credential", cred.credential).toString()
        Files.writeAtomic(file(hostId), box.seal(aad(hostId), plain.toByteArray()))
    }

    @Synchronized
    fun load(hostId: String): DeviceCredential? {
        val f = file(hostId)
        if (!f.exists()) return null
        return try {
            val doc = JSONObject(String(box.open(aad(hostId), f.readBytes())))
            if (doc.optInt("v") != 1) throw GeneralSecurityException("version")
            DeviceCredential(doc.getString("deviceId"), doc.getString("credential"))
        } catch (e: Exception) {
            lastError = "credential of $hostId unreadable (${e.javaClass.simpleName}): deleted"
            f.delete()
            null
        }
    }

    @Synchronized
    fun delete(hostId: String) { file(hostId).delete() }

    fun exists(hostId: String) = file(hostId).exists()
}
