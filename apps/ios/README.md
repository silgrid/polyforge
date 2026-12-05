# Polyforge iPhone App (`V/ios`)

Native Swift/SwiftUI shell around the host page in a WKWebView, with the same embedded Tailscale node as the Android
app (shared Go package `V/android/tsbridge`, bound with gomobile). Design: `lanes/plan-ios/plan.md` (owner decisions
I1–I18). Bundle id `dev.polyforge.ios`, display name 「Polyforge」, iOS 18.0+, iPhone only.

| Path | What | Builds on |
|---|---|---|
| `PolyforgeCore/` | Pure logic, **Foundation only**: URL/origin rules, QR classification, host list, pairing client + device logins (`platform: "ios"`, one login at a time), reconnect state machine, settings, embedded-node orchestration (behind the `NodeBridge` protocol), bridge shim + message rules (saveFile / share / readClipboard since dev.30: a host route goes to WKDownload, bytes as base64 chunks, both to the share sheet; `SaveNames`), NavGate/self-check judging, diagnostics scrubbing, interface list (getifaddrs). 69 XCTest cases. | Linux **and** Mac: `swift test` |
| `App/` | SwiftUI screens, WKWebView container (one `WKWebsiteDataStore(forIdentifier:)` per host, HTTP CONNECT proxy for tailnet hosts), bridge handler, Keychain, VisionKit/AVFoundation scanner, ASWebAuthenticationSession login, lifecycle, S0 self-check. `Info.plist` (ATS: only `NSAllowsArbitraryLoadsInWebContent` + `NSAllowsLocalNetworking`), `PrivacyInfo.xcprivacy`. | **Mac only** (iOS SDK) |
| `tsbridge-ios/` | iOS overlay of the shared Go package: `FetchDirect` (native requests to hosts the node does not carry, on Go sockets, allowlisted) + tests. Build tag `!android`. | Go (Linux tests) |
| `scripts/stage-tsbridge.sh` | Copies `../android/tsbridge` (read only) + the overlay into a staging dir. | any |
| `scripts/check-tsbridge-ios.sh` | Linux/Mac: FetchDirect tests, `GOOS=ios GOARCH=arm64` compile gate, Android build unaffected, license list → `App/Resources/licenses-go.json`. | Linux |
| `build-xcframework.sh` | `gomobile bind -target ios/arm64,iossimulator/arm64 -iosversion 18.0 -tags ts_omit_logtail` → `Frameworks/Tsbridge.xcframework`. | **Mac only** |
| `project.yml` | XcodeGen spec (app target, local package, xcframework). `Polyforge.xcodeproj` is generated. | Mac |
| `scripts/mac-build.sh` | **The one command**: xcframework → `swift test` → `xcodegen` → `xcodebuild` (automatic signing) → install → launch. | Mac |

## On Linux (lane machine)

```sh
. ~/.local/swift-env.sh                       # swift.org Swift 6.4.3 in ~/.local/swift (signature-verified)
cd V/ios/PolyforgeCore && swift test          # 66 tests; the shim test runs the JS in node
. ~/.local/pf286-android-env.sh               # Go 1.27
cd V/ios && unshare -n sh -c 'ip link set lo up && exec "$@"' netns ./scripts/check-tsbridge-ios.sh
```

`swiftc -parse App/Sources/*.swift` is the only check possible for the app layer on Linux (syntax, no types).

## Mac prerequisites

| What | Detail |
|---|---|
| Mac | Apple silicon or Intel, a macOS version the chosen Xcode supports |
| Xcode | **16 or newer** (iOS 18 SDK). It must also support the iPhone's iOS version (an iPhone on iOS 26/27 needs the matching Xcode 26/27 — install the current App Store Xcode). Open it once to finish installing components, then `sudo xcode-select -s /Applications/Xcode.app` |
| Homebrew | https://brew.sh — `mac-build.sh` installs `xcodegen` and `go` with it if missing (Go ≥ 1.21 downloads go1.27.4 itself, as go.mod asks) |
| Apple ID | **free is enough for S0** (no paid program, no TestFlight). Xcode → Settings… → Accounts → **+** → Apple ID → sign in. Select the "(Personal Team)" entry → **Manage Certificates…** → **+** → **Apple Development** |
| iPhone | iOS 18+, USB cable. Unlock, tap 「信任此电脑」 |
| Developer Mode | iPhone 设置 → 隐私与安全性 → 开发者模式 → 打开 → 重新启动 → 解锁后确认「打开」. (The switch appears after the iPhone was connected to Xcode once; if missing, run the build script once, then look again.) |

### Getting the sources onto the Mac

V is not a git repository. Copy `ios/` and `android/tsbridge/` keeping their relative layout (the scripts find the Go
package at `../android/tsbridge`), e.g. the tarball from the lane handoff:

```sh
mkdir -p ~/polyforge-ios && tar -xzf polyforge-ios-src.tgz -C ~/polyforge-ios
cd ~/polyforge-ios/ios
```

## Build + install (Mac)

```sh
cd ~/polyforge-ios/ios
./scripts/mac-build.sh
```

- Team: detected from the single "Apple Development" certificate; otherwise `TEAM_ID=XXXXXXXXXX ./scripts/mac-build.sh`
  (the 10-character id is shown in Xcode → Settings → Accounts → the team, or in the certificate's OU).
- If Xcode says the bundle id is not available for a free team: `BUNDLE_ID=dev.polyforge.ios.<yourname> ./scripts/mac-build.sh`.
- First launch fails with "untrusted developer": iPhone 设置 → 通用 → VPN与设备管理 → 开发者 App → 你的 Apple ID →
  **信任**, then tap the Polyforge icon.
- **Free Apple ID limits**: the app stops opening **7 days** after signing — run `./scripts/mac-build.sh` again
  (data and Keychain stay). At most 3 sideloaded apps per device, 10 new app ids per 7 days.
- Rebuild quicker: `SKIP_GO=1 SKIP_TESTS=1 ./scripts/mac-build.sh`. Build only: `NO_INSTALL=1`.
- Xcode instead of the script: run the script once (or `./build-xcframework.sh && xcodegen generate`), open
  `Polyforge.xcodeproj`, Signing & Capabilities → Team → your Personal Team, select the iPhone, ⌘R.

## S0 on-device checklist (plan-ios §8.2)

Current hosts (dev.26) do **not** accept `platform: "ios"` yet (host change H1, not in this lane): pairing shows
「这台主机还不支持 iPhone 配对…」. S0 therefore uses the built-in **self-check**, which needs no pairing.

| # | Tap | Expect / record |
|---|---|---|
| 1 | Open Polyforge | Empty host list, 「扫码添加」「手动填写」, gear top right |
| 2 | ⚙ 设置 → Tailscale 连接方式 = 内置 → **登录 Tailscale** | System login sheet opens; log in with the **host's** Tailscale account; the sheet closes by itself and 状态 shows 已连接 + account (S0 #1, #2). If it does not close, note it and close it by hand |
| 3 | 设置 → 诊断 → **S0 自检**; tailnet 地址 `https://polyforge.tailaf005a.ts.net/app/`; 直连地址: a LAN or public `http://IP:端口/app/` of a host (optional) → **开始自检** | Items `node.running`, `tailnet.probe`, `tailnet.fetch`, `proxy.listening`, `tailnet.web`, `bridge.shim`, `direct.fetch`, `direct.web`, `cookie.attributes` — all green is S0 #3–#7, #12, #13. The preview shows the host page. If iOS asks for 「本地网络」, note when, and allow (S0 #10) |
| 4 | **复制 JSON** → paste into a note/chat and send it back | `pf-ios-s0-selfcheck/1` JSON (no credentials, cookies or login links) |
| 5 | Home screen, wait **20 s**, reopen → S0 自检 again → 复制 JSON. Then wait **2 min**, reopen, again | `lastBackgroundCycle` (granted background seconds, node closed or not) and the restart time (S0 #8) |
| 6 | Start the self-check, then turn Wi-Fi off (cellular) while it runs; run again on cellular | No 70 s hang; `proxyEvents` shows the tunnels (S0 #9) |
| 7 | Run once with the official Tailscale app's VPN **off**, once **on** | Compare both JSONs (other VPNs, S0 #11 partly) |
| 8 | 扫码添加 → scan the host's **address** QR (设置 → 对外访问, the one labelled 「不是配对码」) | Hint 「这是主机网址…不是配对码…」 and a button to fill 「手动填写」 |
| 9 | 扫码添加 → scan a **pairing** QR (主机 设置 → 对外访问 → 手机 → 添加手机) → 添加 | With a dev.26 host: 「这台主机还不支持 iPhone 配对…」 (the claim reached the host through Go). With a host that has H1: the page opens logged in |
| 10 | 设置 → 诊断 → **复制诊断信息** → send | `pf-ios-diag/1` JSON |
| 11 | (optional) Xcode → Window → Devices and Simulators → the iPhone → Open Console, filter `Polyforge` | Crash / memory notes (S0 #11) |

Judgement (plan §8.2): `tailnet.web` (proxy route + credential) and the restart in row 5 must work; otherwise v1 ships
the fallback mode 「使用 iPhone 上的 Tailscale App」 only (I18).

## What only a Mac can tell (not verified on Linux)

The app layer has never been compiled: Swift type-checking against the iOS 18 SDK, gomobile's exact Objective-C/Swift
names (`GoBridge.swift` header comment), WebKit honouring `ProxyConfiguration.applyCredential` (fallback: the 407
challenge handler in `HostPage`), HttpOnly/SameSite surviving `WKHTTPCookieStore`, VisionKit availability, background
time, and signing with a free team. Expect a first round of compile fixes on the Mac.

## tsbridge ownership

`V/android/tsbridge` belongs to the Android lane; the iOS side only reads it and adds `tsbridge-ios/` at staging time.
Two small changes are proposed to the Android owner (lanes/D26-dist/IOS1/handoff.md): move `fetch_direct.go` into
tsbridge, and add `netroute_ios.go` (`NetworkChanged` → `netmon.UpdateLastKnownDefaultRouteInterface` on iOS, which
needs `netroute_other.go`'s tag to become `!android && !ios`). Until then iOS netmon reads the BSD routing table itself.
