# Polyforge 主页（polyforge.silgrid.ai）

静态中文主页、`/verify/` 校验页和一行安装脚本 `install-mac.sh`。页面没有外部请求（无 CDN 字体、脚本、统计），在 VM Caddyfile 的 CSP（`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`）下工作；浅色／深色跟随系统，手机可用。方案见 plan-distribution v2 §3.1、§5.3。

## 构建

```sh
node site/build.mjs --mac-envelope manifest-<版本>.json [--android-envelope android-manifest-<版本>.json] --public-key dev.pem --out <目录> \
  [--channel dev] [--dl-origin https://dl.polyforge.silgrid.ai] [--site-origin https://polyforge.silgrid.ai]
```

- 只用 Node 24 标准库，不联网。先用公钥验签信封 `{key, payload, signature}`，再读 payload；版本、下载链接、大小、sha256 都来自 payload，页面里没有写死的版本。
- 输出：`index.html`、`verify/index.html`、`404.html`、`style.css`、`copy.js`、`favicon.svg`、`install-mac.sh`、`SHA256SUMS`。输出目录必须不存在或为空。
- 发布顺序：主页最后上线（plan v2 §4.4），所以脚本里钉的版本永远已经在 dl 上。

- 下载按钮用固定地址 `<dl>/channels/<频道>/mac/latest`、`…/android/latest`（下载站 302 到频道上线签名清单当前指向的带版本文件，见 R/vm/PROVISION.md「Stable "latest" URLs」）；按钮文字、版本、大小、sha256 仍取自信封，按钮下方显示固定地址。`/verify/` 页仍链接带版本的文件（它校验的就是那一个文件）。
- 下载区分两个频道：**stable**（正式版，目前固定显示「正式版尚未发布，可先使用开发版」）和 **dev**（Mac 应用 + `install-mac.sh` 命令；给了 `--android-envelope` 时再列 Android APK，否则显示「Android 版尚未发布」）。正式版上线时再给 build.mjs 加 stable 的信封参数。

### 依赖的信封字段（`mac/manifest-<版本>.json`）

| 字段 | 要求 |
|---|---|
| 信封 | 恰好 `key`、`payload`、`signature` 三个键；`key` = `<频道>-` + 公钥 DER（SPKI）sha256 的前 16 位十六进制；`signature` 是对 payload 原始字节的 Ed25519 签名（64 字节，Base64） |
| `schema` | `2` |
| `kind` | `"mac-app"` |
| `channel` | 等于 `--channel` |
| `version` | `X.Y.Z` 或 `X.Y.Z-<词>.<数字>` |
| `published` | ISO 时间 |
| `arch` | `"arm64"` |
| `file` | `[A-Za-z0-9][A-Za-z0-9._+-]*.zip`，位于 `<dl>/channels/<频道>/mac/` |
| `size` | 正整数，≤ 1 GiB |
| `sha256` | 64 位小写十六进制 |
| `minMacOS` | 如 `"14.0"` |
| `signing` | `"adhoc"` 或 `"developer-id"`（决定页面上的首次打开说明） |

### Android 信封字段（`android/manifest-<版本>.json`，可选）

| 字段 | 要求 |
|---|---|
| `schema` / `kind` / `channel` | `2` / `"android-apk"` / 等于 `--channel` |
| `version` | 频道版本，`X.Y.Z`、`X.Y.Z-<词>.<数字>` 或再加一段 `.<字母数字>`（如 `0.3.0-dev.25.s0`） |
| `published` | ISO 时间 |
| `file` | `[A-Za-z0-9][A-Za-z0-9._+-]*.apk`，位于 `<dl>/channels/<频道>/android/` |
| `size`、`sha256` | 同 Mac |
| `versionCode` | 正整数 |
| `versionName` | 可选，`[0-9A-Za-z.+-]{1,64}`（页面显示它，缺省显示 `version`） |
| `minSdk` | 21–99 的整数（页面换算成 Android 版本号） |
| `certSha256` | 可选，APK 签名证书 SHA-256（只在 `/verify/` 显示） |

payload 用紧凑 JSON（`JSON.stringify`）；`install-mac.sh` 运行时在 payload 里按 `"kind":"mac-app"`、`"version":"…"`、`"file":"…"`、`"size":N`、`"sha256":"…"` 查找（会先去掉空白）。

## install-mac.sh

源文件 `site/install-mac.sh` 是模板：`build.mjs` 填入 `PF_*` 钉值和公钥，并把 `workstation/channel/segfetch.sh` 里 `BEGIN/END segfetch-lib` 之间的函数原样内联。生成的脚本约 410 行（下载器约 250 行），超出 plan 预估的 200 行；没有压缩或删注释，便于审阅。

| 项 | 行为 |
|---|---|
| 检查 | macOS；`uname -m` 为 arm64，或 `sysctl hw.optional.arm64` 为 1（Rosetta 下的终端）；`sw_vers` ≥ `minMacOS` 的主版本；`PF_APP_DIR`（默认 `/Applications`）可写，否则提示 `PF_APP_DIR=~/Applications`；从不 sudo |
| 信封 | 取 `mac/manifest-<版本>.json`（不可变文件，不取会移动的 `manifest.json`），核对 key id 和上表字段与钉值一致。本机 `openssl pkeyutl -rawin` 能校验 Ed25519 时同时验签（失败即退出）；macOS 自带的 LibreSSL 不能，脚本明说「未校验签名」，信任依据是 HTTPS 加钉住的 sha256 |
| 下载 | 内联的 segfetch：10 条 HTTP/1.1 连接，`~/Library/Caches/Polyforge/install/<file>.d/` 里分段续传，核对大小和 sha256；缓存里已有正确的 zip 就跳过下载 |
| 安装 | `ditto -x -k` → 只允许 `Polyforge.app` 一项 → `codesign --verify --deep --strict` → `pgrep -x Polyforge` 时 `osascript` 请它退出，最多等 120 秒（本机主机正在运行时应用先停它，最多约 90 秒） → 旧应用改名 `Polyforge.app.previous-<UTC>` → 装入新应用 → 删除旧应用；任何失败（含 Ctrl-C）都把旧应用放回原处 |
| 不做 | 不改系统设置，不碰 Kiri 和卷，不运行 `xattr`（curl 下载的文件本来就没有隔离标记） |
| 演练 | `sh install-mac.sh --dry-run` 或 `curl … | sh -s -- --dry-run`：做全部检查和信封核对，打印将执行的步骤，不下载、不改动 |

整个脚本包在 `main "$@"` 里，`curl | sh` 下载不完整时不会执行半截脚本。

## 测试

```sh
node --test site/test/build.test.mjs
unshare -n sh -c 'ip link set lo up && exec "$@"' netns site/test/install-mac.test.sh
PLAYWRIGHT_BROWSERS_PATH=<playwright 浏览器目录> unshare -n sh -c 'ip link set lo up && exec "$@"' netns node site/test/smoke.mjs
```

- `build.test.mjs`：页面和脚本的钉值、`SHA256SUMS`、各种坏信封被拒绝，并按 `/verify/` 页上的命令原样用 OpenSSL 3 验一次签。
- `install-mac.test.sh`：用桩替代 `uname`、`sw_vers`、`sysctl`、`ditto`、`codesign`、`pgrep`、`osascript`、`open`、`xattr`，下载站是 `workstation/channel/test/test-server.mjs`；在 dash、`bash --posix` 下运行（`INSTALL_TEST_SHELLS` 可加 bash 3.2 包装）。
- `smoke.mjs`：用 `client/` 已安装的 Playwright，按生产 CSP 加载每个页面（浅色／深色 × 桌面／手机），断言没有控制台错误、失败或越域请求、CSP 违规和横向溢出，复制按钮复制的是安装命令。`SMOKE_SHOTS=<目录>` 保存截图。
- `test/fixture.mjs` 只为测试生成一次性 Ed25519 密钥和信封；正式签名工具是 `workstation/channel/envelope.mjs`。

## 只能在真 Mac 上验证

- `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh` 在 macOS 14/15 的 `/bin/sh`（bash 3.2）下完整跑通；装好的应用首次打开不弹 Gatekeeper，`xattr -l /Applications/Polyforge.app` 没有 `com.apple.quarantine`。
- `/usr/bin/openssl version` 与脚本输出：LibreSSL 时应显示「未校验签名」，装有 OpenSSL 3 并在 PATH 前面时应显示「Ed25519 签名有效」。
- 真实 `ditto`、`codesign --verify --deep --strict`（ad-hoc 包）、`pgrep -x Polyforge`、`osascript -e 'quit app "Polyforge"'`（应用正在运行、本机主机在跑时）。
- 大陆网络下 10 连接的实际速度；下载中 Ctrl-C 后重跑能续传。
- `/Applications` 由管理员账户和普通账户分别运行；普通账户应提示 `PF_APP_DIR=~/Applications`。
