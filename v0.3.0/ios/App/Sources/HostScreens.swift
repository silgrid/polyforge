// MAC-ONLY: SwiftUI (iOS SDK). Not compiled on Linux.
//
// The host list (plan-ios §2.4: status, 「明文」 and 「已被移除」 badges, settings always reachable) and the host page
// screen (WKWebView, the thin reconnect bar 「正在恢复连接…」 with 「重试」, busy/error/Tailscale cards).
import PolyforgeCore
import SwiftUI

struct HostListView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let n = model.notice {
                    Text(n).font(.footnote).foregroundStyle(Theme.text)
                        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.blueBg, in: RoundedRectangle(cornerRadius: 8))
                        .onTapGesture { model.notice = nil }
                }
                if model.settings.tsMode == .embedded && model.hosts.contains(where: { Origins.isTailnet($0.origin, suffix: model.settings.tsSuffix) }) {
                    TailscaleStatusRow()
                }
                if model.hosts.isEmpty {
                    EmptyHosts()
                } else {
                    ForEach(model.hosts) { h in HostRow(host: h) }
                }
                HStack(spacing: 10) {
                    Button { model.sheet = .scan } label: { Label("扫码添加", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                    Button { model.pairError = nil; model.sheet = .manual(prefill: "") } label: { Label("手动填写", systemImage: "keyboard").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                }
                .controlSize(.large)
                .padding(.top, 4)
            }
            .padding(16)
        }
        .background(Theme.canvas)
        .navigationTitle("Polyforge")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { model.settingsPath.append(.settings) } label: { Image(systemName: "gearshape") }.accessibilityLabel("设置")
            }
        }
        .refreshable { model.probeAll() }
        .onAppear { model.probeAll() }
    }
}

struct EmptyHosts: View {
    var body: some View {
        Card {
            Text("还没有主机").font(.headline).foregroundStyle(Theme.text)
            Text("在电脑上打开 Polyforge 主机页面「设置 → 对外访问 → 手机」，点「添加手机」，然后在这里扫码。只扫你自己主机设置页里的码。")
                .font(.subheadline).foregroundStyle(Theme.muted)
        }
    }
}

struct HostRow: View {
    @EnvironmentObject var model: AppModel
    let host: PairedHost

    var body: some View {
        Button { model.open(host) } label: {
            HStack(spacing: 12) {
                Circle().fill(dotColor).frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(host.name).font(.body.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                        if host.revoked { Badge(text: "已被移除", fg: Theme.red, bg: Theme.redBg) }
                        else if model.cleartext(host.origin) { Badge(text: "明文", fg: Theme.amber, bg: Theme.amberBg) }
                    }
                    Text(statusText).font(.caption).foregroundStyle(Theme.muted).lineLimit(2)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Theme.muted)
            }
            .padding(14)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button(role: .destructive) { model.dialog = .remove(host) } label: { Label("移除此主机", systemImage: "trash") }
        }
    }

    var dotColor: Color {
        if host.revoked { return Theme.red }
        switch model.status[host.id] {
        case .online: return Theme.green
        case .refused: return Theme.red
        case .offline: return Theme.amber
        default: return Theme.line
        }
    }

    var statusText: String {
        if host.revoked { return "此设备已被主机移除，请重新扫码。" }
        switch model.status[host.id] {
        case .online: return "在线 · " + Origins.displayName(host.origin)
        case .offline(let m), .refused(let m): return m
        case .checking: return "正在检查…"
        case nil: return Origins.displayName(host.origin)
        }
    }
}

/// The embedded node's state on the list (login, approval, expiry: TailscaleCard).
struct TailscaleStatusRow: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if model.ts.gate == .ready, Tailnet.expiryText(model.ts.expiry) == nil {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.shield").foregroundStyle(Theme.green)
                Text("通过 Tailscale 连接（内置）· 已连接" + (model.ts.loginName.map { " · \($0)" } ?? "")).font(.footnote).foregroundStyle(Theme.muted)
            }
        } else {
            TailscaleCard(gate: model.ts.started ? model.ts.gate : .needsLogin(url: "", expired: false))
        }
    }
}

/// Login, device approval, expiry, failure of the embedded node, wherever the app waits for it.
struct TailscaleCard: View {
    @EnvironmentObject var model: AppModel
    let gate: Tailnet.Gate

    var body: some View {
        Card {
            Label("内置 Tailscale", systemImage: "network").font(.headline).foregroundStyle(Theme.text)
            Text(Tailnet.expiryText(model.ts.expiry) ?? Tailnet.gateText(gate)).font(.subheadline).foregroundStyle(Theme.muted)
            switch gate {
            case .needsLogin:
                Button("登录 Tailscale") { model.tsLogin() }.buttonStyle(.borderedProminent)
            case .needsApproval:
                Button("打开 Tailscale 管理台") { model.tsAdmin() }.buttonStyle(.bordered)
            case .failed:
                HStack {
                    Button("重试") { model.retryWeb() }.buttonStyle(.borderedProminent)
                    Button("改用 iPhone 上的 Tailscale App") { model.setTsMode(.phoneApp) }.buttonStyle(.bordered)
                }
            case .starting:
                ProgressView()
            case .ready:
                if case .soon = model.ts.expiry { Button("重新登录 Tailscale") { model.tsLogin() }.buttonStyle(.bordered) }
                else if case .expired = model.ts.expiry { Button("重新登录 Tailscale") { model.tsLogin() }.buttonStyle(.borderedProminent) }
            }
        }
    }
}

/// The open host: its page, the thin reconnect bar on top (AND4: no reload, the page keeps its state), and cards for
/// the moments before a page exists (logging in, node gate, error).
struct HostScreen: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ZStack(alignment: .top) {
            Theme.canvas.ignoresSafeArea()
            if let page = model.activePage {
                WebViewContainer(page: page).ignoresSafeArea()
            }
            VStack(spacing: 0) {
                if let bar = model.bar { ReconnectBar(bar: bar) }
                if let b = model.webBanner {
                    Text(b).font(.caption).foregroundStyle(Theme.amber).padding(8).frame(maxWidth: .infinity)
                        .background(Theme.amberBg).onTapGesture { model.webBanner = nil }
                }
                Spacer()
            }
            if model.webBusy != nil || model.webError != nil || model.webGate != nil {
                VStack(spacing: 16) {
                    Spacer()
                    if let busy = model.webBusy {
                        ProgressView(busy).foregroundStyle(Theme.muted)
                    } else if let g = model.webGate {
                        TailscaleCard(gate: g)
                    } else if let e = model.webError {
                        Card {
                            Text(e).font(.subheadline).foregroundStyle(Theme.text)
                            Button("重试") { model.retryWeb() }.buttonStyle(.borderedProminent)
                        }
                    }
                    Button("回到主机列表") { model.showHosts() }.buttonStyle(.bordered)
                    Spacer()
                }
                .padding(20)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.canvas)
            }
        }
    }
}

/// 「正在恢复连接…」: a thin bar over the page; on failure it says why and offers 「重试」.
struct ReconnectBar: View {
    @EnvironmentObject var model: AppModel
    let bar: ReconnectMachine.Bar

    var body: some View {
        HStack(spacing: 8) {
            if bar.kind == .progress { ProgressView().controlSize(.mini) }
            Text(bar.text).font(.caption).foregroundStyle(bar.kind == .error ? Theme.red : Theme.text).lineLimit(2)
            Spacer(minLength: 4)
            if bar.retry { Button("重试") { model.feed(.retryTapped) }.font(.caption.weight(.semibold)) }
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(bar.kind == .error ? Theme.redBg : Theme.blueBg)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 0.5) }
        .transition(.move(edge: .top).combined(with: .opacity))
    }
}
