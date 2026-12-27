package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class StoresTest {
    @get:Rule val tmp = TemporaryFolder()
    private val cred = DeviceCredential("0123456789abcdef", "C".repeat(43))

    @Test fun credentialRoundTripIsSealed() {
        val dir = tmp.newFolder()
        val s = CredentialStore(dir, SoftwareBox(), "dev.polyforge.android")
        s.save("aa11", cred)
        assertEquals(cred, s.load("aa11"))
        val bytes = File(dir, "cred-aa11.enc").readBytes()
        assertFalse("no plaintext on disk", String(bytes, Charsets.ISO_8859_1).contains("CCCC"))
        assertFalse(String(bytes, Charsets.ISO_8859_1).contains("0123456789abcdef"))
        assertFalse("toString hides the credential", cred.toString().contains("CCCC"))
        assertTrue(dir.list()!!.none { it.endsWith(".tmp") })
    }

    @Test fun aadBindsTheFileToItsHost() {
        val dir = tmp.newFolder()
        val s = CredentialStore(dir, SoftwareBox(), "dev.polyforge.android")
        s.save("aa11", cred)
        File(dir, "cred-aa11.enc").renameTo(File(dir, "cred-bb22.enc"))
        assertNull(s.load("bb22"))
        assertFalse("an unreadable file is deleted", File(dir, "cred-bb22.enc").exists())
        assertNotNull(s.lastError)
    }

    @Test fun lostKeyOrCorruptFileReadsAsAbsent() {
        val dir = tmp.newFolder()
        CredentialStore(dir, SoftwareBox(), "p").save("aa11", cred)
        assertNull("another key (reinstall / restore)", CredentialStore(dir, SoftwareBox(), "p").load("aa11"))
        val s = CredentialStore(dir, SoftwareBox(), "p")
        s.save("cc33", cred)
        File(dir, "cred-cc33.enc").writeBytes(ByteArray(40))
        assertNull(s.load("cc33"))
        s.save("dd44", cred); s.delete("dd44"); assertNull(s.load("dd44"))
    }

    @Test(expected = IllegalArgumentException::class) fun hostIdsCannotEscapeTheDirectory() {
        CredentialStore(tmp.newFolder(), SoftwareBox(), "p").save("../x", cred)
    }

    @Test fun hostStoreKeepsAPinnedCertificateAndForgetsIt() {
        val f = File(tmp.newFolder(), "hosts.json")
        val s = HostStore(f)
        val pem = PinnedCa.pem(TestPki.serverA.leaf)
        val a = s.put(Host(s.newId(), "a", "https://203.0.113.10:8443", "d1", "Pixel", 1, ca = pem))
        val b = s.put(Host(s.newId(), "b", "https://pf.tail1.ts.net", "d2", "Pixel", 2))
        val again = HostStore(f)
        assertEquals(TestPki.serverA.leaf, again.get(a.id)!!.pinnedCa)
        assertNull(again.get(b.id)!!.ca)
        assertNull(again.get(b.id)!!.pinnedCa)
        assertFalse("no key for a host without one", f.readText().substringAfter("pf.tail1.ts.net").contains("\"ca\""))
        again.update(a.id) { it.copy(ca = null) }
        assertNull(HostStore(f).get(a.id)!!.ca)
        assertEquals("still version 1: an older app reads the file and ignores the key", 1, org.json.JSONObject(f.readText()).getInt("version"))
    }

    @Test fun hostStoreReadsAnEntryWithAKeyItDoesNotKnowAndWritesItBackWithout() {
        val f = File(tmp.newFolder(), "hosts.json")
        f.writeText(org.json.JSONObject().put("version", 1).put("hosts", org.json.JSONArray().put(org.json.JSONObject()
            .put("id", "a1").put("name", "a").put("origin", "https://pf.tail1.ts.net").put("deviceId", "d1").put("deviceName", "Pixel")
            .put("addedAt", 1).put("lastOpenedAt", 0).put("revoked", false).put("legacyKey", true))).toString())
        val s = HostStore(f)
        assertEquals("https://pf.tail1.ts.net", s.get("a1")!!.origin)
        s.update("a1") { it.copy(lastOpenedAt = 5) }
        assertFalse(f.readText().contains("\"legacyKey\""))
        assertEquals(5L, HostStore(f).get("a1")!!.lastOpenedAt)
        assertEquals(1, org.json.JSONObject(f.readText()).getInt("version"))
    }

    @Test fun hostStoreKeepsOneEntryPerOrigin() {
        val f = File(tmp.newFolder(), "hosts.json")
        val s = HostStore(f)
        val a = s.put(Host(s.newId(), "a", "http://10.0.0.1:30190", "d1", "Pixel", 1))
        val b = s.put(Host(s.newId(), "b", "http://10.0.0.1:30191", "d2", "Pixel", 2))
        assertEquals(2, s.all().size)
        val a2 = s.put(Host(s.newId(), "a", "http://10.0.0.1:30190", "d3", "Pixel", 3))
        assertEquals("same origin keeps its id", a.id, a2.id)
        assertEquals("d3", HostStore(f).get(a.id)!!.deviceId)
        s.update(b.id) { it.copy(lastOpenedAt = 9) }
        assertEquals(b.id, HostStore(f).lastOpened()!!.id)
        s.update(b.id) { it.copy(revoked = true) }
        assertNull("a revoked host is not reopened at start", HostStore(f).lastOpened())
        assertTrue(HostStore(f).get(b.id)!!.revoked)
        assertTrue(HostStore(f).get(b.id)!!.cleartext)
        s.remove(a.id)
        assertEquals(listOf(b.id), HostStore(f).all().map { it.id })
        assertFalse("no secrets in hosts.json", f.readText().contains("credential"))
    }

    @Test fun aHostKeepsTheNameItWasGivenAndAnEmptyOneIsItsAddress() {
        val f = File(tmp.newFolder(), "hosts.json")
        val s = HostStore(f)
        val a = s.put(Host(s.newId(), "203.0.113.10:8443", "https://203.0.113.10:8443", "d1", "Pixel", 1, 7, ca = PinnedCa.pem(TestPki.serverA.leaf)))
        s.rename(a.id, "  工作站 ")
        assertEquals("only the name changes, and it is on disk", a.copy(name = "工作站"), HostStore(f).get(a.id))
        for (empty in listOf("", "   ")) {
            s.rename(a.id, "工作站")
            s.rename(a.id, empty)
            assertEquals(a, HostStore(f).get(a.id))
        }
        s.update(a.id) { it.copy(revoked = true) }
        s.rename(a.id, "旧电脑")
        assertEquals("a host that removed this phone too", a.copy(name = "旧电脑", revoked = true), HostStore(f).get(a.id))
    }

    @Test fun hostStoreIgnoresAnUnreadableFile() {
        val f = File(tmp.newFolder(), "hosts.json"); f.writeText("{nope")
        assertEquals(emptyList<Host>(), HostStore(f).all())
    }
}
