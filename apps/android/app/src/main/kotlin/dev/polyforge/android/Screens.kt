package dev.polyforge.android

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.util.Locale

/** What the shell shows; the WebView lives under every screen and is visible on Web only. */
sealed class Screen {
    object Hosts : Screen()
    object Scan : Screen()
    data class Confirm(val link: Origins.PairingLink) : Screen()
    object Manual : Screen()
    object Settings : Screen()
    object Web : Screen()
    object Licenses : Screen()
    data class Gate(val message: String) : Screen()
}

/** The embedded node as the screens show it (no secret; the login link stays in TsNode). */
data class TsView(
    val mode: AppSettings.TsMode = AppSettings.TsMode.EMBEDDED,
    val started: Boolean = false,
    val gate: Tailnet.Gate = Tailnet.Gate.Starting,
    val loginName: String? = null,
    val tailnet: String? = null,
    val dnsName: String? = null,
    val expiry: Tailnet.Expiry = Tailnet.Expiry.None,
    val nodeName: String = "",
    val control: String = "",
    /** A node identity is stored (logged in once): the node name cannot be changed here. */
    val hasNode: Boolean = false,
)

sealed class HostStatus(val label: String) {
    object Checking : HostStatus("检查中…")
    object Online : HostStatus("在线")
    class Offline(val why: String) : HostStatus("离线")
    class Refused(val why: String) : HostStatus("被拒绝")
}

sealed class Dialog {
    data class Revoked(val host: Host, val message: String) : Dialog()
    data class Cleartext(val origin: String, val key: String) : Dialog()
    /** 「⋯ › 改名…」: the user's own name for the host. */
    data class Rename(val host: Host) : Dialog()
    data class Remove(val host: Host) : Dialog()
    /** 设置 → 主机证书 → 「移除信任」: the host's pinned certificate (PinnedCa) goes, the host stays. */
    data class ForgetTrust(val host: Host) : Dialog()
    object TsLogout : Dialog()
}

/** Compose state of the shell (MainActivity owns it; configChanges keep the activity, so no ViewModel). */
class UiModel {
    var screen by mutableStateOf<Screen>(Screen.Hosts)
    var hosts by mutableStateOf<List<Host>>(emptyList())
    var status by mutableStateOf<Map<String, HostStatus>>(emptyMap())
    var notice by mutableStateOf<String?>(null)
    var dialog by mutableStateOf<Dialog?>(null)
    /** Web screen: the host being opened or shown, and what covers the page. */
    var webHost by mutableStateOf<Host?>(null)
    /** ANDLOAD: the native loading screen from the tap to the page's first screen (PageLoad's view), null when none. */
    var loading by mutableStateOf<PageLoad.View?>(null)
    var webError by mutableStateOf<String?>(null)
    var webErrorTitle by mutableStateOf("主机页面打不开")
    var webBanner by mutableStateOf<String?>(null)
    /**
     * AND4: a recovery runs (ConnectionWatch). The loading screen says so; a loaded page shows it in its own
     * connection bar (CONN-BAR: MainActivity reports it through the bridge), the shell draws no bar over it.
     */
    var reconnecting by mutableStateOf(false)
    /** Confirm / Manual screens: a pairing in flight, or why it failed. */
    var pairBusy by mutableStateOf(false)
    var pairError by mutableStateOf<String?>(null)
    var scanError by mutableStateOf<String?>(null)
    /** The scanned code was the host's own address (owner 2026-12-03): a hint, not an error. */
    var scanHostUrl by mutableStateOf<String?>(null)
    var themeSource by mutableStateOf("system")
    /** The page's canvas with it (setThemeSource, opaque ARGB): behind the system bars while the page shows; null when none. */
    var pageCanvas by mutableStateOf<Int?>(null)
    /** What pads the WebView's bottom: less for a page that makes room itself (onBottomInset and onKeyboard, PageEdge). */
    var webBottom by mutableStateOf(WebBottom.ALL)
    /** One host, the page had nothing to close: 「再按一次返回键回到桌面」 with a way to the host list. */
    var exitHint by mutableStateOf(false)
    /** M-BRIDGE: a file saved into 「下载」 (with 「打开」), or why a save the page did not start failed; about 8 s. */
    var savedHint by mutableStateOf<SavedHint?>(null)
    /** The embedded node; what the Web screen / the pairing waits for (login, approval), a logout in flight. */
    var ts by mutableStateOf(TsView())
    var webGate by mutableStateOf<Tailnet.Gate?>(null)
    var pairGate by mutableStateOf<Tailnet.Gate?>(null)
    var tsBusy by mutableStateOf(false)
    var licenses by mutableStateOf<List<Licenses.Item>?>(null)
    var licenseOpen by mutableStateOf<Licenses.Item?>(null)
    /** 设置 → 后台 (AND4). */
    var bgMinutes by mutableStateOf(BackgroundPolicy.DEFAULT_MINUTES)
    var keepAlive by mutableStateOf(false)
    var notificationsDenied by mutableStateOf(false)
    /** 设置 → 告警通知. */
    var alertsOn by mutableStateOf(true)
    var alertsMuteUntil by mutableStateOf(0L)
    /** Debug previews (screenshots): the scanner's frame over an empty camera area. */
    var previewViewfinder by mutableStateOf(false)
    /** Debug previews: "denied", "denied-forever", "nocamera", "failed" instead of the real camera state. */
    var previewCamera by mutableStateOf<String?>(null)
}

interface Actions {
    fun open(host: Host)
    fun scan()
    fun manual()
    fun settings()
    fun hosts()
    fun askRename(host: Host)
    /** Gives the host the name the user typed; an empty one goes back to its address. */
    fun rename(host: Host, name: String)
    fun askRemove(host: Host)
    /** 「⋯ › 刷新状态」: look at that host again now (ANDSTATUS). */
    fun refreshStatus(host: Host)
    fun remove(host: Host)
    fun askForgetTrust(host: Host)
    fun forgetTrust(host: Host)
    fun scanned(text: String)
    fun pickImage()
    fun confirmPair(link: Origins.PairingLink)
    fun submitManual(address: String, key: String)
    fun cleartextAccepted(origin: String, key: String)
    fun retryWeb()
    fun dismissDialog()
    fun openS0()
    fun openWebViewUpdate()
    fun tsLogin()
    fun tsAdmin()
    fun tsLogout()
    fun tsLogoutConfirmed()
    fun setTsMode(mode: AppSettings.TsMode)
    fun setNodeName(name: String)
    fun setControl(url: String)
    fun setKeepAlive(on: Boolean)
    fun setBgMinutes(minutes: Int)
    /** 设置 → 告警通知: on or off. */
    fun setAlerts(on: Boolean)
    /** 静音 `minutes` from now; 0 ends the mute. */
    fun muteAlerts(minutes: Int)
    /** The notification permission (Android 13+), asked from the alerts row. */
    fun allowNotifications()
    fun copyDiagnostics()
    fun licenses()
    /** M-BRIDGE: 「打开」 on the saved hint (ACTION_VIEW of the file). */
    fun openSaved()
}

/** The saved hint's line; `uri` (with `mime`) when 「打开」 opens a file, `serial` restarts its 8 s. */
data class SavedHint(val text: String, val uri: android.net.Uri? = null, val mime: String = "", val serial: Long = System.nanoTime())

/** Under the manual pairing's key field: where the key shows on the host's page (its 设置 › 主机 › 此主机). */
const val HOST_KEY_WHERE = "主机密钥在电脑上主机页「设置 › 主机 › 此主机」里。也可以改用扫码，更省事。"
const val CLEARTEXT_WARNING = "明文连接：主机密钥、设备凭据和登录 Cookie 在网络上可被看到，只在可信网络使用。"
const val PINNED_CA_NOTE = "这些主机用它们自己签发的 HTTPS 证书（直连地址）。配对时已按二维码里的指纹核对，只对各自的主机信任，其他地址不受影响。"

/** The pairing screen's line for a QR code with a certificate pin (PinnedCa). */
fun pinnedNotice(pin: String) = "这台主机用它自己签发的 HTTPS 证书。添加时会核对二维码里的证书指纹（" +
    (PinnedCa.displayPin(pin)?.let(::shortFingerprint) ?: "?") + "），只对这台主机信任。"

/** The first 8 bytes of a fingerprint and an ellipsis: enough to compare with the host's settings page at a glance. */
fun shortFingerprint(display: String) = display.split(':').take(8).joinToString(":") + "…"

const val HOST_URL_HINT = "这是主机网址。请在主机页「对外访问 → 手机」里点「添加手机」生成配对码"

/** How a host is reached, as its card says it. */
fun connectionMode(origin: String, mode: AppSettings.TsMode): String = when {
    Origins.isTailnet(origin) && mode == AppSettings.TsMode.EMBEDDED -> "内置 Tailscale"
    Origins.isTailnet(origin) -> "Tailscale App"
    origin.startsWith("https://") -> "直连 · HTTPS"
    else -> "直连"
}

// ================================================================ host list

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun HostsScreen(m: UiModel, a: Actions) {
    val p = LocalPf.current
    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("Polyforge") { PfBarAction(Symbols.Settings, "设置", a::settings) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(PfSpace.page), verticalArrangement = Arrangement.spacedBy(PfSpace.block)) {
            if (m.ts.mode == AppSettings.TsMode.EMBEDDED) item("ts") { TsCard(m, a) }
            m.notice?.let { n -> item("notice") { Notice(n, Tone.Blue, Symbols.CheckCircle, action = { PfLink("知道了", { m.notice = null }) }) } }
            if (m.hosts.isEmpty()) {
                item("empty") {
                    Box(Modifier.fillMaxWidth().padding(top = 40.dp)) {
                        CenterState(Symbols.QrCodeScanner, "还没有主机",
                            "在电脑上打开主机页「设置 → 对外访问 → 手机」，点「添加手机」，再用下方「扫码添加」扫描二维码。", Tone.Blue)
                    }
                }
            } else {
                item("label") { Text("主机", style = MaterialTheme.typography.labelMedium, color = p.muted, modifier = Modifier.padding(start = 4.dp, top = 4.dp)) }
                items(m.hosts, key = { it.id }) { h -> HostCard(h, m, a) }
            }
        }
        Row(Modifier.fillMaxWidth().background(p.canvas).padding(PfSpace.page), horizontalArrangement = Arrangement.spacedBy(PfSpace.block)) {
            PfPrimary("扫码添加", a::scan, Modifier.weight(1f), Symbols.QrCodeScanner)
            PfSecondary("手动填写", a::manual, Modifier.weight(1f), Symbols.Keyboard)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HostCard(h: Host, m: UiModel, a: Actions) {
    val p = LocalPf.current
    var menu by remember { mutableStateOf(false) }
    Surface(shape = PfShapes.card, color = p.surface, border = androidx.compose.foundation.BorderStroke(1.dp, p.line), modifier = Modifier.fillMaxWidth()) {
        Box {
            Row(Modifier.fillMaxWidth().combinedClickable(onClick = { a.open(h) }, onLongClick = { menu = true })
                .semantics { contentDescription = "host-${h.origin}" }.padding(start = PfSpace.page, top = 14.dp, bottom = 14.dp, end = 4.dp),
                verticalAlignment = Alignment.Top) {
                Box(Modifier.size(40.dp).background(if (h.revoked) p.redBg else p.sub, PfShapes.card), contentAlignment = Alignment.Center) {
                    PfIcon(Symbols.Dns, if (h.revoked) p.red else p.dim, 22.dp)
                }
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(h.name, style = MaterialTheme.typography.titleMedium, color = p.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(Origins.displayName(h.origin), style = PfType.mono, color = p.muted, maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Tag(connectionMode(h.origin, m.ts.mode), if (Origins.isTailnet(h.origin)) Tone.Blue else Tone.Neutral)
                        if (h.cleartext) Tag("明文", Tone.Amber, Symbols.NoEncryption)
                        if (h.revoked) Tag("已被移除", Tone.Red)
                    }
                    val (dot, line) = if (h.revoked) p.red to "此设备已被主机移除，请重新扫码" else when (val s = m.status[h.id]) {
                        HostStatus.Online -> p.green to "在线"
                        is HostStatus.Offline -> p.red to "离线 · ${s.why.substringBefore("。")}"
                        is HostStatus.Refused -> p.red to "被拒绝 · ${s.why.substringBefore("。")}"
                        HostStatus.Checking -> p.muted to "检查中…"
                        null -> p.muted to ""
                    }
                    if (line.isNotEmpty()) Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp)) {
                        StatusDot(dot); Spacer(Modifier.width(6.dp))
                        Text(line, style = MaterialTheme.typography.bodySmall, color = p.muted, maxLines = 2)
                    }
                }
                IconButton(onClick = { menu = true }, modifier = Modifier.semantics { contentDescription = "更多：${h.name}" }) { PfIcon(Symbols.MoreVert, p.muted, 22.dp) }
            }
            Box(Modifier.align(Alignment.TopEnd)) {
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, containerColor = p.surface) {
                    if (!h.revoked) DropdownMenuItem(text = { Text("刷新状态", color = p.text) }, leadingIcon = { PfIcon(Symbols.Refresh, p.muted) },
                        onClick = { menu = false; a.refreshStatus(h) })
                    DropdownMenuItem(text = { Text("改名…", color = p.text) }, leadingIcon = { PfIcon(Symbols.Edit, p.muted) },
                        onClick = { menu = false; a.askRename(h) })
                    DropdownMenuItem(text = { Text("移除此主机", color = p.red) }, leadingIcon = { PfIcon(Symbols.Delete, p.red) },
                        onClick = { menu = false; a.askRemove(h) })
                }
            }
        }
    }
}

/** 「内置 Tailscale」 (plan §2.7.5: the product name is never the app's): state with the one action it needs. */
@Composable
fun TsCard(m: UiModel, a: Actions) {
    val p = LocalPf.current
    val t = m.ts
    val (line, tone) = when (val g = t.gate) {
        Tailnet.Gate.Ready -> ("已连接" + (t.loginName?.let { " · $it" } ?: "")) to Tone.Green
        Tailnet.Gate.Starting -> (if (t.started) "正在连接…" else if (t.hasNode) "未运行（打开 ts.net 主机时自动连接）" else "未登录") to
            (if (!t.started && !t.hasNode) Tone.Amber else Tone.Neutral)
        is Tailnet.Gate.NeedsLogin -> (if (g.expired) "登录已到期" else "未登录") to Tone.Amber
        is Tailnet.Gate.NeedsApproval -> "等待管理员批准" to Tone.Amber
        is Tailnet.Gate.Failed -> "无法启动" to Tone.Red
    }
    val needLogin = t.gate is Tailnet.Gate.NeedsLogin || (!t.started && !t.hasNode) || t.expiry is Tailnet.Expiry.Soon
    PfCard(Modifier.semantics { contentDescription = "ts-card" }, padding = PaddingValues(start = PfSpace.page, end = 8.dp, top = 12.dp, bottom = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val (bg, fg) = toneColors(tone)
            Box(Modifier.size(36.dp).background(bg, PfShapes.card), contentAlignment = Alignment.Center) { PfIcon(Symbols.Hub, fg, 20.dp) }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text("内置 Tailscale", style = MaterialTheme.typography.titleSmall, color = p.text)
                Text(line, style = MaterialTheme.typography.bodySmall, color = p.muted, maxLines = 1, modifier = Modifier.semantics { contentDescription = "ts-state" })
            }
            if (t.gate is Tailnet.Gate.NeedsApproval) PfLink("打开管理台", a::tsAdmin)
            else if (needLogin) PfLink(if (t.expiry != Tailnet.Expiry.None) "重新登录" else "登录 Tailscale", a::tsLogin)
        }
        Tailnet.expiryText(t.expiry)?.let { Spacer(Modifier.height(10.dp)); Notice(it, Tone.Amber, Symbols.Schedule, modifier = Modifier.padding(end = 8.dp)) }
        if (t.gate is Tailnet.Gate.NeedsApproval || t.gate is Tailnet.Gate.Failed) {
            Spacer(Modifier.height(8.dp)); Text(Tailnet.gateText(t.gate), style = MaterialTheme.typography.bodySmall, color = p.muted, modifier = Modifier.padding(end = 8.dp))
        }
    }
}

// ================================================================ Tailscale gates

private data class GateLook(val icon: ImageVector, val tone: Tone, val title: String)

private fun gateLook(g: Tailnet.Gate): GateLook = when (g) {
    is Tailnet.Gate.NeedsLogin -> GateLook(Symbols.Hub, Tone.Blue, if (g.expired) "Tailscale 登录已到期" else "登录 Tailscale")
    is Tailnet.Gate.NeedsApproval -> GateLook(Symbols.HourglassEmpty, Tone.Amber, "等待管理员批准")
    is Tailnet.Gate.Failed -> GateLook(Symbols.Error, Tone.Red, "内置 Tailscale 无法使用")
    else -> GateLook(Symbols.Hub, Tone.Neutral, "正在连接 Tailscale")
}

/** What the embedded node waits for, full screen (Web) with its action. */
@Composable
fun TsGateScreen(g: Tailnet.Gate, host: Host?, a: Actions, retry: () -> Unit) {
    val look = gateLook(g)
    Box(Modifier.fillMaxSize().background(LocalPf.current.canvas).verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) {
        Column(Modifier.padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            if (host != null) { Address(host.origin); Spacer(Modifier.height(24.dp)) }
            CenterState(look.icon, look.title, Tailnet.gateDetail(g), look.tone, bodyDesc = "ts-gate") {
                when (g) {
                    is Tailnet.Gate.NeedsLogin -> PfPrimary("登录 Tailscale", a::tsLogin, Modifier.fillMaxWidth())
                    is Tailnet.Gate.NeedsApproval -> PfPrimary("打开管理台", a::tsAdmin, Modifier.fillMaxWidth(), Symbols.OpenInNew)
                    is Tailnet.Gate.Failed -> PfPrimary("重试", retry, Modifier.fillMaxWidth(), Symbols.Refresh)
                    else -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp) }
                }
                PfSecondary("返回主机列表", a::hosts, Modifier.fillMaxWidth())
                if (g is Tailnet.Gate.Failed) PfLink("改用手机上的 Tailscale App…", a::settings, Modifier.align(Alignment.CenterHorizontally))
            }
        }
    }
}

/** The same, compact, inside the confirm page (pairing a tailnet host). */
@Composable
fun TsGateCard(g: Tailnet.Gate, a: Actions, retry: () -> Unit) {
    val p = LocalPf.current
    val look = gateLook(g)
    val (bg, fg) = toneColors(look.tone)
    PfCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(36.dp).background(bg, PfShapes.card), contentAlignment = Alignment.Center) { PfIcon(look.icon, fg, 20.dp) }
            Spacer(Modifier.width(12.dp))
            Text(look.title, style = MaterialTheme.typography.titleSmall, color = p.text)
        }
        Spacer(Modifier.height(8.dp))
        Text(Tailnet.gateDetail(g), style = MaterialTheme.typography.bodyMedium, color = p.dim, modifier = Modifier.semantics { contentDescription = "ts-gate" })
        Spacer(Modifier.height(12.dp))
        when (g) {
            is Tailnet.Gate.NeedsLogin -> PfPrimary("登录 Tailscale", a::tsLogin, Modifier.fillMaxWidth())
            is Tailnet.Gate.NeedsApproval -> PfPrimary("打开管理台", a::tsAdmin, Modifier.fillMaxWidth(), Symbols.OpenInNew)
            is Tailnet.Gate.Failed -> PfPrimary("重试", retry, Modifier.fillMaxWidth(), Symbols.Refresh)
            else -> Busy("正在连接 Tailscale…")
        }
    }
}

// ================================================================ adding a host

@Composable
fun ConfirmScreen(m: UiModel, a: Actions, link: Origins.PairingLink) {
    val p = LocalPf.current
    val known = m.hosts.firstOrNull { it.origin == link.origin }
    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("添加主机", onBack = a::hosts)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(PfSpace.page), verticalArrangement = Arrangement.spacedBy(PfSpace.block)) {
            PfCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(44.dp).background(p.blueBg, PfShapes.card), contentAlignment = Alignment.Center) { PfIcon(Symbols.Dns, p.blue, 24.dp) }
                    Spacer(Modifier.width(14.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("要添加这台主机吗？", style = MaterialTheme.typography.bodySmall, color = p.muted)
                        Text(Origins.displayName(link.origin), style = MaterialTheme.typography.titleMedium, color = p.text)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Tag(connectionMode(link.origin, m.ts.mode), if (Origins.isTailnet(link.origin)) Tone.Blue else Tone.Neutral)
                            if (Origins.isCleartext(link.origin)) Tag("明文", Tone.Amber, Symbols.NoEncryption)
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
                Address(link.origin, p.dim)
            }
            Notice("只扫你自己主机设置页里的码。别人给你的二维码会把这台手机连到别人的主机。", Tone.Neutral, Symbols.Lock)
            if (Origins.isCleartext(link.origin)) Notice(CLEARTEXT_WARNING, Tone.Amber, Symbols.NoEncryption)
            link.pin?.let { pin -> Notice(pinnedNotice(pin), Tone.Neutral, Symbols.Lock, desc = "pair-pinned-ca") }
            if (known != null) Notice("这台主机已在列表中，将换用新的设备凭据。", Tone.Blue, Symbols.Info)
            m.pairGate?.let { g -> TsGateCard(g, a) { a.confirmPair(link) } }
            m.pairError?.let { Notice(it, Tone.Red, Symbols.Error, desc = "pair-error") }
        }
        BottomActions {
            if (m.pairBusy) Box(Modifier.fillMaxWidth().height(48.dp), contentAlignment = Alignment.Center) { Busy("正在连接主机…") }
            else Row(horizontalArrangement = Arrangement.spacedBy(PfSpace.block)) {
                PfSecondary("取消", a::hosts, Modifier.weight(1f))
                if (m.pairError != null) PfSecondary("重新扫码", a::scan, Modifier.weight(1f))
                else PfPrimary("添加", { a.confirmPair(link) }, Modifier.weight(1f))
            }
        }
    }
}

@Composable
fun BottomActions(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().background(LocalPf.current.canvas).padding(PfSpace.page)) { content() }
}

@Composable
fun pfFieldColors() = LocalPf.current.let { p ->
    OutlinedTextFieldDefaults.colors(focusedBorderColor = p.blue, unfocusedBorderColor = p.line, focusedLabelColor = p.blue,
        unfocusedLabelColor = p.muted, cursorColor = p.blue, focusedContainerColor = p.surface, unfocusedContainerColor = p.surface,
        focusedTextColor = p.text, unfocusedTextColor = p.text, unfocusedPlaceholderColor = p.muted, focusedPlaceholderColor = p.muted)
}

@Composable
fun ManualScreen(m: UiModel, a: Actions) {
    val p = LocalPf.current
    var address by rememberSaveable { mutableStateOf("") }
    var key by remember { mutableStateOf("") }
    var showKey by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("手动填写", onBack = a::hosts)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(PfSpace.page), verticalArrangement = Arrangement.spacedBy(PfSpace.block)) {
            Text("填写主机地址和主机密钥。密钥只用于这一次配对，不会保存在手机上。", style = MaterialTheme.typography.bodyLarge, color = p.dim)
            OutlinedTextField(address, { address = it; m.pairError = null }, label = { Text("主机地址") }, singleLine = true,
                placeholder = { Text("http://192.168.1.20:30080") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                shape = PfShapes.control, colors = pfFieldColors(), textStyle = PfType.mono.copy(fontSize = MaterialTheme.typography.bodyLarge.fontSize),
                leadingIcon = { PfIcon(Symbols.Dns) },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "manual-address" })
            OutlinedTextField(key, { key = it; m.pairError = null }, label = { Text("主机密钥") }, singleLine = true,
                visualTransformation = if (showKey) VisualTransformation.None else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password), shape = PfShapes.control, colors = pfFieldColors(),
                leadingIcon = { PfIcon(Symbols.Key) },
                trailingIcon = { IconButton(onClick = { showKey = !showKey }) { PfIcon(if (showKey) Symbols.VisibilityOff else Symbols.Visibility, desc = if (showKey) "隐藏密钥" else "显示密钥") } },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "manual-key" })
            Text(HOST_KEY_WHERE, style = MaterialTheme.typography.bodySmall, color = p.muted)
            val origin = Origins.manualOrigin(address)
            if (origin != null && Origins.isCleartext(origin)) Notice(CLEARTEXT_WARNING, Tone.Amber, Symbols.NoEncryption)
            m.pairError?.let { Notice(it, Tone.Red, Symbols.Error, desc = "pair-error") }
        }
        BottomActions {
            if (m.pairBusy) Box(Modifier.fillMaxWidth().height(48.dp), contentAlignment = Alignment.Center) { Busy("正在连接主机…") }
            else Row(horizontalArrangement = Arrangement.spacedBy(PfSpace.block)) {
                PfSecondary("取消", a::hosts, Modifier.weight(1f))
                PfPrimary("添加", { a.submitManual(address, key) }, Modifier.weight(1f), enabled = address.isNotBlank() && key.isNotBlank())
            }
        }
    }
}

// ================================================================ settings

@Composable
fun SettingsScreen(m: UiModel, a: Actions, settings: AppSettings, webViewVersion: String) {
    val p = LocalPf.current
    val t = m.ts
    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("设置", onBack = a::hosts)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = PfSpace.page).padding(bottom = 24.dp)) {
            m.notice?.let { Spacer(Modifier.height(PfSpace.block)); Notice(it, Tone.Blue, Symbols.CheckCircle, action = { PfLink("知道了", { m.notice = null }) }) }

            SectionLabel("Tailscale 连接方式")
            PfCard(padding = PaddingValues(0.dp)) {
                @Composable
                fun option(value: AppSettings.TsMode, title: String, note: String, enabled: Boolean) {
                    Row(Modifier.fillMaxWidth().selectable(selected = t.mode == value, enabled = enabled, onClick = { a.setTsMode(value) })
                        .padding(horizontal = PfSpace.page, vertical = 12.dp).semantics { contentDescription = "ts-mode-${value.key}" },
                        verticalAlignment = Alignment.Top) {
                        RadioButton(selected = t.mode == value, onClick = null, enabled = enabled,
                            colors = RadioButtonDefaults.colors(selectedColor = p.blue, unselectedColor = p.muted), modifier = Modifier.padding(top = 2.dp))
                        Spacer(Modifier.width(12.dp))
                        Column {
                            Text(title, style = MaterialTheme.typography.bodyLarge, color = if (enabled) p.text else p.muted)
                            Text(note, style = MaterialTheme.typography.bodySmall, color = p.muted)
                        }
                    }
                }
                option(AppSettings.TsMode.EMBEDDED, "内置（推荐）",
                    "App 自带 Tailscale 节点，不需要另装 Tailscale App，也不占用系统 VPN。", BuildConfig.EMBEDDED_TS_ENABLED)
                RowDivider()
                option(AppSettings.TsMode.PHONE_APP, "使用手机上的 Tailscale App", "ts.net 主机经手机上已装并登录的 Tailscale App 访问。", true)
            }

            if (t.mode == AppSettings.TsMode.EMBEDDED) {
                SectionLabel("内置 Tailscale")
                PfCard(padding = PaddingValues(0.dp)) {
                    val ready = t.gate == Tailnet.Gate.Ready
                    Row(Modifier.padding(horizontal = PfSpace.page, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                        StatusDot(when { ready -> p.green; t.gate is Tailnet.Gate.Failed -> p.red; t.gate is Tailnet.Gate.NeedsLogin || t.gate is Tailnet.Gate.NeedsApproval -> p.amber; else -> p.muted })
                        Spacer(Modifier.width(10.dp))
                        Text(if (!t.started && t.gate == Tailnet.Gate.Starting) "未运行" else Tailnet.gateText(t.gate), style = MaterialTheme.typography.bodyLarge,
                            color = p.text, modifier = Modifier.weight(1f).semantics { contentDescription = "ts-settings-state" })
                    }
                    @Composable fun kv(k: String, v: String, mono: Boolean = false) {
                        RowDivider()
                        Row(Modifier.fillMaxWidth().padding(horizontal = PfSpace.page, vertical = 12.dp)) {
                            Text(k, style = MaterialTheme.typography.bodyMedium, color = p.muted, modifier = Modifier.width(76.dp))
                            if (mono) Address(v, p.text) else Text(v, style = MaterialTheme.typography.bodyMedium, color = p.text)
                        }
                    }
                    t.loginName?.let { kv("账号", it) }
                    t.tailnet?.let { kv("tailnet", it) }
                    kv("节点名", t.dnsName ?: t.nodeName, mono = true)
                    Tailnet.expiryText(t.expiry)?.let { RowDivider(); Notice(it, Tone.Amber, Symbols.Schedule, modifier = Modifier.padding(12.dp)) }
                    RowDivider(0.dp)
                    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                        if (t.gate != Tailnet.Gate.Ready || t.expiry != Tailnet.Expiry.None) PfLink("登录 Tailscale", a::tsLogin)
                        if (t.gate is Tailnet.Gate.NeedsApproval) PfLink("打开管理台", a::tsAdmin)
                        if (t.loginName != null) PfLink(if (m.tsBusy) "正在退出…" else "退出登录", a::tsLogout, enabled = !m.tsBusy, color = p.red)
                    }
                }
                Text("主机只放行与它相同的 Tailscale 账号（对外访问的默认设置）。", style = MaterialTheme.typography.bodySmall, color = p.muted,
                    modifier = Modifier.padding(start = 4.dp, top = 8.dp))
                if (!t.hasNode) {
                    Spacer(Modifier.height(PfSpace.block))
                    var name by remember { mutableStateOf(settings.tsNodeName) }
                    OutlinedTextField(name, { name = it }, label = { Text("节点名（首次登录前可改）") }, singleLine = true, shape = PfShapes.control,
                        colors = pfFieldColors(), placeholder = { Text(t.nodeName) }, modifier = Modifier.fillMaxWidth())
                    if (name.trim() != settings.tsNodeName) PfLink("保存节点名：" + Tailnet.nodeName(name, null), { a.setNodeName(name) })
                }
                var advanced by rememberSaveable { mutableStateOf(false) }
                PfLink(if (advanced) "收起高级" else "高级…", { advanced = !advanced }, color = p.muted)
                if (advanced) {
                    var control by remember { mutableStateOf(settings.tsControl) }
                    OutlinedTextField(control, { control = it }, label = { Text("自定义控制服务器（留空 = Tailscale）") }, singleLine = true,
                        shape = PfShapes.control, colors = pfFieldColors(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), modifier = Modifier.fillMaxWidth())
                    Text("只用于自建的 Headscale 测试；更换后本机的 Tailscale 登录信息会被清除。", style = MaterialTheme.typography.bodySmall, color = p.muted,
                        modifier = Modifier.padding(start = 4.dp, top = 6.dp))
                    if (control.trim() != settings.tsControl) PfLink("使用这个控制服务器", { a.setControl(control) })
                }
            }

            SectionLabel("后台")
            BackgroundCard(m, a)

            SectionLabel("告警通知")
            AlertsCard(m, a)

            val pinned = m.hosts.filter { it.ca != null }
            if (pinned.isNotEmpty()) {
                SectionLabel("主机证书")
                PfCard(padding = PaddingValues(0.dp)) {
                    pinned.forEachIndexed { i, h ->
                        if (i > 0) RowDivider()
                        Row(Modifier.fillMaxWidth().padding(start = PfSpace.page, end = 4.dp, top = 12.dp, bottom = 12.dp)
                            .semantics { contentDescription = "pinned-ca-${h.origin}" }, verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(h.name, style = MaterialTheme.typography.bodyLarge, color = p.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text("指纹 " + (h.pinnedCa?.let { shortFingerprint(PinnedCa.display(it)) } ?: "无法读取"), style = PfType.mono, color = p.muted, maxLines = 1)
                            }
                            PfLink("移除信任", { a.askForgetTrust(h) }, color = p.red)
                        }
                    }
                }
                Text(PINNED_CA_NOTE, style = MaterialTheme.typography.bodySmall, color = p.muted, modifier = Modifier.padding(start = 4.dp, top = 8.dp))
            }

            SectionLabel("关于")
            PfCard(padding = PaddingValues(0.dp)) {
                SettingRow("版本", icon = Symbols.Info) { Text("${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）", style = MaterialTheme.typography.bodyMedium, color = p.muted) }
                RowDivider(52.dp)
                SettingRow("WebView", icon = Symbols.Lan) { Text(webViewVersion, style = MaterialTheme.typography.bodyMedium, color = p.muted) }
                RowDivider(52.dp)
                SettingRow("开源许可", icon = Symbols.Description, onClick = a::licenses) { PfIcon(Symbols.ChevronRight, p.muted) }
                RowDivider(52.dp)
                SettingRow("复制诊断", "连接记录和网络状态，不含凭据、Cookie 和登录链接", icon = Symbols.ContentCopy, onClick = a::copyDiagnostics)
                if (BuildConfig.DEBUG) {
                    RowDivider(52.dp)
                    SettingRow("S0 自检", "内置 Tailscale 可行性测试（调试版）", icon = Symbols.Sync, onClick = a::openS0) { PfIcon(Symbols.ChevronRight, p.muted) }
                }
            }
        }
    }
}

/**
 * 设置 → 告警通知: the paired hosts' alerts (主机失联, 模型限流) as notifications on this phone, muted for a while or off.
 * The app reads them while it runs; in the background only with 「后台保持连接」.
 */
@Composable
fun AlertsCard(m: UiModel, a: Actions) {
    val p = LocalPf.current
    val now = System.currentTimeMillis()
    val muted = m.alertsOn && m.alertsMuteUntil > now
    PfCard(padding = PaddingValues(0.dp)) {
        SettingRow("告警通知", if (!m.alertsOn) "已关闭。" else if (muted) "已静音到 " + muteUntilText(m.alertsMuteUntil) + "，之后仍未解除的告警会再通知。"
            else "主机失联、模型限流时通知。App 在后台时，要开启「后台保持连接」才能收到。", icon = Symbols.Notifications,
            onClick = { a.setAlerts(!m.alertsOn) }) {
            Switch(checked = m.alertsOn, onCheckedChange = { a.setAlerts(it) }, modifier = Modifier.semantics { contentDescription = "alerts-switch" },
                colors = SwitchDefaults.colors(checkedTrackColor = p.blue, checkedThumbColor = p.onBlue, uncheckedTrackColor = p.hover,
                    uncheckedBorderColor = p.line, uncheckedThumbColor = p.muted))
        }
        if (m.alertsOn && m.notificationsDenied) {
            Notice("没有通知权限，收不到告警。", Tone.Amber, Symbols.Warning, modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 4.dp))
            PfLink("允许通知", { a.allowNotifications() }, modifier = Modifier.padding(start = PfSpace.page, bottom = 8.dp))
        }
        if (m.alertsOn) {
            RowDivider(52.dp)
            Row(Modifier.fillMaxWidth().padding(start = PfSpace.page, end = 8.dp, top = 6.dp, bottom = 6.dp)
                .semantics { contentDescription = "alerts-mute" }, verticalAlignment = Alignment.CenterVertically) {
                Text("静音", style = MaterialTheme.typography.bodyLarge, color = p.text, modifier = Modifier.weight(1f))
                if (muted) PfLink("取消静音", { a.muteAlerts(0) })
                else { PfLink("1 小时", { a.muteAlerts(60) }); PfLink("8 小时", { a.muteAlerts(480) }) }
            }
        }
    }
}

/** 「HH:mm」 today, 「明天 HH:mm」 otherwise (the phone's time zone). */
fun muteUntilText(until: Long): String {
    val c = java.util.Calendar.getInstance().apply { timeInMillis = until }
    val today = java.util.Calendar.getInstance()
    val hm = "%02d:%02d".format(c.get(java.util.Calendar.HOUR_OF_DAY), c.get(java.util.Calendar.MINUTE))
    return if (c.get(java.util.Calendar.DAY_OF_YEAR) == today.get(java.util.Calendar.DAY_OF_YEAR) && c.get(java.util.Calendar.YEAR) == today.get(java.util.Calendar.YEAR)) hm else "明天 $hm"
}

/** 设置 → 后台 (AND4): 「后台保持连接」 and, for the embedded node, the close delay. */
@Composable
fun BackgroundCard(m: UiModel, a: Actions) {
    val p = LocalPf.current
    PfCard(padding = PaddingValues(0.dp)) {
        SettingRow("后台保持连接", "通知栏常驻一条通知，App 在后台时保持连接，也能收到告警。会多耗一些电。", icon = Symbols.Notifications,
            onClick = { a.setKeepAlive(!m.keepAlive) }) {
            Switch(checked = m.keepAlive, onCheckedChange = { a.setKeepAlive(it) }, modifier = Modifier.semantics { contentDescription = "keep-alive-switch" },
                colors = SwitchDefaults.colors(checkedTrackColor = p.blue, checkedThumbColor = p.onBlue, uncheckedTrackColor = p.hover,
                    uncheckedBorderColor = p.line, uncheckedThumbColor = p.muted))
        }
        if (m.keepAlive && m.notificationsDenied) Notice("没有通知权限：保持连接照常工作，只是通知栏里看不到它。", Tone.Amber, Symbols.Warning,
            modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp))
        if (m.ts.mode != AppSettings.TsMode.EMBEDDED) return@PfCard
        RowDivider(52.dp)
        val steps = listOf(1, 2, 5, 10, 15, 30, 45, 60)
        val i = steps.indexOfFirst { it >= m.bgMinutes }.let { if (it < 0) steps.lastIndex else it }
        val on = !m.keepAlive
        Row(Modifier.fillMaxWidth().padding(horizontal = PfSpace.page, vertical = 12.dp), verticalAlignment = Alignment.Top) {
            PfIcon(Symbols.Schedule, if (on) p.dim else p.muted, 22.dp)
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Text("退到后台多久后断开", style = MaterialTheme.typography.bodyLarge, color = if (on) p.text else p.muted)
                Text(if (on) "到时关闭内置 Tailscale，回来时自动恢复，页面保留。" else "已开启「后台保持连接」，不会断开。",
                    style = MaterialTheme.typography.bodySmall, color = p.muted)
                Spacer(Modifier.height(10.dp))
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.semantics { contentDescription = "bg-minutes" }) {
                    Stepper("−", enabled = on && i > 0) { a.setBgMinutes(steps[i - 1]) }
                    Text(BackgroundPolicy.minutesText(m.bgMinutes), style = MaterialTheme.typography.labelLarge, color = if (on) p.text else p.muted,
                        modifier = Modifier.widthIn(min = 76.dp).padding(horizontal = 6.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                    Stepper("+", enabled = on && i < steps.lastIndex) { a.setBgMinutes(steps[i + 1]) }
                }
            }
        }
    }
}

@Composable
private fun Stepper(label: String, enabled: Boolean, onClick: () -> Unit) {
    val p = LocalPf.current
    Surface(onClick = onClick, enabled = enabled, shape = PfShapes.control, color = p.sub, border = androidx.compose.foundation.BorderStroke(1.dp, p.line),
        modifier = Modifier.size(34.dp).semantics { contentDescription = if (label == "+") "更久" else "更短" }) {
        Box(contentAlignment = Alignment.Center) { Text(label, style = MaterialTheme.typography.titleMedium, color = if (enabled) p.text else p.line) }
    }
}

/** 设置 → 开源许可: every Go module in tsbridge.aar and every Maven module in the APK, with the license text. */
@Composable
fun LicensesScreen(m: UiModel, a: Actions) {
    val p = LocalPf.current
    val open = m.licenseOpen
    if (open != null) {
        Column(Modifier.fillMaxSize().background(p.canvas)) {
            PfTopBar(open.name.substringAfterLast(':').ifEmpty { open.name }, onBack = { m.licenseOpen = null })
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(PfSpace.page)) {
                Text(open.name, style = MaterialTheme.typography.titleSmall, color = p.text)
                Text("${open.version} · ${open.license}", style = MaterialTheme.typography.bodySmall, color = p.muted)
                Spacer(Modifier.height(PfSpace.block))
                Text(open.text, style = PfType.mono.copy(fontSize = MaterialTheme.typography.labelSmall.fontSize), color = p.dim)
            }
        }
        return
    }
    val items = m.licenses.orEmpty()
    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("开源许可", onBack = a::settings)
        LazyColumn(Modifier.weight(1f).semantics { contentDescription = "licenses-list" }, contentPadding = PaddingValues(bottom = 24.dp)) {
            item {
                Text("本 App 包含以下开源软件（${items.size} 个）。内置 Tailscale 由 tailscale.com 的源码编译（BSD-3-Clause），使用 Tailscale 的协调服务受其服务条款约束。图标来自 Material Symbols（Apache-2.0）。",
                    style = MaterialTheme.typography.bodySmall, color = p.muted, modifier = Modifier.padding(PfSpace.page))
            }
            items(items, key = { it.source + it.name }) { it0 ->
                Column(Modifier.fillMaxWidth().selectable(selected = false, onClick = { m.licenseOpen = it0 }).padding(horizontal = PfSpace.page, vertical = 10.dp)) {
                    Text(it0.name, style = MaterialTheme.typography.bodyMedium, color = p.text)
                    Text("${it0.version} · ${it0.license} · ${it0.source}", style = MaterialTheme.typography.bodySmall, color = p.muted)
                }
                RowDivider()
            }
        }
    }
}

@Composable
fun GateScreen(message: String, a: Actions) {
    Box(Modifier.fillMaxSize().background(LocalPf.current.canvas), contentAlignment = Alignment.Center) {
        CenterState(Symbols.Warning, "需要更新 WebView", message, Tone.Amber) {
            PfPrimary("打开应用商店", a::openWebViewUpdate, Modifier.fillMaxWidth(), Symbols.OpenInNew)
        }
    }
}

// ================================================================ over the page

/** What covers the WebView while a host is being opened, waits for Tailscale, or failed for good. */
@Composable
fun WebOverlay(m: UiModel, a: Actions) {
    val p = LocalPf.current
    val loading = m.loading
    val error = m.webError
    val gate = m.webGate
    when {
        gate != null -> TsGateScreen(gate, m.webHost, a, a::retryWeb)
        error != null -> Box(Modifier.fillMaxSize().background(p.canvas).verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) {
            Column(Modifier.padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                m.webHost?.let { Address(it.origin); Spacer(Modifier.height(24.dp)) }
                CenterState(Symbols.CloudOff, m.webErrorTitle, error, Tone.Red, bodyDesc = "web-error") {
                    PfPrimary("重试", a::retryWeb, Modifier.fillMaxWidth(), Symbols.Refresh)
                    PfSecondary("返回主机列表", a::hosts, Modifier.fillMaxWidth())
                    PfLink("复制诊断", a::copyDiagnostics, Modifier.align(Alignment.CenterHorizontally), color = p.muted)
                }
            }
        }
        loading != null -> PageLoadingScreen(m, loading, a)
    }
}

/**
 * ANDLOAD: the native loading screen from the tap to the page's first screen — the steps (done with their time, the
 * active one with what it waits for: bytes received and speed while the page downloads), the seconds waited, why a slow
 * first open takes long, and the way back to the host list at any time. Never a blank WebView meanwhile.
 */
@Composable
fun PageLoadingScreen(m: UiModel, v: PageLoad.View, a: Actions) {
    val p = LocalPf.current
    Box(Modifier.fillMaxSize().background(p.canvas).verticalScroll(rememberScrollState()).semantics { contentDescription = "page-loading" },
        contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(horizontal = 24.dp, vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            m.webHost?.let {
                Text(it.name, style = MaterialTheme.typography.titleMedium, color = p.text)
                Spacer(Modifier.height(4.dp)); Address(it.origin); Spacer(Modifier.height(24.dp))
            }
            PfCard(padding = PaddingValues(horizontal = PfSpace.page, vertical = 6.dp)) {
                v.rows.forEach { LoadStepRow(it) }
            }
            Spacer(Modifier.height(PfSpace.block))
            Text(PageLoad.elapsedText(v.elapsedMs), style = MaterialTheme.typography.bodyMedium, color = p.dim,
                modifier = Modifier.semantics { contentDescription = "load-elapsed" })
            if (m.reconnecting) {
                Spacer(Modifier.height(PfSpace.inner))
                Text("网络有变化，正在恢复连接…", style = MaterialTheme.typography.bodySmall, color = p.blue)
            }
            if (v.slow) {
                Spacer(Modifier.height(PfSpace.inner))
                Text("网络较慢，页面还在下载。第一次打开要下载整个页面，之后再打开会用手机上的缓存，快得多。",
                    style = MaterialTheme.typography.bodySmall, color = p.muted, textAlign = TextAlign.Center)
            }
            Spacer(Modifier.height(20.dp))
            PfLink("返回主机列表", a::hosts, color = p.muted)
        }
    }
}

@Composable
private fun LoadStepRow(r: PageLoad.Row) {
    val p = LocalPf.current
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 6.dp)
        .semantics { contentDescription = "load-step:${r.step.key}:${r.mark.name.lowercase()}" }, verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
            when (r.mark) {
                PageLoad.Mark.DONE -> PfIcon(Symbols.CheckCircle, p.green, 22.dp)
                PageLoad.Mark.ACTIVE -> CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = p.blue)
                PageLoad.Mark.PENDING -> Box(Modifier.size(14.dp).border(1.5.dp, p.line, CircleShape))
            }
        }
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(r.step.label, style = MaterialTheme.typography.bodyLarge, color = if (r.mark == PageLoad.Mark.PENDING) p.muted else p.text)
            r.detail?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = p.dim) }
        }
        val ms = r.ms
        if (r.mark == PageLoad.Mark.DONE && ms != null && ms > 0) {
            Text(if (ms < 10_000) String.format(Locale.ROOT, "%.1f 秒", ms / 1000.0) else "${ms / 1000} 秒",
                style = MaterialTheme.typography.bodySmall, color = p.muted)
        }
    }
}

@Composable
fun ExitHint(m: UiModel, a: Actions) {
    if (!m.exitHint) return
    val p = LocalPf.current
    Box(Modifier.fillMaxSize().padding(PfSpace.page), contentAlignment = Alignment.BottomCenter) {
        Surface(shape = PfShapes.card, color = if (p.dark) Color(0xFFE8E8EB) else Color(0xFF2A2A2E), shadowElevation = 6.dp,
            modifier = Modifier.semantics { contentDescription = "exit-hint" }) {
            Row(Modifier.padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("再按一次返回键回到桌面", style = MaterialTheme.typography.bodyMedium, color = if (p.dark) Color(0xFF1A1A1C) else Color.White)
                Spacer(Modifier.width(8.dp))
                PfLink("主机列表", a::hosts, color = if (p.dark) Color(0xFF245BCE) else Color(0xFFA4C2F4))
            }
        }
    }
}

/** M-BRIDGE (design: client-phone-file-download-android): 「已存到「下载」 · <name>」 and 「打开」 at the foot, about 8 s. */
@Composable
fun SavedHint(m: UiModel, a: Actions) {
    val hint = m.savedHint ?: return
    LaunchedEffect(hint.serial) {
        kotlinx.coroutines.delay(SAVED_HINT_MS)
        if (m.savedHint?.serial == hint.serial) m.savedHint = null
    }
    val p = LocalPf.current
    Box(Modifier.fillMaxSize().padding(PfSpace.page), contentAlignment = Alignment.BottomCenter) {
        Surface(shape = PfShapes.card, color = if (p.dark) Color(0xFFE8E8EB) else Color(0xFF2A2A2E), shadowElevation = 6.dp,
            modifier = Modifier.semantics { contentDescription = "saved-hint" }) {
            Row(Modifier.padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp).heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(hint.text, style = MaterialTheme.typography.bodyMedium, color = if (p.dark) Color(0xFF1A1A1C) else Color.White,
                    modifier = Modifier.weight(1f, fill = false), maxLines = 2)
                if (hint.uri != null) {
                    Spacer(Modifier.width(8.dp))
                    PfLink("打开", a::openSaved, color = if (p.dark) Color(0xFF245BCE) else Color(0xFFA4C2F4))
                }
            }
        }
    }
}

const val SAVED_HINT_MS = 8_000L

@Composable
fun WebBanner(m: UiModel) {
    m.webBanner?.let { text ->
        Notice(text, Tone.Amber, Symbols.Warning, desc = "web-banner", modifier = Modifier.padding(8.dp)) { PfLink("知道了", { m.webBanner = null }, color = LocalPf.current.amber) }
    }
}

// ================================================================ dialogs

@Composable
private fun PfDialog(icon: ImageVector, tone: Tone, title: String, onDismiss: () -> Unit, confirm: @Composable () -> Unit,
                     dismiss: @Composable () -> Unit, body: @Composable () -> Unit) {
    val p = LocalPf.current
    val (_, fg) = toneColors(tone)
    AlertDialog(onDismissRequest = onDismiss, containerColor = p.surface, shape = PfShapes.shapes.large,
        icon = { PfIcon(icon, fg, 28.dp) },
        title = { Text(title, style = MaterialTheme.typography.titleLarge, color = p.text) },
        text = { body() }, confirmButton = confirm, dismissButton = dismiss)
}

@Composable
private fun DialogText(text: String) = Text(text, style = MaterialTheme.typography.bodyLarge, color = LocalPf.current.dim)

@Composable
private fun DialogAddress(origin: String) {
    val p = LocalPf.current
    Address(origin, p.text, Modifier.fillMaxWidth().background(p.sub, PfShapes.card).padding(horizontal = 12.dp, vertical = 10.dp))
}

@Composable
fun Dialogs(m: UiModel, a: Actions) {
    val p = LocalPf.current
    when (val d = m.dialog) {
        is Dialog.Revoked -> PfDialog(Symbols.Error, Tone.Red, "已被主机移除", a::dismissDialog,
            confirm = { PfPrimary("重新扫码", { a.dismissDialog(); a.scan() }) },
            dismiss = { PfLink("返回主机列表", { a.dismissDialog(); a.hosts() }) }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) { DialogText(d.message); DialogAddress(d.host.origin) }
        }
        is Dialog.Cleartext -> PfDialog(Symbols.NoEncryption, Tone.Amber, "明文连接", a::dismissDialog,
            confirm = { PfPrimary("继续", { a.dismissDialog(); a.cleartextAccepted(d.origin, d.key) }) },
            dismiss = { PfLink("取消", a::dismissDialog) }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                DialogAddress(d.origin)
                DialogText(CLEARTEXT_WARNING.substringAfter("明文连接："))
                Text("配对后主机卡片会一直标着「明文」。", style = MaterialTheme.typography.bodySmall, color = p.muted)
            }
        }
        Dialog.TsLogout -> PfDialog(Symbols.Logout, Tone.Red, "退出 Tailscale 登录？", a::dismissDialog,
            confirm = { PfPrimary("退出登录", { a.dismissDialog(); a.tsLogoutConfirmed() }) },
            dismiss = { PfLink("取消", a::dismissDialog) }) {
            DialogText("这台手机会从 tailnet 中移除（控制端作废它的密钥），ts.net 主机在重新登录前打不开。已配对的主机和设备凭据保留。")
        }
        is Dialog.Rename -> {
            val address = Origins.displayName(d.host.origin)
            var name by remember { mutableStateOf(d.host.name.takeIf { it != address } ?: "") }
            PfDialog(Symbols.Edit, Tone.Blue, "给主机改名", a::dismissDialog,
                confirm = { PfPrimary("保存", { a.rename(d.host, name) }) },
                dismiss = { PfLink("取消", a::dismissDialog) }) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedTextField(name, { name = it }, placeholder = { Text(address) }, singleLine = true, shape = PfShapes.control,
                        colors = pfFieldColors(), modifier = Modifier.fillMaxWidth().semantics { contentDescription = "host-name" })
                    Text("留空就显示地址", style = MaterialTheme.typography.bodySmall, color = p.muted)
                }
            }
        }
        is Dialog.Remove -> PfDialog(Symbols.Delete, Tone.Red, "移除此主机？", a::dismissDialog,
            confirm = { PfPrimary("移除", { a.dismissDialog(); a.remove(d.host) }) },
            dismiss = { PfLink("取消", a::dismissDialog) }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                DialogAddress(d.host.origin)
                DialogText("会先通知主机移除这台手机，再删掉手机上的设备凭据和登录信息。之后要重新扫码才能再连。")
            }
        }
        is Dialog.ForgetTrust -> PfDialog(Symbols.Lock, Tone.Red, "移除对此主机证书的信任？", a::dismissDialog,
            confirm = { PfPrimary("移除信任", { a.dismissDialog(); a.forgetTrust(d.host) }) },
            dismiss = { PfLink("取消", a::dismissDialog) }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                DialogAddress(d.host.origin)
                DialogText("移除后这台主机的页面会被拒绝连接；要在主机上重新生成二维码扫码配对才能再连。主机和设备凭据保留。")
            }
        }
        null -> Unit
    }
}
