package dev.polyforge.android

/**
 * Redroid build type only (TestHookActivity `pf.preview=<name>`): puts the shell's screens into canned states so
 * every redesigned screen can be screenshotted on Redroid (e2e/shots_and4.py) — Redroid has no camera, no device
 * approval, no key expiry on demand. Only UiModel changes; nothing is stored, no host is contacted.
 */
object Previews {
    val names = listOf(
        "hosts-empty", "hosts", "hosts-ts-login", "hosts-expiry", "hosts-menu",
        "scan", "scan-denied", "scan-nocamera", "scan-error", "scan-hosturl",
        "confirm", "confirm-cleartext", "confirm-error", "manual", "manual-error",
        "ts-login", "ts-approval", "ts-expired", "ts-failed", "web-loading", "web-loading-start", "web-load-timeout", "web-load-fatal",
        "web-reconnecting", "web-error",
        "settings", "settings-keepalive", "settings-phone-app", "licenses",
        "dialog-cleartext", "dialog-revoked", "dialog-remove", "dialog-logout", "gate", "exit-hint",
    )

    private val now = System.currentTimeMillis()
    private fun host(id: String, name: String, origin: String, revoked: Boolean = false) =
        Host(id, name, origin, "0123456789abcdef", "Xiaomi 15", now - 86_400_000, now, revoked)

    private val sample = listOf(
        host("p1", "工作站（公司）", "https://polyforge.tail1a2b3c.ts.net"),
        host("p2", "家里的 NAS", "http://192.168.1.20:30080"),
        host("p3", "测试主机", "https://dev.example.com"),
        host("p4", "旧电脑", "http://10.0.0.8:30080", revoked = true),
    )

    private val connected = TsView(AppSettings.TsMode.EMBEDDED, true, Tailnet.Gate.Ready, "owner@example.com", "example.com",
        "xiaomi-15.tail1a2b3c.ts.net", Tailnet.Expiry.None, "polyforge-xiaomi-15", "", true)

    /** A tailnet open on a slow link, 57 s in: Tailscale and login done, the page downloading (or starting). */
    private fun loading(started: Boolean): PageLoad.View {
        var t = 0L
        val l = PageLoad({ t })
        l.begin(listOf(PageLoad.Step.TAILNET, PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        t += 2_100; l.step(PageLoad.Step.LOGIN)
        t += 600; l.navigation(1); l.bytes(0); l.document(1)
        t += 48_000; l.bytes(780_000)
        t += 6_300; l.bytes(880_000)
        if (started) l.script()
        return l.view()!!
    }

    /** The error state a stalled download or a fatal page start ends in (PageLoad's own sentences). */
    private fun failed(m: UiModel, cfg: PageLoad.Config, fatal: Boolean) {
        var t = 0L
        val l = PageLoad({ t }, cfg)
        l.begin(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        l.navigation(1); l.bytes(0); l.document(1)
        t += 30_000; l.bytes(612_000)
        val o = if (fatal) l.marker(1, PageLoad.Marker(null, "asset-load", "无法加载 https://polyforge.tail1a2b3c.ts.net/app/assets/index-3bpk98iE.js", true, true, false))
            else { t += cfg.stallMs; l.tick() }
        (o as? PageLoad.Outcome.Failed)?.let { m.webErrorTitle = it.title; m.webError = it.message }
    }

    fun apply(m: UiModel, name: String) {
        m.dialog = null; m.notice = null; m.loading = null; m.webError = null; m.webGate = null; m.webBanner = null
        m.reconnecting = false; m.pairBusy = false; m.pairError = null; m.pairGate = null; m.scanError = null; m.scanHostUrl = null
        m.exitHint = false; m.previewViewfinder = false; m.previewCamera = null; m.licenseOpen = null
        m.ts = connected
        m.hosts = sample
        m.status = mapOf("p1" to HostStatus.Online, "p2" to HostStatus.Online, "p3" to HostStatus.Offline("连不上主机（超时）"))
        val link = Origins.PairingLink("https://station.tail1a2b3c.ts.net", "x".repeat(43))
        val clear = Origins.PairingLink("http://192.168.1.30:30080", "x".repeat(43))
        m.screen = Screen.Hosts
        when (name) {
            "hosts-empty" -> { m.hosts = emptyList(); m.ts = TsView(hasNode = false) }
            "hosts" -> Unit
            "hosts-ts-login" -> m.ts = TsView(AppSettings.TsMode.EMBEDDED, true, Tailnet.Gate.NeedsLogin("", false), nodeName = "polyforge-xiaomi-15")
            "hosts-expiry" -> m.ts = connected.copy(expiry = Tailnet.Expiry.Soon(3))
            "hosts-menu" -> m.notice = "已移除 http://10.0.0.8:30080"
            "scan" -> { m.screen = Screen.Scan; m.previewViewfinder = true }
            "scan-denied" -> { m.screen = Screen.Scan; m.previewCamera = "denied" }
            "scan-nocamera" -> { m.screen = Screen.Scan; m.previewCamera = "nocamera" }
            "scan-error" -> { m.screen = Screen.Scan; m.previewViewfinder = true; m.scanError = "这不是 Polyforge 主机的配对二维码。" }
            "scan-hosturl" -> { m.screen = Screen.Scan; m.previewViewfinder = true; m.scanHostUrl = "https://polyforge.tail1a2b3c.ts.net" }
            "confirm" -> m.screen = Screen.Confirm(link)
            "confirm-cleartext" -> m.screen = Screen.Confirm(clear)
            "confirm-error" -> { m.screen = Screen.Confirm(link); m.pairError = HostApi.Failure.PairingInvalid().message }
            "manual" -> m.screen = Screen.Manual
            "manual-error" -> { m.screen = Screen.Manual; m.pairError = HostApi.Failure.WrongKey().message }
            "ts-login" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.webGate = Tailnet.Gate.NeedsLogin("", false) }
            "ts-approval" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.webGate = Tailnet.Gate.NeedsApproval(Tailnet.ADMIN_DEFAULT) }
            "ts-expired" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.webGate = Tailnet.Gate.NeedsLogin("", true) }
            "ts-failed" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.webGate = Tailnet.Gate.Failed("内置 Tailscale 启动失败（network unreachable）。可以在「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。") }
            "web-loading" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.loading = loading(started = false) }
            "web-loading-start" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.loading = loading(started = true) }
            "web-load-timeout" -> { m.screen = Screen.Web; m.webHost = sample[0]; failed(m, PageLoad.Config(), fatal = false) }
            "web-load-fatal" -> { m.screen = Screen.Web; m.webHost = sample[0]; failed(m, PageLoad.Config(), fatal = true) }
            // CONN-BAR: a loaded page shows a recovery in its own connection bar; the shell's own note is on the loading screen.
            "web-reconnecting" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.loading = loading(started = true); m.reconnecting = true }
            "web-error" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.webErrorTitle = "连不上主机"; m.webError = ConnectionWatch.UNREACHABLE }
            "settings" -> { m.screen = Screen.Settings; m.keepAlive = false }
            "settings-keepalive" -> { m.screen = Screen.Settings; m.keepAlive = true; m.notificationsDenied = true }
            "settings-phone-app" -> { m.screen = Screen.Settings; m.ts = connected.copy(mode = AppSettings.TsMode.PHONE_APP) }
            "licenses" -> m.screen = Screen.Licenses
            "dialog-cleartext" -> { m.screen = Screen.Manual; m.dialog = Dialog.Cleartext("http://192.168.1.20:30080", "") }
            "dialog-revoked" -> m.dialog = Dialog.Revoked(sample[3], HostApi.Failure.DeviceInvalid().message)
            "dialog-remove" -> m.dialog = Dialog.Remove(sample[1])
            "dialog-logout" -> { m.screen = Screen.Settings; m.dialog = Dialog.TsLogout }
            "gate" -> m.screen = Screen.Gate(WebViewGate.refusal("110.0.0.0", true, true) ?: "")
            "exit-hint" -> { m.screen = Screen.Web; m.webHost = sample[0]; m.exitHint = true }
        }
    }
}
