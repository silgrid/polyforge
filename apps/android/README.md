# Polyforge Android

Native Kotlin shell + system WebView + an embedded Tailscale node (`tsbridge/`, gomobile-bound tsnet, no VpnService),
per `plan-android` (owner-approved A1–A20). Package `dev.polyforge.android`, app name 「Polyforge」.

- **S5/S6 (shell)**: host list, QR pairing (ZXing) and manual entry, device credential in the Android Keystore, device
  login → CookieManager → host page, the origin-restricted bridge (`platform`, `version`, `onBack`, `reauth`,
  `setThemeSource`: the page's canvas, 雾青's among them, colours the area behind the system bars while the page shows,
  icons by contrast, `SystemBars`), back button, file chooser, WebView policies, version gate, revoked/unauthorized handling.
- **The page down to the screen's edge (rc.2, #366)**: a page that calls the bridge's `onBottomInset(listener)` says it
  pads its own bottom; only then is the WebView laid under the navigation bar (padded by the keyboard alone), and the
  page hears the bar's height in CSS pixels, 0 while the keyboard covers it (`PageEdge`). Each new document starts
  undeclared, so an older host page keeps the WebView above the bar.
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
  type specialUse, persistent notification).
  Login link in a Custom Tab, back to the shell when the node runs; device approval and key expiry (7-day warning)
  prompts; logout; ProxyController reverse bypass so only tailnet hosts go through the local proxy (the WebView's 407
  answered in `WebShell`); the native client reaches tailnet hosts through the node itself (`TsTransport` →
  `Tsbridge.fetch`); AND4: the page is never reloaded to reconnect — `ConnectionWatch` (`Reconnect.kt`, pure, JVM
  tests) debounces default-network callbacks, closes stale proxy tunnels on a real change, probes through the node and
  reports a recovery only when a probe fails (error state with 「重试」 after 3 failures) — a loaded page shows it in its
  own connection bar (CONN-BAR: the bridge's `onConnection`, its 「立即重试」 back as `retryConnection`; no native bar
  over the page), the loading screen says 「网络有变化，正在恢复连接…」 while no page is loaded; no checks
  while in the background (Android 15+ blocks a background app's network); 503 remote-reconnecting is retried
  (Retry-After, ≤ 60 s); every trigger lands in 复制诊断 (`reconnect`, `networks`); a host's 403 on a tailnet address is
  explained as D2 (another Tailscale account).
  ANDLOAD: opening a host shows a native loading screen until the page's first screen (`PageLoad.kt`, pure, JVM
  tests): steps 连接 Tailscale / 登录主机 / 下载主机页面 (bytes and speed through the proxy's tunnels) / 启动页面, the
  seconds waited, 「返回主机列表」 at any time. It ends on the page's boot marker (`data-pf-boot="ready"`; a dev.26 page
  without the guard at its load event), or with the reason, 「重试」 and 「返回主机列表」: the fatal marker, 60 s without
  a byte, 60 s loaded but not started, 10 min in the foreground. Only a document the shell saw start after its latest
  navigation counts (the bridge's hello); nothing is decided from a fixed wait. The resume check never reloads a page
  that is still loading. The host version gate is the device API (`HostApi.TooOld`, dev.26), not the page.
  `EmbeddedTs.kt` (Android glue), `Tailnet.kt` (pure rules), `TsNode.kt`, `TsLifecycle.kt`, `StateCrypto.kt`.
- **主机列表的状态 (dev.31 ANDSTATUS, `HostChecks.kt`, pure, JVM tests)**: each row's 在线 / 离线 · <reason> / 被拒绝 /
  检查中… comes from the device API's status probe (`GET /api/web-auth`, 5 s; a tailnet host through the embedded node).
  A probe without an answer is tried again (pauses 1, 2, 4, 4… s, up to 20 s) while the row says 检查中…, and only then
  says 离线 with the last reason; an answer (online, a refusal, TLS) settles at once. A host answering 503
  remote-reconnecting (rc.1, #307 B15) shows 「主机正在重新连接，稍后自动恢复」 and is looked at again after its Retry-After
  (1–10 s) until it answers otherwise, for up to 60 s; then the row says it is still reconnecting and points to
  「⋯ › 刷新状态」. The host list
  looks at every host when it is shown, when the app comes back to it, when the embedded node's state changes (the
  rows of the tailnet hosts: its sentence, or a look once it is Running) and 2 s after network changes while it is
  shown; 「⋯ › 刷新状态」 looks at that host now (starting the embedded node if a tailnet host needs it). A new look
  replaces the one in flight. Before, one probe per trigger stood on the row, fired the moment the node turned Running
  (also after the background close), when the path to the host still needs a few seconds: 「离线 · 连不上主机」 for a host
  that opened fine (owner 12-05). Each attempt without an answer and its cause (the node's own error) land in 复制诊断
  (`reconnect`).
- **Hosts at one address, previews (rc.1, #307 B21, B4)**: WebView cookies ignore ports, so two hosts at one address
  on two ports used to take each other's `pi_web_session` and every switch between them logged the device in again. A
  login's cookie is now also stored as `pi_web_session_<port>` at an origin with an explicit port (`HostApi.cookieNames`;
  the host reads that name first since dev.31, station `auth.ts`; an older host ignores it and the page's 401 reauth logs
  in as before). `DeviceAuth.holds` keeps, in memory, which host's login each place in the WebView holds (the host name's
  plain cookie, an origin's port cookie) and until when (its Max-Age): opening or switching to a host whose own login is
  still there, with more than 5 min left, needs no device login (`HostSwitch.Plan.Show`); a login the host ended meanwhile
  is a 401 the page's reauth answers, and a host reconnecting (503) is the page's to wait for: no device login runs, so
  the login's 「主机正在重新连接，稍后自动重试…」 is not shown then. Revoking or removing a host clears what its cookies
  held, the host name's plain cookie included. After a restart the first open logs in, as before. A preview of the active host
  (`/preview/<port>/`, dev.31 PREVIEW; `Origins.isPreviewPage`, the Mac app's rule) opens in `PreviewActivity`: a WebView
  of its own, not exported, no bridge, no file access, no permission, no new window, with the host page's login (the
  global CookieManager) and the embedded node's proxy (process-wide); it stays on that host's `/preview/` pages, other
  http(s) links go to a Custom Tab, a host with its own CA is verified as the host page is, back goes back and then closes
  it; the render process the app's WebViews share going away closes it (the host page recovers as before). Before, a
  preview went to a Custom Tab, which had no login (and, through the embedded node, no way to the host).
- **告警通知 (rc.2, `AlertWatch.kt` pure with JVM tests, `AlertPoller.kt`)**: while the app runs — in the foreground, or in
  the background while 「后台保持连接」 keeps the process — it reads every paired host's `GET /api/alerts` once a minute (the
  first read 5 s after the start) with the shell's own login (`DeviceAuth.cookie`: the latest device login's cookie while
  more than 5 min is left, else a new login, which the WebView gets too, so the page and the shell never log each other
  out; a 401 logs in once more). Each open record not in the shade is posted on channel 「告警」 (heads-up, tag
  `alert:<host>:<cell>:<record>`), each shown one a read Cell no longer lists is cancelled and replaced by a quiet
  「已恢复 · …」 on channel 「告警已恢复」 (gone after an hour). The shade is the only memory: a restart neither loses nor
  repeats a notification. A host away, a Cell that could not say (an AIHub before alerts, a failed read) or a host before
  `/api/alerts` changes nothing. 设置 → 告警通知: on (default) or off, 静音 1 小时 / 8 小时 / 取消静音 (per phone; once the
  mute ends, what is still open is posted); the notification permission is asked once at the first start with alerts on,
  then from the row. No push service: a phone whose process is gone hears nothing until the app runs again.
- **设置**: 「Tailscale 连接方式」, account / tailnet / node name / key expiry, 退出登录, node name before the first login,
  高级 → custom control server (Headscale tests), 开源许可 (generated, `Licenses.kt`), 复制诊断 (no secrets; `paths` says how the node reaches each tailnet host — `direct`, `peer-relay` or `derp` with its region, online, the last handshake's age, bytes each way — never an address: `tsbridge/paths.go`).
- **主机自己签发的证书 (dev.31 HTTPS-PHONE, `PinnedCa.kt`)**: a host on an IP address serves HTTPS under Caddy's internal
  CA, which no phone trusts. Its pairing code is `…/app/pair#v1.<ticket>.<pin>`, `pin` the CA certificate's SHA-256
  (base64url); the confirm screen says so with the first 8 bytes of the fingerprint. Before the ticket leaves the phone
  the app reads the CA (`GET /api/devices/ca`, `HostApi.hostCa`, over a connection that verifies nothing and sends
  nothing secret) and keeps it only when its hash is the pin (else 「与二维码不符」, nothing sent); `hosts.json` keeps it
  per host (`ca`, PEM). From then on that host — and only it — trusts, besides the system's roots, a certificate issued
  under that CA for the host's address and valid at the handshake: the native client through
  `HttpUrlTransport(Tls.Pinned)`; the WebView in `onReceivedSslError` (the only hook it has: it hands over the server's
  own certificate, not the chain), where the shell reads the chain the server sends with a handshake of its own, runs
  PKIX with the CA as the only anchor, checks the address itself (WebView reports a wrong address under an unknown CA as
  "untrusted") and only then `proceed()`s — WebView remembers that for the host and that exact chain, so the page's
  fetch/XHR, EventSource, WebSocket (`wss://`) and downloads follow without asking; Caddy's renewed certificates ask once
  more. Any other origin, another CA (the host's Caddy volume replaced), an expired or not-yet-valid certificate, or one
  for another address is refused with a sentence naming a way that works (re-pair from a new code, or the ts.net
  address). 设置 → 主机证书 lists the pinned hosts with their fingerprints and 「移除信任」 (the host stays; WebView forgets
  the chains it accepted). Not covered: a 100.x host with its own CA through the embedded node (its fetch verifies the
  system's roots: `Failure.PinnedViaEmbedded`, use the ts.net address or the phone's Tailscale app), and a typed address
  (「手动填写」 has no pin: no trust on first use). Measured on Redroid (WebView 128) before it was built: every request
  type above, a renewed certificate mid-page, a replaced CA, an expired certificate, another address.
- **S0 spike screen** (`app/src/s0`, `S0Activity` + self-check): debug build types only, opened from 设置 → S0 自检 or
  by `s0/run-s0.sh`.

| Shell file (`app/src/main/kotlin/dev/polyforge/android/`) | What |
|---|---|
| `Origins.kt` | origins, the strict pairing-link parser (AH §3.1), manual address, navigation policy, 「明文」 rule |
| `HostApi.kt` | native client of the pairing/device API (AH §3), failures by `code`; `HttpUrlTransport` (system / pinned / reading TLS) |
| `PinnedCa.kt` | a host's own CA: parse, pin, PKIX check against it alone, the native client's system-or-pinned trust, reading a server's chain |
| `DeviceAuth.kt` | pair (QR / key), device login (one at a time), revoke, remove, which host's login the WebView holds (`holds`); `CookieJar` interface |
| `PreviewActivity.kt` | a host's `/preview/<port>/` page in a WebView of its own (no bridge), with the host's login (rc.1 B4) |
| `CredentialStore.kt`, `KeystoreBox.kt`, `HostStore.kt` | `cred-<id>.enc` (AES-256-GCM, AAD per host), `hosts.json`, both in noBackupFilesDir |
| `ShellPolicy.kt` | back policy, WebView gate (≥126), file chooser split, QR decoder, bridge shim + messages |
| `WebShell.kt` | the WebView: settings, bridge for the active origin only, back question (300 ms), crashes, blank check, navigation generations + boot-marker probe |
| `PageLoad.kt` | the loading screen's model (ANDLOAD): steps, bytes, ready/fatal from the boot marker, stall / start / 10 min limits |
| `MainActivity.kt`, `Screens.kt`, `ScanScreen.kt` | Compose screens (hosts, scan/confirm/manual, settings) over the WebView |
| `HostChecks.kt` | the host list's look at each host (ANDSTATUS): retries without an answer, one look per host at a time, network-change re-look |
| `Theme.kt`, `Ui.kt`, `Symbols.kt` | AND4 look: the host page's tokens on Material 3 (light/dark), building blocks, Material Symbols icons |
| `AlertWatch.kt`, `AlertPoller.kt` | alert notifications: the read, what to post and what recovered, the mute (pure); the minute loop and the shade (`NotificationShade`) |
| `Reconnect.kt`, `KeepAliveService.kt` | connection watch + 503 retry + background policy (pure); 「后台保持连接」 foreground service |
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
. ~/.local/pf286-android-env.sh   # JDK 21, SDK 36 (build-tools 36.1.0, NDK r28c), Go 1.27.4 (GOTOOLCHAIN=local), Gradle 9.6
```

## Build

```sh
./build-aar.sh                                   # both ABIs (ABIS=android/amd64 for Redroid only)
./gradlew :app:testDebugUnitTest :app:assembleDebug          # phone APK: app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRedroid -Ppf.testCa=$WORK/ca/ca.crt   # Redroid APK
# Go unit + integration tests (testcontrol; netmon needs one non-loopback interface up, hence the veth pair)
(cd tsbridge && unshare -n sh -c 'ip link set lo up && ip link add pf0 type veth peer name pf1 && ip addr add 10.77.0.1/24 dev pf0 &&
  ip link set pf1 up && ip link set pf0 up && exec go test -race -tags ts_omit_logtail ./...')
```

## Tests

```sh
# JVM unit tests (credential store, URL/origin rules, pairing client against a fake host, policies, QR decoder; the pinned
# CA against keytool-made certificates and a local HTTPS server, TestPki.kt)
unshare -n sh -c 'ip link set lo up && exec "$@"' netns ./gradlew --offline :app:testDebugUnitTest
# Redroid end to end against two real local stations (V service, throwaway state): pairing via the app's ZXing
# decoder (Redroid has no camera), manual entry, switching (A→B→A without a device login), a preview in the preview
# screen, back, re-auth, revoke, file chooser
python3 -I e2e/run_e2e.py --work <dir>          # after s0/redroid.sh up and assembleRedroid; exit 0 = all steps pass
# S9 end to end: the embedded node against the private Headscale and a real V station reachable only via the tailnet
# (default mode, login, pairing, reverse bypass, background > 60 s, network change, D2, key expiry, logout, fallback)
python3 -I e2e/run_e2e_ts.py --work <dir> --s0-work <redroid.sh WORK>
# dev.31 HTTPS-PHONE: a host on an IP address behind the real Caddy front (Caddyfile.linux) and the real V station, a
# Redroid of its own: QR pairing with the CA's pin, the page through the pinned CA, 设置 → 主机证书 removal, a new scan,
# a replaced CA refused. The redroid APK built WITHOUT -Ppf.testCa; containers/network/volumes named <prefix>-*, removed after
# The station listens on the gateway at 30141 unless --station-port / PF_E2E_STATION_PORT names another, free port (when
# this machine's own station holds 30141).
python3 -I e2e/run_e2e_pinned_ca.py --work <dir> --prefix <name prefix> [--subnet 172.31.231] [--adb-port 15631] [--station-port <port>]
```

```sh
# AND4: reconnect scenarios (network flap with a second network, LinkProperties, eth0 down (断网, eth[:seconds]), tailnet path outage,
# host restart (restart[:seconds]: the station process stops and starts again, the page must come back by itself), 503,
# background 2/15 min, idle, 后台保持连接, hostlist: the host list's row after a background close and with the host's
# path back only 5.5 s after the node is Running, 「⋯ › 刷新状态」, a network change); screenshots of every shell screen;
# the security gate on the built APKs (no hook in the owner's APK)
python3 -I e2e/run_e2e_reconnect.py --work <dir> --s0-work <redroid.sh WORK> [--scenarios ...]
python3 -I e2e/shots_and4.py --work <dir> --s0-work <redroid.sh WORK> --out <dir>
# ANDLOAD: opening a host page over a slow link (https tailnet host, --rate bytes/s shared like one radio link):
# loading screen from the tap, never blank, no reload after a background spell, stall → reason + 重试, HTTP cache on
# the second open, 503 at login, fatal boot marker, a dev.26 page; --expect baseline records an older build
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
