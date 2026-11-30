# #286 iPhone 验收交接

## Mac → iPhone

1. 将当前 `mobile/` 工作树交给设备所有者，包含 `ios/` 和 `package-lock.json`。本次验收时这些文件尚未被 Git 跟踪。Mac 上使用已装好 iOS 平台支持的 Xcode 26 和 Node.js 22.12+ 或 24+，在 `mobile/` 运行以下命令。

   ```sh
   npm ci --include=dev
   npm run ios:sync
   npm run ios:open
   ```

2. 用 USB 连接并解锁 iPhone，在手机上确认信任。Xcode 选 `App` target → **Signing & Capabilities**，启用自动签名并选已有 **Team**。若默认 bundle ID 冲突，在本机改用唯一 ID。选 `App` scheme 和这台 iPhone，按提示启用 **Developer Mode**（iOS 16+），然后按 **Run**。若 Xcode 还没有可用的 Team，由所有者在 Xcode 登录自己的 Apple Account。 [Apple 真机运行](https://developer.apple.com/documentation/xcode/running-your-app-in-simulator-or-on-a-device) · [Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)
3. 手机连到可访问 Workstation 的网络。使用设备已信任且证书 SAN 匹配的 HTTPS origin。在 App 点 **Connect**，授权本地网络（如提示），用该 Workstation 的 Pi Web 密码登录，然后选一条可用于验收的已有会话。看到 `Subscription: live` 后让 App 留在前台约 35 秒，再切后台约 35 秒，最后切回前台。从现有 HTTPS 入口的访问日志确认首次和定期 `POST /api/agent/[id]/lease`、后台无续租、回前台按认证 → 列表 → SSE → 租约的顺序恢复。点 **Cancel subscription** 后再次切换前后台，列表应刷新，订阅保持 `off`。 [README 的 HTTPS 和 fixture 说明](README.md)
4. 勾选 **Remember workstation address** 并连接，再强制退出并打开 App。确认只预填地址，点 **Connect** 后仍需登录。取消勾选，确认再启动时地址为空。回传 iOS/Xcode 版本、`live` 与 `off` 状态、各阶段去掉凭据和真实会话 ID 的请求时间戳及状态码。

## Linux 验收证据

- `npm test` 通过 8/8。使用 Node 调用 Capacitor JS 桥接和回环 HTTPS fixture，覆盖 Cookie 登录与过期、SSE 断开和重连、前后台订阅、续租和地址存储。`npm run ios:sync` 成功构建 Web 产物并同步 `App` 和 `Preferences` 插件。 [HTTPS 测试](test/https.test.js)
- 使用本机 Workstation 镜像 `f72560bf898d` 内置的 Pi Web（包版本 `0.2.0-dev.0`）和 Pi harness。在 `--network none` 容器中用一次性密码、合成会话和 Node HTTPS 反代运行现有 mobile JS 传输与控制器。收到 `Secure`/`HttpOnly` Cookie、认证列表、SSE `connected`、首次与定期租约 HTTP 200。测试通过 Node 桥接替身触发 App 状态事件，续租间隔缩为 1 秒。后台关闭流且无请求，回前台顺序为 `GET /api/web-auth` → `GET /api/sessions?summary=1` → `GET /api/agent/[id]/events` → `POST /api/agent/[id]/lease`。主动取消后保持无 SSE 和租约，断开再连接需重新登录。
- Linux 静态解析通过。`App` target 的 Swift 源包含 `WorkstationPlugin.swift`，资源包含隐私清单和同步后的 Web 资源，`Main.storyboard` 与 `SceneDelegate` 接到 `LabViewController` 注册插件。SwiftPM 引用 `CapApp-SPM`，目标配置为 iOS 15.0、自动签名，`Info.plist` 声明了本地网络用途。 [Xcode 工程](ios/App/App.xcodeproj/project.pbxproj) · [原生桥接](ios/App/App/WorkstationPlugin.swift) · [Capacitor SwiftPM 8.6.3](https://github.com/ionic-team/capacitor-swift-pm/releases/tag/8.6.3)

当前主机是 Linux，未发现 Xcode、可用的 iPhone 连接或配对服务。Xcode 编译、签名安装、iOS 系统 TLS 与 Cookie、本地网络授权、真实设备前后台和 Preferences 行为均待上述真机步骤确认。
