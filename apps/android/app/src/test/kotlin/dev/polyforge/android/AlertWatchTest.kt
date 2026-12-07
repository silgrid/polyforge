package dev.polyforge.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** AlertWatch: the host's GET /api/alerts read, what to notify and what recovered, and the mute. */
class AlertWatchTest {
    private val body = JSONObject("""{"cells":[
        {"profile":"team","alerts":[{"id":"alr_1","kind":"machine_lost","subject":"m-b","detail":"最后心跳在 12 分钟前","openedAt":"2026-12-07T08:00:00Z"},
                                   {"id":"alr_2","kind":"rate_limit","subject":"pi/glm-5.3","detail":"2 个作业在限流退避","openedAt":"2026-12-07T08:01:00Z"}]},
        {"profile":"old","unsupported":true},
        {"profile":"down","error":"无法读取告警。"}]}""")

    @Test fun parsesEachCellsRecordsOrNoneKnown() {
        val cells = AlertWatch.parse(body)!!
        assertEquals(listOf("team", "old", "down"), cells.map { it.profile })
        assertEquals(listOf("alr_1", "alr_2"), cells[0].alerts!!.map { it.id })
        assertEquals("machine_lost", cells[0].alerts!![0].kind)
        assertNull("an AIHub before alerts says nothing of its records", cells[1].alerts)
        assertNull(cells[2].alerts)
        assertNull("another shape is unreadable", AlertWatch.parse(JSONObject("""{"cells":[{"alerts":[]}]}""")))
        assertNull(AlertWatch.parse(JSONObject("""{"rows":[]}""")))
    }

    @Test fun anOpenRecordNotShownIsNotifiedAndOneShownStaysQuiet() {
        val cells = AlertWatch.parse(body)!!
        val first = AlertWatch.plan("h1", "家里", cells, shown = emptySet(), muted = false)
        assertEquals(listOf("alert:h1:team:alr_1", "alert:h1:team:alr_2"), first.post.map { it.key })
        assertEquals("主机失联 · m-b", first.post[0].title)
        assertEquals("最后心跳在 12 分钟前（家里 · team）", first.post[0].text)
        assertEquals("模型限流 · pi/glm-5.3", first.post[1].title)
        assertTrue(first.recovered.isEmpty())
        val again = AlertWatch.plan("h1", "家里", cells, shown = first.post.map { it.key }.toSet(), muted = false)
        assertTrue(again.post.isEmpty() && again.recovered.isEmpty())
    }

    @Test fun aShownRecordGoneFromAReadCellRecoveredButNotFromACellThatSaidNothing() {
        val shown = setOf("alert:h1:team:alr_0", "alert:h1:down:alr_9", "alert:h1:gone:alr_8", "alert:h2:team:alr_0")
        val p = AlertWatch.plan("h1", "家里", AlertWatch.parse(body)!!, shown, muted = false)
        assertEquals("only the read Cell's record that is no longer open", listOf("alert:h1:team:alr_0"), p.recovered)
    }

    @Test fun mutedPostsNothingNewButStillRecovers() {
        val p = AlertWatch.plan("h1", "家里", AlertWatch.parse(body)!!, setOf("alert:h1:team:alr_0"), muted = true)
        assertTrue(p.post.isEmpty())
        assertEquals(listOf("alert:h1:team:alr_0"), p.recovered)
    }

    @Test fun theMuteIsOffOrUntilATime() {
        assertFalse(AlertWatch.muted(on = true, until = 0, now = 1000))
        assertTrue(AlertWatch.muted(on = true, until = 5000, now = 1000))
        assertFalse(AlertWatch.muted(on = true, until = 1000, now = 1000))
        assertTrue(AlertWatch.muted(on = false, until = 0, now = 1000))
        assertEquals("未知告警 · x", AlertWatch.title("cost", "x"))
    }
}
