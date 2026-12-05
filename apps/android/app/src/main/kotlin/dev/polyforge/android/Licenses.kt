package dev.polyforge.android

import org.json.JSONObject

/**
 * 设置 → 开源许可 (plan §2.7.5, S8): the generated lists (assets/licenses: go.json from build-aar.sh's golicenses,
 * maven.json from the Gradle task OpenSourceLicenses) as one sorted list. Go modules carry their license files verbatim;
 * Maven modules carry the POM's license name, Apache-2.0 ones show the bundled Apache 2.0 text.
 */
object Licenses {
    data class Item(val name: String, val version: String, val license: String, val source: String, val text: String)

    fun parse(goJson: String, mavenJson: String, apacheText: String): List<Item> {
        val out = mutableListOf<Item>()
        val go = JSONObject(goJson).getJSONArray("modules")
        for (i in 0 until go.length()) {
            val m = go.getJSONObject(i)
            val files = m.getJSONArray("files")
            val text = (0 until files.length()).joinToString("\n\n") { j ->
                val f = files.getJSONObject(j)
                (if (files.length() > 1) "── ${f.getString("name")} ──\n" else "") + f.getString("text").trimEnd()
            }
            out += Item(m.getString("name"), m.getString("version"), m.getString("license"), "Go", text)
        }
        val mvn = JSONObject(mavenJson).getJSONArray("modules")
        for (i in 0 until mvn.length()) {
            val m = mvn.getJSONObject(i)
            val lic = m.getString("license")
            val text = if (lic == "Apache-2.0") apacheText.trimEnd() else lic + (m.optString("url").takeIf { it.isNotEmpty() }?.let { "\n$it" } ?: "")
            out += Item(m.getString("name"), m.getString("version"), lic, "Maven", text)
        }
        return out.sortedWith(compareBy({ it.name.lowercase() }, { it.version }))
    }
}
