# Polyforge Android

Native Kotlin shell + system WebView + an embedded Tailscale node (`tsbridge/`, gomobile-bound tsnet, no VpnService),
per `plan-android` (owner-approved A1–A20). Package `dev.polyforge.android`, app name 「Polyforge」.

- **S5/S6 (shell)**: host list, QR pairing (ZXing) and manual entry, device credential in the Android Keystore, device
  login → CookieManager → host page, the origin-restricted bridge (`platform`, `version`, `onBack`, `reauth`,
  `setThemeSource`: the page's canvas, 雾青's among them, colours the area behind the system bars while the page shows,
  icons by contrast, `SystemBars`), back button, file chooser, WebView policies, version gate, revoked/unauthorized handling.
- **The page down to the screen's edge (rc.2, #366)**: a page that calls the bridge's `onBottomInset(listener)` says it
  pads its own bottom; only then is the WebView laid under the navigation bar, and the page hears the bar's height in
  CSS pixels (`PageEdge`). Each new document starts undeclared, so an older host page keeps the WebView above the bar.
- **The keyboard over the page (#697)**: a page that calls `onKeyboard(listener)` makes room for the keyboard itself:
  the WebView keeps its size under it, and the page hears the height the keyboard ends at once, as it starts to move
  (`imeAnimationTarget`; 0 when it goes), and slides its composer there. A page that does not call it has the WebView
  padded by the keyboard on every frame, and the bar's height as far as the keyboard leaves it. The WebView itself
  never sees the keyboard's inset nor the bar's (`WebShell`): from M139 on it would shrink its visual viewport by the
  one, from M144 on hand the page the other as its safe area, once more.
- **Saving, sharing, the clipboard (dev.30 M-BRIDGE, owner Q3)**: the bridge's `saveFile` / `share` stream a file to
  the shell as a header, ArrayBuffer messages (≤ 256 KiB) and an end (`Transfers`, `SavePolicy.kt`); a host route
  (the active origin's `/api/` only) is read by the page itself, with its own login and way to the host, so the shell
  never sends the page's cookie. `Saves.kt` writes MediaStore Downloads (Android 10+, no permission; 8–9: the public
  Download directory with WRITE_EXTERNAL_STORAGE, asked on the first save) and shows 「已存到「下载」 · <name>」 with
  「打开」 (ACTION_VIEW); a share goes through the FileProvider (`cache/shared/`) or as text. `readClipboard` reads
  ClipboardManager only within 1.5 s of a touch on the page (`ClipboardGate`). The DownloadListener hands an older
  page's `<a download>` of a host route back to the page and decodes `data:` natively (a `blob:` one cannot be read:
  the page's CSP keeps fetch to 'self').
- **Embedded Tailscale (S9, A20 = go)**: the default 「Tailscale 连接方式」 (「使用手机上的 Tailscale App」 is the fallback).
  Started on demand (a tailnet host opened, 「登录 Tailscale」); closed 10 min after the app leaves the foreground
  (设置 → 后台, 1–60 min), never while 「后台保持连接」 (default off) runs its foreground service (`KeepAliveService`,
  type specialUse, persistent notification). The service follows that setting alone, whatever carries the hosts (typed
  addresses, the phone's Tailscale app), so alerts are read in the background too; its notification's 「停止」 turns the
  setting off.
  Login link in a Custom Tab, back to the shell when the node runs; device approval and key expiry (7-day warning)
  prompts; logout; ProxyController reverse bypass so only tailnet hosts go through the local proxy (the WebView's 407
  answered in `WebShell`); the native client reaches tailnet hosts through the node itself (`TsTransport` →
  `Tsbridge.fetch`); AND4: the page is never reloaded to reconnect — `ConnectionWatch` (`Reconnect.kt`, pure, JVM
  tests) debounces default-network callbacks, closes stale proxy tunnels on a real change, probes through the node and
  reports a recovery only when a probe fails (error state with 「重试」 after 3 failures, which goes on probing 10 s
  after each failure while the app is in front, looks at once when it comes back to the front, and leaves by itself once
  the host answers: a good page is kept, one whose main frame had failed is reloaded, as often as it takes, #714) — a
  loaded page shows the recovery in its own connection bar (CONN-BAR: the bridge's `onConnection`; the page back online
  or in front, or its terminal's 「重新连接」, calls `retryConnection` to probe now; no native bar over the page), the
  loading screen says
  「网络有变化，正在恢复连接…」 while no page is loaded; no checks
  while in the background (Android 15+ blocks a background app's network); every trigger lands in 复制诊断 (`reconnect`, `networks`); a host's 403 on a tailnet address is
  explained as D2 (another Tailscale account).
  ANDLOAD: opening a host shows a native loading screen until the page's first screen (`PageLoad.kt`, pure, JVM
  tests): steps 连接 Tailscale / 登录主机 / 下载主机页面 (bytes and speed through the proxy's tunnels) / 启动页面, the
  seconds waited, 「返回主机列表」 at any time. It ends on the page's boot marker (`data-pf-boot="ready"`; a dev.26 page
  without the guard at its load event), or with the reason, 「重试」 and 「返回主机列表」: the fatal marker, 60 s without
  a byte, 60 s loaded but not started, 10 min in the foreground. Only a document the shell saw start after its latest
  navigation counts (the bridge's hello); nothing is decided from a fixed wait. The resume check never reloads a page
  that is still loading. The host version gate is the device API (`HostApi.TooOld`, dev.26), not the page.
  Every open has a number (`Opening.kt`, pure, JVM tests, #750): a login, a node or a pairing that answers after the
  user went back to the host list or on to another host is finished (its credential is kept) and leaves the screen
  alone. A page that is good or still downloading is shown again as it is; one that failed meanwhile is opened anew.
  `EmbeddedTs.kt` (Android glue), `Tailnet.kt` (pure rules), `TsNode.kt`, `TsLifecycle.kt`, `StateCrypto.kt`.
- **主机列表的状态 (dev.31 ANDSTATUS, `HostChecks.kt`, pure, JVM tests)**: each row's 在线 / 离线 · <reason> / 被拒绝 /
  检查中… comes from the device API's status probe (`GET /api/web-auth`, 5 s; a tailnet host through the embedded node).
  A probe without an answer is tried again (pauses 1, 2, 4, 4… s, up to 20 s) while the row says 检查中…, and only then
  says 离线 with the last reason; an answer (online, a refusal, TLS, the host's own error) settles at once. The host list
  looks at every host when it is shown, when the app comes back to it, when the embedded node's state changes (the
  rows of the tailnet hosts: its sentence, or a look once it is Running) and 2 s after network changes while it is
  shown; 「⋯ › 刷新状态」 looks at that host now (starting the embedded node if a tailnet host needs it). A new look
  replaces the one in flight. Before, one probe per trigger stood on the row, fired the moment the node turned Running
  (also after the background close), when the path to the host still needs a few seconds: 「离线 · 连不上主机」 for a host
  that opened fine (owner 12-05). Each attempt without an answer and its cause (the node's own error) land in 复制诊断
  (`reconnect`). 「⋮ › 改名…」 (#741) gives a host the user's own name (`HostStore.rename`), which stays on this phone
  and through a new pairing; the address stays under it, and an empty name goes back to the address.
- **Hosts at one address, previews (rc.1, #307 B21, B4)**: WebView cookies ignore ports, so two hosts at one address
  on two ports used to take each other's `pi_web_session` and every switch between them logged the device in again. A
  login's cookie is now also stored as `pi_web_session_<port>` at an origin with an explicit port (`HostApi.cookieNames`;
  the host reads that name first since dev.31, station `packages/identity/src/auth.ts`; an older host ignores it and the page's 401 reauth logs
  in as before). `DeviceAuth.holds` keeps, in memory, which host's login each place in the WebView holds (the host name's
  plain cookie, an origin's port cookie) and until when (its Max-Age): opening or switching to a host whose own login is
  still there, with more than 5 min left, needs no device login (`HostSwitch.Plan.Show`); a login the host ended meanwhile
  is a 401 the page's reauth answers. Revoking or removing a host clears what its cookies
  held, the host name's plain cookie included. After a restart the first open logs in, as before. A preview of the active host
  (`/preview/<port>/`, dev.31 PREVIEW; `Origins.isPreviewPage`, the Mac app's rule) opens in `PreviewActivity`: a WebView
  of its own, not exported, no bridge, no file access, no permission, no new window, with the host page's login (the
  global CookieManager) and the embedded node's proxy (process-wide); it stays on that host's `/preview/` pages, other
  http(s) links go to a Custom Tab, a host with its certificate pinned is verified as the host page is, back goes back and then closes
  it; the render process the app's WebViews share going away closes it (the host page recovers as before). Before, a
  preview went to a Custom Tab, which had no login (and, through the embedded node, no way to the host).
- **告警通知 (rc.2, `AlertWatch.kt` pure with JVM tests, `AlertPoller.kt`)**: while the app runs — in the foreground, or in
  the background while 「后台保持连接」 keeps the process — it reads every paired host's `GET /api/alerts` once a minute (the
  first read 5 s after the start) with the shell's own login (`DeviceAuth.cookie`: the latest device login's cookie while
  more than 5 min is left, else a new login, which the WebView gets too, so the page and the shell never log each other
  out; a 401 logs in once more). Logins wait for each other only at one host name, so a host that is away holds up no
  other. While alerts are muted or off and none is in the shade, no host is read. Each open record not in the shade is
  posted on channel 「告警」 (heads-up, tag
  `alert:<host>:<cell>:<record>`), each shown one a read Cell no longer lists is cancelled and replaced by a quiet
  「已恢复 · …」 on channel 「告警已恢复」 (gone after an hour). The shade is the only memory: a restart neither loses nor
  repeats a notification. A host away, a Cell that could not say (an AIHub before alerts, a failed read) or a host before
  `/api/alerts` changes nothing. 设置 → 告警通知: on (default) or off, 静音 1 小时 / 8 小时 / 取消静音 (per phone; once the
  mute ends, what is still open is posted); the notification permission is asked once at the first start with alerts on,
  then from the row. No push service: a phone whose process is gone hears nothing until the app runs again.
- **设置**: 「Tailscale 连接方式」, account / tailnet / node name / key expiry, 退出登录, node name before the first login,
  高级 → custom control server (Headscale tests), 开源许可 (generated, `Licenses.kt`), 复制诊断 (no secrets; `paths` says how the node reaches each tailnet host — `direct`, `peer-relay` or `derp` with its region, online, the last handshake's age, bytes each way — never an address: `tsbridge/paths.go`).
- **主机自己签发的证书 (#580, `PinnedCa.kt`)**: a remote host serves HTTPS with the one certificate it signed itself.
  Its pairing code is `…/app/pair#v1.<ticket>.<pin>`, `pin` that certificate's SHA-256 (base64url); before the ticket
  leaves the phone the app reads the certificate (`GET /api/devices/ca`, `HostApi.hostCa`, over a connection that
  verifies nothing and sends nothing secret) and keeps it only when its hash is the pin (else 「与二维码不符」, nothing
  sent); `hosts.json` keeps it per host (`ca`, PEM). From then on that host — and only it — trusts exactly that
  certificate, valid at the handshake; its hash is the whole decision, the host's name is never asked (a readdress
  keeps it, so its SAN can name an old address): the native client through `HttpUrlTransport(Tls.Pinned)` (the host
  name check skipped with it); the WebView in `onReceivedSslError`, where the certificate it hands over — or the
  chain the server sends to a handshake of the shell's own (`readChain`) when it carried none — must be the pinned
  one, and only then `proceed()`s (WebView remembers that for the host and that exact certificate). Any other
  certificate, or an expired or not-yet-valid one, is refused with a sentence naming a way that works (re-pair from
  a new code). 设置 → 主机证书 lists the pinned hosts with their fingerprints and 「移除信任」 (the host stays;
  WebView forgets the chains it accepted; its next open verifies the system's roots, which refuse the certificate
  it signs itself with). Not covered: a pinned host the embedded node would carry (its fetch verifies the system's
  roots: `Failure.PinnedViaEmbedded`, use the phone's Tailscale app), and a typed address (「手动填写」 has no pin:
  no trust on first use).
- **S0 spike screen** (`app/src/s0`, `S0Activity` + self-check): debug build types only, opened from 设置 → S0 自检 or
  by `s0/run-s0.sh`.

| Shell file (`app/src/main/kotlin/dev/polyforge/android/`) | What |
|---|---|
| `Origins.kt` | origins, the strict pairing-link parser (AH §3.1), manual address, navigation policy, 「明文」 rule |
| `HostApi.kt` | native client of the pairing/device API (AH §3), failures by `code`; `HttpUrlTransport` (system / pinned / reading TLS) |
| `PinnedCa.kt` | a host's own certificate: parse, pin, the fingerprint-only check, the native client's pinned TLS, reading a server's chain |
| `DeviceAuth.kt` | pair (QR / key), device login (one at a time per host name), revoke, remove, which host's login the WebView holds (`holds`); `CookieJar` interface |
| `PreviewActivity.kt` | a host's `/preview/<port>/` page in a WebView of its own (no bridge), with the host's login (rc.1 B4) |
| `CredentialStore.kt`, `KeystoreBox.kt`, `HostStore.kt` | `cred-<id>.enc` (AES-256-GCM, AAD per host), `hosts.json`, both in noBackupFilesDir |
| `ShellPolicy.kt` | back policy, WebView gate (≥126), file chooser split, QR decoder, bridge shim + messages |
| `WebShell.kt` | the WebView: settings, bridge for the active origin only, back question (300 ms), crashes, blank check, navigation generations + boot-marker probe |
| `Opening.kt` | which open the screen follows and whether the WebView's page is good (pure) |
| `PageLoad.kt` | the loading screen's model (ANDLOAD): steps, bytes, ready/fatal from the boot marker, stall / start / 10 min limits |
| `MainActivity.kt`, `Screens.kt`, `ScanScreen.kt` | Compose screens (hosts, scan/confirm/manual, settings) over the WebView |
| `HostChecks.kt` | the host list's look at each host (ANDSTATUS): retries without an answer, one look per host at a time, network-change re-look |
| `Theme.kt`, `Ui.kt`, `Symbols.kt` | AND4 look: the host page's tokens on Material 3 (light/dark), building blocks, Material Symbols icons |
| `AlertWatch.kt`, `AlertPoller.kt` | alert notifications: the read, what to post and what recovered, the mute (pure); the minute loop and the shade (`NotificationShade`) |
| `Reconnect.kt`, `KeepAliveService.kt` | connection watch + background policy (pure); 「后台保持连接」 foreground service |
| `ShellTestHooks.kt` | in-process seams filled only by `src/redroid` (TestHookActivity, RedroidApp test CA, Previews): the owner's debug APK has no test hook |
| `PolyforgeApp.kt` | stores, `AppSettings` (Tailscale mode, control server, node name, learned MagicDNS suffix), `WebCookieJar`, `api(origin)` |
| `EmbeddedTs.kt`, `Tailnet.kt` | the embedded node in the shell (start/stop, proxy override, transport, gates, diagnostics); pure rules (JVM tests) |
| `Licenses.kt` | 开源许可: merges the generated `assets/licenses/{go,maven}.json` |

| Path | What |
|---|---|
| `tsbridge/` | Go module (own `go.mod`, keeps tailscale.com out of pf): tsnet node (`tsbridge.go`: login state, account/key expiry via `OnState`/`NodeJSON`, logout, default route from Kotlin), local HTTP/CONNECT proxy for the WebView (`proxy.go`: 127.0.0.1, random Basic credential, host:port allowlist, CONNECT retry ≤ 8 s, diagnostics), `fetch.go` (the native client through the node; a failed dial is retried within the request's timeout, the request sent once, rc.1 B15), Kotlin-backed state store, Kotlin interface list. `integration_test.go` runs against Tailscale's testcontrol. `cmd/s0-testhost`, `cmd/e2e-forward` = test hosts for the private tailnet; `tools/golicenses` = license list. |
| `build-aar.sh` | `gomobile bind` → `build/tsbridge/tsbridge.aar`, reproducible (sources staged at a fixed path; byte-identical across checkouts and caches), `-tags ts_omit_logtail`, 16 KB alignment gate (readelf), arm64-v8a + x86_64, `-javapkg dev.polyforge`; writes `build/tsbridge/licenses-go.json`. |
| `app/` | The shell. Build types: `debug` (arm64-v8a, phone, Tailscale control) and `redroid` (x86_64, trusts a test CA given with `-Ppf.testCa=`; never shipped). |
| `s0/redroid.sh` | Local test device: Redroid Android 15 + Headscale 0.29.8 + test hosts on one Docker network (`up` / `status` / `down`). |
| `s0/run-s0.sh` | S0 end to end on Redroid: build, fresh install, login via Headscale, self-check, background/foreground cycle, TLS-mismatch refusal, screenshots. |

## Toolchain

```sh
../../tools/android-env.sh install   # once per machine: downloads what is missing (sha256 checked), skips the rest
. ../../tools/android-env.sh         # every shell: JDK 21, SDK 36 (build-tools 36.0.0, NDK r28c), Go 1.27.4 (GOTOOLCHAIN=local)
```

Linux x86_64 only; the versions are pinned in that script, the tools land in `~/.local/jdk-21`, `~/.local/go1.27` and
`~/Android/Sdk`. Gradle 9.6 comes with `gradlew`, gomobile with `tsbridge/go.mod`. The script puts Go 1.27 first on
PATH: compute an AIHub content digest in a shell that has not sourced it, or the digest changes.

## Build

```sh
./build-aar.sh                                   # both ABIs (ABIS=android/amd64 for Redroid only)
./gradlew :app:testDebugUnitTest :app:assembleDebug          # phone APK: app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRedroid -Ppf.testCa=$WORK/ca/ca.crt   # Redroid APK
# Go unit + integration tests (testcontrol; netmon needs one non-loopback interface up, hence the veth pair)
(cd tsbridge && unshare -n sh -c 'ip link set lo up && ip link add pf0 type veth peer name pf1 && ip addr add 10.77.0.1/24 dev pf0 &&
  ip link set pf1 up && ip link set pf0 up && exec go test -race -tags ts_omit_logtail ./...')
```

### Dev APK

开发版 APK 用同一构建，只加一个 Gradle 属性 `-Ppf.devVersion=<X.Y.Z-dev.YYYYMMDD.N>`（N 1..99，N>99 拒绝）派生；
不带属性时默认构建与正式应用名不变：

- applicationId `dev.polyforge.android.dev`，应用名「Polyforge Dev」，与正式版并存；
- versionName 即传入的开发版号，versionCode = `YYMMDD×100+N`（版本日期后六位 × 100 + N）；
- 复用 `debug` 构建类型与默认 `~/.android/debug.keystore`，`android-pin.sh` 记 `signing=debug` 和 `certSha256`；发布链不提供正式
  Android 发布密钥，换机器/换 `HOME` 会换签名证书，换证书或换出包机器后已装用户必须先卸载再重装；
- 开发版独立安装、独立数据（Keystore/凭据/内置 Tailscale 状态都按包名隔离），是独立 tailnet 节点，需在各主机单独配对；
- 只走 dev 频道（`channels/dev/android/latest`），不进入正式/rc 频道。

```sh
tools/dev-build.sh android [--version X.Y.Z-dev.YYYYMMDD.N]   # 本地开发 APK，输出到 ~/.polyforge/dev-builds/android/
./gradlew --offline --no-daemon :app:assembleDebug -Ppf.devVersion=0.3.0-dev.20261221.1
```

`tools/dev-build.sh android` 的 `--version` 缺省时取当天开发频道的下一个版本号（与 host/client 模式一致）。它自己加载
`tools/android-env.sh`，先跑 `./build-aar.sh`，再把源码复制成一份干净副本，在副本里跑 `:app:testDebugUnitTest` 与
`:app:assembleDebug`（同一个 `-Ppf.devVersion`），所以仓库里旧的 `app/build` 不会混进包里，每次都从头编译。这一步不带
`--offline`：新机器第一次要下载依赖；发布检查里的同源重建带 `--offline`，用的是这里下好的缓存。产物写到
`~/.polyforge/dev-builds/android/`：`polyforge-android-<版本>-arm64.apk`、它的 `.sha256` 与 `.content-digest` 侧车，以及源码快照 `polyforge-android-<版本>-src.tar.gz`（发布 `dev-publish` 的输入）。
核对证书指纹（与 `android.json`/频道信封的 `certSha256` 比较）：

```sh
apksigner verify --print-certs <apk> | grep 'Signer #1 certificate SHA-256 digest'
```

## Tests

```sh
# JVM unit tests (credential store, URL/origin rules, pairing client against a fake host, policies, QR decoder;
# the pinned certificate against keytool-made certificates and a local HTTPS server, TestPki.kt)
unshare -n sh -c 'ip link set lo up && exec "$@"' netns ./gradlew --offline :app:testDebugUnitTest
# Redroid end to end against two real local stations (V service, throwaway state): pairing via the app's ZXing
# decoder (Redroid has no camera), manual entry, switching (A→B→A without a device login), a preview in the preview
# screen, back, re-auth, revoke, file chooser
python3 -I e2e/run_e2e.py --work <dir>          # after s0/redroid.sh up and assembleRedroid; exit 0 = all steps pass
# S9 end to end: the embedded node against the private Headscale and a real V station reachable only via the tailnet
# (default mode, login, pairing, reverse bypass, background > 60 s, network change, key expiry, logout, fallback)
python3 -I e2e/run_e2e_ts.py --work <dir> --s0-work <redroid.sh WORK>
```

```sh
# AND4: reconnect scenarios (network flap with a second network, LinkProperties, eth0 down (断网, eth[:seconds]),
# tailnet path outage (the error state, then the page back by itself),
# host restart (restart[:seconds]: the station process stops and starts again, the page must come back by itself),
# background 2/15 min, idle, 后台保持连接, hostlist: the host list's row after a background close and with the host's
# path back only 5.5 s after the node is Running, 「⋯ › 刷新状态」, a network change); screenshots of every shell screen;
# the security gate on the built APKs (no hook in the owner's APK)
python3 -I e2e/run_e2e_reconnect.py --work <dir> --s0-work <redroid.sh WORK> [--scenarios ...]
python3 -I e2e/shots_and4.py --work <dir> --s0-work <redroid.sh WORK> --out <dir>
# ANDLOAD: opening a host page over a slow link (https tailnet host, --rate bytes/s shared like one radio link):
# loading screen from the tap, never blank, no reload after a background spell, stall → reason + 重试, HTTP cache on
# the second open, fatal boot marker, a dev.26 page; --expect baseline records an older build
python3 -I e2e/run_e2e_slow.py --work <dir> --s0-work <redroid.sh WORK> [--scenarios ...] [--old-web <dev.26 web dir>]
python3 -I e2e/check_apk_hooks.py --owner app/build/outputs/apk/debug/app-debug.apk --redroid app/build/outputs/apk/redroid/app-redroid.apk
```

Test hooks (`pf.*` extras, `pf.qrImage`, the Headscale test CA) exist only in the **redroid** build type
(`src/redroid`): the scripts start the non-exported `TestHookActivity` as root (`adb shell su 0 am start …`). The debug
APK (owner's phone) carries none; `SecurityGateTest` and `check_apk_hooks.py` fail if that regresses.
`PF_E2E_FWD_PREFIX` names the tailnet forwarder containers of `run_e2e_ts.py` and the scripts built on it (default
the lab's prefix).

A second Redroid lab beside the default one (a lane of its own) takes its own names and addresses: `s0/redroid.sh` and
`s0/run-s0.sh` read `REDROID_PREFIX` (default `pf286-d26-redroid`; every container, the network and the /data volume),
`REDROID_NET` (the /24 as `a.b.c`, default `172.31.226`), `ADB_PORT` and `WORK`; the e2e scripts read the same lab from
`PF_REDROID_PREFIX`, `PF_REDROID_NET` and `ADB_PORT`, plus `PF_E2E_CDP_PORT` (DevTools forward, default 9333),
`PF_REDROID_NET2` and `PF_E2E_VALSRV_PORT` (`run_e2e_reconnect.py`'s second network and probe stub, defaults
`172.31.227` and 30199). `run_e2e_reconnect.py` sets up the second network (its Docker network, DHCP container and the
two `DOCKER-USER` rules) only for the scenarios that use it (`second`, `flap`). For example, the reconnect e2e after a
host restart and a network loss on a lab of its own:

```sh
L=(REDROID_PREFIX=pf286-lane-redroid REDROID_NET=172.31.236 ADB_PORT=15565 WORK=$PWD/build/lane-s0)
env "${L[@]}" HEADSCALE=<headscale_0.29.8_linux_amd64> s0/redroid.sh up
./gradlew :app:assembleRedroid -Ppf.testCa="$PWD/build/lane-s0/ca/ca.crt"
PF_REDROID_PREFIX=pf286-lane-redroid PF_REDROID_NET=172.31.236 ADB_PORT=15565 PF_E2E_CDP_PORT=9343 \
  python3 -I e2e/run_e2e_reconnect.py --work <dir> --s0-work "$PWD/build/lane-s0" --scenarios restart,eth,outage
env "${L[@]}" PURGE=1 s0/redroid.sh down
```

## S0 on Redroid

```sh
WORK=~/.cache/pf286-s0 HEADSCALE=<headscale_0.29.8_linux_amd64> s0/redroid.sh up   # loads binder_linux (permanent until host reboot), starts the containers
WORK=~/.cache/pf286-s0 s0/run-s0.sh          # exit 0 = both self-checks without "fail" and TLS mismatch refused
WORK=~/.cache/pf286-s0 s0/redroid.sh down    # PURGE=1 also drops the Redroid /data volume
```

## Self-check JSON

`Self-check` in the app runs the S0 checks (`SelfCheck.kt`) and `Copy JSON` copies `pf-s0-selfcheck/1` JSON: device,
WebView version/features, libgojni.so ELF alignment, node state and timings, proxy checks (407/403 from a raw socket,
WebView `onReceivedHttpAuthRequest`), page loads through the node and direct, background restart timing, memory. No
proxy credential, login link or cookie value is included (URLs in logs are cut to scheme://host).
