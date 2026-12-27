package dev.polyforge.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** AlertPoller against FakeHost with the real DeviceAuth: posts, recoveries, an ended login, the mute, a host away. */
class AlertPollerTest {
    @get:Rule val tmp = TemporaryFolder()

    private class FakeShade : AlertPoller.Shade {
        val shownKeys = linkedSetOf<String>()
        val events = mutableListOf<String>()
        override fun shown() = shownKeys.toSet()
        override fun post(item: AlertWatch.Item) { shownKeys += item.key; events += "post ${item.key} ${item.title}" }
        override fun recover(key: String) { shownKeys -= key; events += "recover $key" }
    }

    private fun alerts(vararg ids: String) = JSONObject().put("cells", org.json.JSONArray().put(JSONObject().put("profile", "team").put("alerts",
        org.json.JSONArray(ids.map { JSONObject().put("id", it).put("kind", "machine_lost").put("subject", "m-$it").put("detail", "d") })))).toString()

    @Test fun postsRecoversAndLogsInAgainAfterAnEndedLogin() = runBlocking {
        FakeHost().use { h ->
            val dir = tmp.newFolder()
            val hosts = HostStore(File(dir, "hosts.json"))
            val auth = DeviceAuth(hosts, CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7", io = Dispatchers.IO, now = { 1000 })
            val host = (auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!) as DeviceAuth.Paired.Ok).host
            val shade = FakeShade()
            var muted = false
            val poller = AlertPoller({ hosts.all() }, { id, fresh -> auth.cookie(id, fresh) }, { hh, c -> HostApi(hh.origin).alerts(c) }, shade, { muted })

            h.alerts = JSONObject(alerts("alr_1"))
            poller.look()
            assertEquals(listOf("post alert:${host.id}:team:alr_1 主机失联 · m-alr_1"), shade.events)
            poller.look()
            assertEquals("shown already: quiet", 1, shade.events.size)

            // the host ended the login (a restart, another login elsewhere): one fresh login, then the read
            h.sessions.clear()
            h.alerts = JSONObject(alerts("alr_2"))
            poller.look()
            assertEquals(listOf("post alert:${host.id}:team:alr_2 主机失联 · m-alr_2", "recover alert:${host.id}:team:alr_1"), shade.events.drop(1))
            assertEquals(1, h.seen.count { it.path == "/api/devices/login" })

            muted = true
            h.alerts = JSONObject(alerts("alr_3"))
            poller.look()
            assertEquals("muted: nothing new, the gone one recovers", listOf("recover alert:${host.id}:team:alr_2"), shade.events.drop(3))
            muted = false
            poller.look()
            assertEquals("the mute over: what is still open is posted", "post alert:${host.id}:team:alr_3 主机失联 · m-alr_3", shade.events.last())

            h.alerts = null
            poller.look()
            assertTrue("a host before alerts changes nothing", shade.shownKeys == setOf("alert:${host.id}:team:alr_3"))
        }
    }

    @Test fun aHostAwayOrRevokedChangesNothing() = runBlocking {
        val dir = tmp.newFolder()
        val hosts = HostStore(File(dir, "hosts.json"))
        val auth = DeviceAuth(hosts, CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7", io = Dispatchers.IO, now = { 1000 })
        val h = FakeHost()
        val host = (auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!) as DeviceAuth.Paired.Ok).host
        h.close()
        val shade = FakeShade().apply { shownKeys += "alert:${host.id}:team:alr_1" }
        val poller = AlertPoller({ hosts.all() }, { id, fresh -> auth.cookie(id, fresh) }, { hh, c -> HostApi(hh.origin, timeoutMs = 2000).alerts(c) }, shade, { false })
        poller.look()
        assertEquals(emptyList<String>(), shade.events)
        hosts.update(host.id) { it.copy(revoked = true) }
        var asked = 0
        AlertPoller({ hosts.all() }, { _, _ -> asked++; null }, { _, _ -> throw AssertionError() }, shade, { false }).look()
        assertEquals("a revoked host is not read", 0, asked)
    }

    @Test fun mutedWithNothingShownReadsNoHost() = runBlocking {
        val host = Host("aaaaaaaaaaaaaaaa", "office", "http://10.0.0.7:30190", "d", "p", addedAt = 1)
        val shade = FakeShade()
        var reads = 0
        val poller = AlertPoller({ listOf(host) }, { _, _ -> "c" },
            { _, _ -> reads++; HostApi.Result.Ok(listOf(AlertWatch.Cell("team", emptyList()))) }, shade, { true })
        poller.look()
        assertEquals("nothing to post, nothing to take away", 0, reads)
        shade.shownKeys += "alert:${host.id}:team:alr_1"
        poller.look()
        assertEquals("an alert still shown is read", 1, reads)
        assertEquals(listOf("recover alert:${host.id}:team:alr_1"), shade.events)
    }
}
