package dev.polyforge.android

import org.json.JSONObject

/**
 * The phone's alert notifications, pure (JVM tests): the host's `GET /api/alerts` read, which open records to notify
 * and which shown ones recovered, and the mute. A notification's key names its host, Cell and record, so what the
 * notification shade shows is the whole memory: a process restart neither loses nor repeats one.
 */
object AlertWatch {
    data class Alert(val id: String, val kind: String, val subject: String, val detail: String)
    /** One Cell's open records; null when the host could not say (an AIHub before alerts, a failed read). */
    data class Cell(val profile: String, val alerts: List<Alert>?)
    data class Item(val key: String, val title: String, val text: String)
    data class Plan(val post: List<Item>, val recovered: List<String>)

    const val KEY_PREFIX = "alert:"

    fun key(hostId: String, profile: String, id: String) = "$KEY_PREFIX$hostId:$profile:$id"

    fun title(kind: String, subject: String) = when (kind) {
        "machine_lost" -> "主机失联"
        "rate_limit" -> "模型限流"
        else -> "未知告警"
    } + " · " + subject

    /** The answer's cells; null when it is not that shape. */
    fun parse(body: JSONObject): List<Cell>? {
        val cells = body.optJSONArray("cells") ?: return null
        return (0 until cells.length()).map { i ->
            val c = cells.optJSONObject(i) ?: return null
            val profile = c.optString("profile").ifEmpty { return null }
            val list = c.optJSONArray("alerts")
            Cell(profile, list?.let { (0 until it.length()).map { j ->
                val a = it.optJSONObject(j) ?: return null
                Alert(a.optString("id").ifEmpty { return null }, a.optString("kind"), a.optString("subject"), a.optString("detail"))
            } })
        }
    }

    /**
     * What one read of `hostId` changes, given the keys the shade shows: each open record not shown is posted (none
     * while muted: once the mute ends the next read posts what is still open), each shown one a read Cell does not
     * list anymore is posted recovered. A Cell that said nothing, or is not in the answer, keeps what it shows.
     */
    fun plan(hostId: String, hostName: String, cells: List<Cell>, shown: Set<String>, muted: Boolean): Plan {
        val read = cells.filter { it.alerts != null }
        val open = read.flatMap { c -> c.alerts!!.map { a -> Item(key(hostId, c.profile, a.id), title(a.kind, a.subject), "${a.detail}（$hostName · ${c.profile}）") } }
        val openKeys = open.map { it.key }.toSet()
        val readPrefixes = read.map { "$KEY_PREFIX$hostId:${it.profile}:" }
        val recovered = shown.filter { k -> k !in openKeys && readPrefixes.any { k.startsWith(it) } }.sorted()
        return Plan(if (muted) emptyList() else open.filter { it.key !in shown }, recovered)
    }

    /** Off, or muted until a time (the phone's clock). */
    fun muted(on: Boolean, until: Long, now: Long) = !on || now < until
}
