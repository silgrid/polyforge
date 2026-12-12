// MAC-ONLY: SwiftUI (iOS SDK). Not compiled on Linux.
//
// Entry point and the root layout: the host list (with settings in its navigation stack), the host page on top when a
// host is open, the add-host sheets, dialogs, and the theme the page asked for (setThemeSource).
import PolyforgeCore
import SwiftUI

@main
struct PolyforgeApp: App {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .preferredColorScheme(model.themeSource == "dark" ? .dark : model.themeSource == "light" ? .light : nil)
                .onChange(of: phase) { _, p in model.scenePhase(p) }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ZStack {
            NavigationStack(path: $model.settingsPath) {
                HostListView()
                    .navigationDestination(for: SettingsRoute.self) { r in
                        switch r {
                        case .settings: SettingsView()
                        case .about: AboutView()
                        case .licenses: LicensesView()
                        case .selfCheck: SelfCheckView()
                        }
                    }
            }
            if model.showingWeb {
                HostScreen()
                    .transition(.move(edge: .trailing))
                    .zIndex(1)
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.showingWeb)
        .tint(Theme.blue)
        .sheet(item: $model.sheet) { s in
            NavigationStack {
                switch s {
                case .scan: ScanView()
                case .confirm(let l): ConfirmPairView(link: l)
                case .manual(let prefill): ManualEntryView(prefill: prefill)
                }
            }
            .environmentObject(model)
        }
        .alert(item: $model.dialog) { d in alert(d) }
    }

    func alert(_ d: AppDialog) -> Alert {
        switch d {
        case .revoked(_, let m):
            return Alert(title: Text("已被主机移除"), message: Text(m), primaryButton: .default(Text("扫码重新添加")) { model.sheet = .scan },
                         secondaryButton: .cancel(Text("好")))
        case .remove(let h):
            return Alert(title: Text("移除此主机？"), message: Text("将从这台 iPhone 删除 \(h.name) 的登录信息和页面数据，并尽量让主机也删除这台 iPhone。"),
                         primaryButton: .destructive(Text("移除")) { model.remove(h) }, secondaryButton: .cancel(Text("取消")))
        case .cleartext(let o, let k):
            return Alert(title: Text("明文连接"),
                         message: Text("\(Origins.displayName(o)) 使用 http，主机密钥、设备凭据和页面内容在网络上不加密，同一网络中的人可能看到。只在你信任的网络里使用；更安全的做法是开启主机的「对外访问」并通过 Tailscale 连接。"),
                         primaryButton: .destructive(Text("仍然添加")) { model.cleartextAccepted(origin: o, key: k) },
                         secondaryButton: .cancel(Text("取消")))
        case .tsLogout:
            return Alert(title: Text("退出 Tailscale 登录？"), message: Text("退出后，tailnet 里的主机要重新登录 Tailscale 才能打开。"),
                         primaryButton: .destructive(Text("退出登录")) { model.tsLogoutConfirmed() }, secondaryButton: .cancel(Text("取消")))
        }
    }
}

/// The host page's tokens (V/desktop/src/renderer/style.css :root / [data-theme='dark']), so the app's own screens look
/// like the host page (AND4: shell screens in the host page's style).
enum Theme {
    static func dyn(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
    static let canvas = dyn(0xf7f7f8, 0x1e1e20)
    static let surface = dyn(0xffffff, 0x1a1a1c)
    static let sub = dyn(0xf5f5f6, 0x242426)
    static let text = dyn(0x242428, 0xe8e8eb)
    static let muted = dyn(0x616169, 0xa7a7af)
    static let line = dyn(0xdddddf, 0x3b3b40)
    static let blue = dyn(0x245bce, 0xa4c2f4)
    static let blueBg = dyn(0xedf2fc, 0x263348)
    static let green = dyn(0x16644b, 0x86d9b5)
    static let greenBg = dyn(0xe6f6ee, 0x203c34)
    static let amber = dyn(0x8a4b07, 0xffd188)
    static let amberBg = dyn(0xfff0d6, 0x45351d)
    static let red = dyn(0x9c3341, 0xffb4bf)
    static let redBg = dyn(0xffeaec, 0x4a2931)
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
    }
}

/// A small pill (「明文」, 「已被移除」, status).
struct Badge: View {
    let text: String
    let fg: Color
    let bg: Color
    var body: some View {
        Text(text).font(.caption2.weight(.semibold)).foregroundStyle(fg)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(bg, in: RoundedRectangle(cornerRadius: 4))
    }
}

/// A card in the host page's style: surface, 1 px line, 10 px radius.
struct Card<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
    }
}
