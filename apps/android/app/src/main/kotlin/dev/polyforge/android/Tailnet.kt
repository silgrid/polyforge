package dev.polyforge.android

import java.time.Instant

object Tailnet {
    const val ADMIN_DEFAULT = "https://login.tailscale.com/admin/machines"
    const val EXPIRY_WARN_MS = 7L * 24 * 3600 * 1000

    fun carries(mode: AppSettings.TsMode, origin: String): Boolean = mode == AppSettings.TsMode.EMBEDDED && Origins.isTailnet(origin)

    data class ProxyPlan(val proxy: String, val hosts: List<String>, val allowlist: String)

    fun proxyPlan(proxyAddr: String, origins: List<String>): ProxyPlan? {
        if (proxyAddr.isEmpty()) return null
        val ts = origins.filter { Origins.isTailnet(it) }.mapNotNull { Targets.parse(it) }.distinct()
        if (ts.isEmpty()) return null
        return ProxyPlan(proxyAddr, ts.map { it.host }.distinct().sorted(), Targets.allowlist(ts.sortedBy { it.hostPort }))
    }

    fun adminUrl(control: String): String = if (control.isBlank()) ADMIN_DEFAULT else control.trim().trimEnd('/') + "/admin"

    sealed class Expiry {
        object None : Expiry()
        data class Soon(val days: Int) : Expiry()
        object Expired : Expiry()
    }

    fun expiry(nowMs: Long, keyExpiry: String?): Expiry {
        if (keyExpiry.isNullOrBlank()) return Expiry.None
        val at = try { Instant.parse(keyExpiry).toEpochMilli() } catch (_: Exception) { return Expiry.None }
        val left = at - nowMs
        return when {
            left <= 0 -> Expiry.Expired
            left <= EXPIRY_WARN_MS -> Expiry.Soon(((left + 86_399_999) / 86_400_000).toInt())
            else -> Expiry.None
        }
    }

    fun expiryText(e: Expiry): String? = when (e) {
        Expiry.None -> null
        is Expiry.Soon -> "内置 Tailscale 的登录将在 ${e.days} 天后到期。到期后需要重新登录；也可以在 Tailscale 管理台给这台手机关闭密钥到期。"
        Expiry.Expired -> "内置 Tailscale 的登录已到期，请重新登录 Tailscale。"
    }

    sealed class Gate {
        object Ready : Gate()
        object Starting : Gate()
        data class NeedsLogin(val url: String, val expired: Boolean) : Gate()
        data class NeedsApproval(val adminUrl: String) : Gate()
        data class Failed(val message: String) : Gate()
    }

    fun gate(started: Boolean, state: String, authUrl: String, keyExpired: Boolean, startError: String?, control: String): Gate = when {
        startError != null && !started -> Gate.Failed("内置 Tailscale 启动失败（$startError）。可以在「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。")
        state == "Running" -> Gate.Ready
        state == "NeedsLogin" -> Gate.NeedsLogin(authUrl, keyExpired)
        state == "NeedsMachineAuth" -> Gate.NeedsApproval(adminUrl(control))
        else -> Gate.Starting
    }

    fun gateText(g: Gate): String = when (g) {
        Gate.Ready -> "已连接"
        Gate.Starting -> "正在连接 Tailscale…"
        is Gate.NeedsLogin -> if (g.expired) "内置 Tailscale 的登录已到期，请重新登录。" else
            "需要登录 Tailscale：请用与主机相同的 Tailscale 账号登录。"
        is Gate.NeedsApproval -> "等待管理员批准：这个 tailnet 开启了设备审批，请在 Tailscale 管理台批准这台手机。"
        is Gate.Failed -> g.message
    }

    fun gateDetail(g: Gate): String = when (g) {
        Gate.Ready -> "已连接"
        Gate.Starting -> "稍等片刻。"
        is Gate.NeedsLogin -> if (g.expired) "重新登录后，ts.net 主机就能继续使用。" else "请用与主机相同的 Tailscale 账号登录。"
        is Gate.NeedsApproval -> "这个 tailnet 开启了设备审批，请在 Tailscale 管理台批准这台手机。批准后会自动继续。"
        is Gate.Failed -> g.message
    }

    fun d2Hint(hostSays: String, loginName: String?): String {
        val who = if (loginName.isNullOrBlank()) "" else "App 内置 Tailscale 当前登录的账号是 $loginName。"
        val base = hostSays.ifBlank { "主机拒绝了这台手机的 Tailscale 账号。" }
        return "$base\n\n${who}请在「设置 → Tailscale」退出登录，再用与主机相同的 Tailscale 账号登录；或在主机「设置 → 主机 → 对外访问」放宽为 tailnet 所有成员。"
    }

    fun nodeName(input: String?, model: String?): String {
        fun clean(s: String) = s.lowercase().replace(Regex("[^a-z0-9-]+"), "-").replace(Regex("-+"), "-").trim('-').take(63).trimEnd('-')
        val typed = clean(input.orEmpty())
        if (typed.isNotEmpty()) return typed
        return clean("polyforge-" + (model ?: "android")).ifEmpty { "polyforge-android" }
    }
}
