package dev.polyforge.android

import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/** KeystoreBox's format (IV ‖ AES-256-GCM ciphertext+tag) with a software key, for JVM tests. */
class SoftwareBox : SecretBox {
    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    override fun seal(aad: ByteArray, plain: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding"); c.init(Cipher.ENCRYPT_MODE, key); c.updateAAD(aad)
        return c.iv + c.doFinal(plain)
    }
    override fun open(aad: ByteArray, sealed: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding"); c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, 12)); c.updateAAD(aad)
        return c.doFinal(sealed, 12, sealed.size - 12)
    }
}

/** CookieJar that records what DeviceAuth stored, in order. */
class RecordingJar : CookieJar {
    val events = java.util.Collections.synchronizedList(mutableListOf<String>())
    override suspend fun put(origin: String, setCookie: String) { events.add("put $origin ${setCookie.substringBefore(';')}") }
    override suspend fun clear(origin: String) { events.add("clear $origin") }
}
