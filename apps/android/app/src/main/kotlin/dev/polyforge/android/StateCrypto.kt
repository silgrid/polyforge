package dev.polyforge.android

import java.io.File
import java.util.Base64

/**
 * The tsnet state, one sealed file per key (`s-<base64url(id)>.enc`), AAD = package + key id. A value that fails to decrypt
 * (key lost, file corrupt, file moved to another key) is deleted and reads as absent, so the node falls back to a fresh
 * login instead of failing.
 */
class StateCrypto(private val dir: File, private val box: SecretBox, private val pkg: String) {
    init { dir.mkdirs() }

    @Volatile var lastError: String? = null
        private set

    private fun file(id: String) = File(dir, "s-" + Base64.getUrlEncoder().withoutPadding().encodeToString(id.toByteArray()) + ".enc")

    private fun aad(id: String) = "$pkg:$id".toByteArray()

    @Synchronized
    fun read(id: String): ByteArray {
        val f = file(id)
        if (!f.exists()) return ByteArray(0)
        return try {
            box.open(aad(id), f.readBytes())
        } catch (e: Exception) {
            lastError = "decrypt ${e.javaClass.simpleName}"
            f.delete()
            ByteArray(0)
        }
    }

    /** An empty value deletes the key: tailscale writes nil to drop a profile, e.g. on logout. */
    @Synchronized
    fun write(id: String, data: ByteArray) {
        if (data.isEmpty()) { file(id).delete(); return }
        Files.writeAtomic(file(id), box.seal(aad(id), data))
    }

    fun count(): Int = dir.listFiles()?.count { it.name.endsWith(".enc") } ?: 0

    @Synchronized
    fun clear() {
        dir.listFiles()?.forEach { it.delete() }
    }
}
