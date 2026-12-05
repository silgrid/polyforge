# Polyforge Connection Lab（v0.3.0）

这是 #286 的 Capacitor iPhone 连接和会话同步实验。手机直接连接用户输入的 Mac/Linux 工作站 HTTPS origin。界面提供连接、Pi Web 密码登录、会话列表和单会话订阅，方便检查生命周期和平台存储行为。

## 本地验证

在本目录运行，依赖 Node.js 22.12+ 或 24+ 和 `openssl`。

```sh
npm ci --include=dev
npm test
npm run ios:sync
```

`npm test` 会生成临时测试证书，启动回环 HTTPS 模拟端点，并在结束时关闭服务、清理证书。测试使用 Node 代替 Swift 网络层，覆盖 Capacitor JS 桥接、Cookie 登录与过期、前后台断流与同步、租约续期与停止、主动取消、EOF 重连、`404`／`410`、迟到响应、SSE 分块和地址存储。租约的后台停止及重连顺序另有模拟时钟测试。`ios:sync` 生成 Web build 并将它和插件配置复制到 iOS 工程。

当前在 Linux 验证了上述两步。Xcode 编译、签名、iOS 上的 TLS 和 Cookie 行为、局域网授权、真实 App 生命周期及真实 Pi Web 联调仍待 Mac/iPhone 验证。

## Mac 和 iPhone 联调

1. 在 Mac 上安装 Xcode 26 和 Node.js，执行 `npm ci --include=dev`、`npm run ios:sync`、`npm run ios:open`。在 Xcode 给 `App` target 选择 Signing Team 和已连接的 iPhone（iOS 15+）。如果开发团队无法使用默认 bundle identifier，可在 Xcode 里为该设备的本地签名更换它。按设备提示启用 Developer Mode，然后 Run。
2. 输入手机可达的工作站 `https://主机名[:端口]`。证书 SAN 必须匹配该主机名或 IP，证书链须受 iPhone 信任。如果 Pi Web 在反向代理后，确认工作站接受此 Host（例如 `PI_WEB_HOSTNAME` 或 `PI_WEB_ALLOWED_HOSTS`），HTTPS 转发和 SSE 透传均已配置。内网连接按 iOS 提示授权本地网络访问。
3. 点击 **Connect**，需要认证时输入 Pi Web 密码。选择一个已有会话，观察状态从 `opening` 变为 `live`。在 Pi Web 访问日志中确认 `POST /api/agent/[id]/lease` 立即发出，随后每 30 秒续期。切到后台并等待超过一个续期间隔，确认续期停止。回前台后观察列表重新同步、订阅和续期恢复。点 **Cancel subscription** 后再次切换前后台，列表应刷新，订阅应保持 `off`。在已有 Pi Web 会话上打开事件流可能启动该会话的 Agent。取消订阅会关闭客户端读流并停止续期。
4. 勾选 **Remember workstation address** 后强制退出并重新打开。UI 应只预填地址。连接需要密码的工作站时应再次出现登录提示。取消勾选并重新打开，预填地址应消失。

### 用 HTTPS 模拟端点替代工作站

在可信局域网上，选择手机能访问的 Mac/Linux 局域网 IP，提供匹配目标主机名或 IP 的证书和私钥，由 iPhone 已信任的 CA 签发。`--host` 默认绑定 `127.0.0.1`。做手机联调时，把下面的 `192.168.1.20` 换成本机局域网地址。

```sh
npm run mock:https -- --key /path/to/test-key.pem --cert /path/to/test-chain.pem \
  --host 192.168.1.20 --port 8443 --ttl-ms 60000
```

手机连接对应 HTTPS origin，使用模拟密码 `lab-only`。**Demo session** 会保持心跳。**Stream closes once** 第一次连接后断开，应先同步列表再自动重连。**Expired subscription (410)** 应显示订阅过期、刷新列表并清除选择。Cookie 到期后，前台订阅会在下一次定期同步时进入登录状态，也可切到后台再返回触发检查。

## 网络、存储与共享 React 入口

- `src/pi-web.js` 接收可注入的 transport，封装 `GET/POST /api/web-auth`、`GET /api/sessions?summary=1`、`GET /api/agent/[id]/events` 和 `POST /api/agent/[id]/lease`。SSE `connected` 标记订阅就绪。事件静默或流结束时，控制器复查认证、刷新列表并按退避重订。订阅活跃时，控制器每 30 秒检查认证和列表，`agent_start`／`agent_end` 也会触发同步。
- Pi Web 分别处理 SSE 与租约。移动端在前台收到所选会话的 `connected` 帧后立即续租，之后每 30 秒续一次。退后台、取消或断开时，移动端关闭 SSE、取消进行中的请求并停止续租。Pi Web 的租约接口只提供续期。已经收到的续租仍有效，服务器按配置的空闲超时回收会话。回前台先同步列表，再打开 SSE，收到 `connected` 后恢复续租。
- `src/platform.js` 负责 Capacitor App lifecycle、Preferences 和原生桥接。iOS 使用每个连接独立的 ephemeral `URLSession`，沿用系统 TLS 校验、限制固定 API 路径并拒绝重定向。密码只用于提交，认证 Cookie 随断开或进程结束丢弃。iOS Preferences 中唯一的实验字段是用户主动选择记住的 HTTPS origin。会话数据和订阅选择保留在运行内存中。
- `src/main.jsx` 是实验 React 入口。后续可把 `src/platform.js` 的实现适配到 `../client/src/shared/contract.ts` 的 transport，再打包该客户端的静态 React renderer。当前实现覆盖连接、列表和订阅这些接口。共享 renderer 可以把产物目录设为 Capacitor `webDir` 后运行 `npx cap sync ios`，复用原生工程和桥接。当前构建的 `webDir` 为 `dist`。

实验的运行方式与验收在本页维护。现有 Pi Web API 和工作站配置契约沿用仓库原有文档。
