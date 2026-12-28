package dev.polyforge.android

import org.json.JSONArray
import org.json.JSONObject

/** The page's host switcher (the bridge's listHosts / switchHost), pure for the JVM tests; MainActivity runs it. */
object HostSwitch {
    /**
     * `status` is the host list's last probe, 'unchecked' when there was none since the app started; the page's own host is
     * 'online' then: its page loaded.
     */
    fun list(hosts: List<Host>, status: Map<String, HostStatus>, current: String?): JSONArray {
        val out = JSONArray()
        for (h in hosts) {
            val o = JSONObject().put("id", h.id).put("name", h.name).put("origin", h.origin).put("current", h.id == current)
            when (val s = if (h.revoked) null else status[h.id]) {
                null -> o.put("status", if (h.revoked) "revoked" else if (h.id == current) "online" else "unchecked")
                HostStatus.Checking -> o.put("status", "checking")
                HostStatus.Online -> o.put("status", "online")
                is HostStatus.Offline -> o.put("status", "offline").put("detail", s.why)
                is HostStatus.Refused -> o.put("status", "refused").put("detail", s.why)
            }
            out.put(o)
        }
        return out
    }

    /** `holds`: the host's own login is still in the WebView (DeviceAuth.holds), so it shows without a request. */
    sealed class Plan {
        object Current : Plan()
        data class Refuse(val code: String, val message: String) : Plan() {
            fun json(): JSONObject = failure(code, message)
        }
        data class Show(val host: Host) : Plan()
        data class Login(val host: Host) : Plan()
    }

    fun plan(id: String, hosts: List<Host>, current: String?, holds: (Host) -> Boolean = { false }): Plan {
        val host = hosts.firstOrNull { it.id == id } ?: return Plan.Refuse("not-found", NOT_FOUND)
        if (host.id == current) return Plan.Current
        if (host.revoked) return Plan.Refuse("revoked", HostApi.Failure.DeviceInvalid().message)
        return if (holds(host)) Plan.Show(host) else Plan.Login(host)
    }

    fun code(f: HostApi.Failure): String = when (f) {
        is HostApi.Failure.Unreachable -> "unreachable"
        is HostApi.Failure.Refused -> "refused"
        else -> "failed"
    }

    fun failure(code: String, message: String): JSONObject = JSONObject().put("ok", false).put("code", code).put("message", message)
    fun ok(): JSONObject = JSONObject().put("ok", true)

    const val NOT_FOUND = "这台主机已不在 App 的主机列表里。"
}
