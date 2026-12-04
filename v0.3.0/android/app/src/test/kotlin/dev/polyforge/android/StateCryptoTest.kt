package dev.polyforge.android

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The tsnet state store (plan §2.7.3): sealed per key with AAD, nothing in clear, unreadable → absent (fresh login). */
class StateCryptoTest {
    @get:Rule val tmp = TemporaryFolder()
    private val box = SoftwareBox()
    private val secret = """{"PrivateNodeKey":"privkey:0123456789abcdef","Config":{"ControlURL":"https://controlplane.tailscale.com"}}""".toByteArray()

    private fun store(dir: File = tmp.root.resolve("tsstate")) = StateCrypto(dir, box, "dev.polyforge.android")

    @Test fun roundTripAndNothingInClear() {
        val s = store()
        s.write("profile-4a1b", secret)
        s.write("_machinekey", "privkey:feedface".toByteArray())
        assertArrayEquals(secret, s.read("profile-4a1b"))
        assertEquals(2, s.count())
        for (f in tmp.root.resolve("tsstate").listFiles()!!) {
            val raw = String(f.readBytes(), Charsets.ISO_8859_1)
            assertFalse("${f.name} holds plaintext", raw.contains("privkey") || raw.contains("ControlURL"))
            assertTrue("S0 file names kept", Regex("^s-[A-Za-z0-9_-]+\\.enc$").matches(f.name))
        }
        assertNotNull(tmp.root.resolve("tsstate/s-X21hY2hpbmVrZXk.enc").takeIf { it.exists() }) // base64url("_machinekey")
        assertEquals(0, s.read("absent").size)
    }

    @Test fun aFileMovedToAnotherKeyDoesNotOpenAndIsDropped() {
        val s = store()
        s.write("profile-a", secret)
        val dir = tmp.root.resolve("tsstate")
        val a = dir.listFiles()!!.single()
        a.copyTo(File(dir, "s-cHJvZmlsZS1i.enc")) // base64url("profile-b")
        assertEquals("AAD binds the key id", 0, s.read("profile-b").size)
        assertFalse(File(dir, "s-cHJvZmlsZS1i.enc").exists())
        assertTrue(s.lastError!!.startsWith("decrypt"))
        assertArrayEquals(secret, s.read("profile-a"))
    }

    @Test fun anotherKeystoreKeyOrCorruptionMeansFreshLogin() {
        store().write("_machinekey", secret)
        val other = StateCrypto(tmp.root.resolve("tsstate"), SoftwareBox(), "dev.polyforge.android")
        assertEquals("key lost (reinstall/restore): reads as absent", 0, other.read("_machinekey").size)
        assertEquals(0, other.count())
        val s = store()
        s.write("x", secret)
        val f = tmp.root.resolve("tsstate").listFiles()!!.single()
        f.writeBytes(f.readBytes().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() })
        assertEquals(0, s.read("x").size)
    }

    /** Logout: tailscale drops the old profile by writing an empty value (null over gomobile). */
    @Test fun anEmptyValueDeletesTheKey() {
        val s = store()
        s.write("profile-a", secret)
        s.write("profile-a", ByteArray(0))
        assertEquals(0, s.count())
        assertEquals(0, s.read("profile-a").size)
    }

    @Test fun clearDropsEverything() {
        val s = store()
        s.write("a", secret); s.write("b", secret)
        s.clear()
        assertEquals(0, s.count())
    }
}
