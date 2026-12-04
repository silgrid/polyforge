package dev.polyforge.android

import android.content.Context

/** S0 spike settings (SharedPreferences; nothing secret here). Debug builds only (src/s0). */
class S0Config(ctx: Context) {
    private val p = ctx.getSharedPreferences("s0", Context.MODE_PRIVATE)
    var control: String get() = p.getString("control", "")!!; set(v) = p.edit().putString("control", v.trim()).apply()
    var tailnet: String get() = p.getString("tailnet", "")!!; set(v) = p.edit().putString("tailnet", v.trim()).apply()
    var tailnetHttps: String get() = p.getString("tailnetHttps", "")!!; set(v) = p.edit().putString("tailnetHttps", v.trim()).apply()
    var direct: String get() = p.getString("direct", "")!!; set(v) = p.edit().putString("direct", v.trim()).apply()
    var hostname: String get() = p.getString("hostname", "")!!.ifEmpty { TsNode.defaultHostname() }; set(v) = p.edit().putString("hostname", v.trim()).apply()
    /** extra MagicDNS suffix treated as tailnet (Headscale test domain); *.ts.net and 100.64/10 always are. */
    var tailnetSuffix: String get() = p.getString("tailnetSuffix", "")!!; set(v) = p.edit().putString("tailnetSuffix", v.trim()).apply()
    var bgCloseSec: Int get() = p.getInt("bgCloseSec", 60); set(v) = p.edit().putInt("bgCloseSec", v).apply()

    fun tailnetTargets(): List<Targets.Target> = listOf(tailnet, tailnetHttps).mapNotNull { Targets.parse(it) }
}
