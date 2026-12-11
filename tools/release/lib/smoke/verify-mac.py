"""Verify the Mac package of a full release (lib/smoke/verify-mac.py; from dev.22's verify-mac.py, itself from dev.16's):
one top-level Polyforge.app; Kiri resources (kiri_checks; MACSPLIT, dev.31: no host image in the app, only start.mjs,
the pinned Kiri runtime and release.json = this release and the app's lowest base level, which the arm64 base the app
pairs with, W/mac-base.json, meets); app.asar carries W/source's build (package.json name polyforge-client, no top-level
productName: userData stays polyforge-client); Info.plist names Polyforge (Dock); blockmap against the ZIP bytes;
ad-hoc signature. Feature needles are dev.24's: update them here when a feature changes.
Usage: verify-mac.py W ZIP_NAME VERSION DEFAULT_CHANNEL   (W: the run directory with W/mac-base.json; it writes W/mac-verify and
W/mac-verify-asar; DEFAULT_CHANNEL is the Mac package's public channel)
       verify-mac.py --static CLIENT_OUT PACKAGE_JSON   (RELFLOW C, INTEG before the freeze: only the checks of the client
build, client_build_checks, on V/client/out and V/client/package.json; every failure listed, exit 1 on any)
       verify-mac.py --kiri KIRI_DIR APPS VERSION MAC_BASE_JSON DEFAULT_CHANNEL   (kiri_checks alone, on a package's Resources/kiri;
every failure listed, exit 1 on any)"""
import base64, gzip, hashlib, json, os, plistlib, re, stat, subprocess, zipfile, zlib
import sys


# --- client build checks (the app's out/ and package.json; also run alone by --static before the freeze)
def client_build_checks(out_dir, package_json):
    """The feature needles of the client build. Returns (passed lines, failures): every check runs, so one run lists
    every stale or missing marker."""
    passed, failures = [], []

    def need(cond, what):
        (passed if cond else failures).append(what)
        return cond
    pkg = json.load(open(package_json))
    need(pkg.get('name') == 'polyforge-client' and 'productName' not in pkg and pkg.get('version') == '0.3.0',
         f'package.json name polyforge-client, no productName, version 0.3.0: {pkg.get("name")} {pkg.get("version")}')
    main = open(f'{out_dir}/main/index.js', encoding='utf8').read()
    # The menu update's terminal confirmation with the host's refusal in words (dev.24: one table for 本机 and 主机,
    # shared/bundle-update-reasons.ts). M (MCL): 检查更新… reads the channel's signed mac envelope (dev key built in), the
    # installer source is the channel's installer envelope, the local host records host-image.json, quitting stops it with a
    # 90 s grace (CLOSE-QUIT, rc.1: the red button, ⌘W and ⌘Q are one quit whose box 「正在保存本机现场…」 offers
    # 「强制退出」 over the launcher's launcher:force-quit); the Squirrel feed is gone. MACSPLIT (dev.31): no image in the app; the local host runs
    # the channel's base/arm64 the app downloaded into userData/host-base, its release is kiri/release.json, and Settings
    # →「升级镜像」 reaches the main process (local-workstation:upgrade-image).
    for needle in ('use-mock-keychain', 'hiddenInset', '关于 ', '检查更新…', '本机更新结果无法确认', '检查本机更新',
                   '关闭终端并更新', '/api/workstation/terminals', '未更新：', '主机正忙（有终端或会话在运行，或正在安装）',
                   'mac/manifest.json', 'installer/manifest-', 'dev-1a312310322d2bf5', 'host-image.json', 'base/arm64',
                   'host-base', 'release.json', 'local-workstation:upgrade-image', 'launcher:force-quit'):
        need(needle in main, f'main has {needle!r}')
    for gone in ('autoUpdater', 'PF_CLIENT_UPDATE_FEED_URL', 'seed-manifest.json', 'seed.tar', 'base/base.json'):
        need(gone not in main, f'main has no {gone!r}')
    for gone in ('工作站', '客户端', '签名 Bundle'):
        need(gone not in main, f'main has no {gone!r}')
    # dev.24 (D24-single-window): one BaseWindow, the launcher and every host a WebContentsView, no BrowserWindow; ⌘⇧U
    # 「检查主机更新…」 (update-workstation) also for a remote host's page that subscribed (the preload's onHostUpdateRequest).
    for needle in ('BaseWindow(', 'WebContentsView(', '检查主机更新…', '"update-workstation"', 'CLIENT_HOST_UPDATE'):
        need(needle in main, f'main has {needle!r}')
    # No app window is a BrowserWindow. Two windows of their own are: dev.29 IMGZOOM's 「打开原图」, a page's blob image
    # opened through window.open with overrideBrowserWindowOptions, scriptless (javascript: false) and locked by
    # lockImageWindow on did-create-window; and dev.31 PREVIEW's preview window (main/index.ts openPreview), a host's
    # /preview/<port>/ pages in a BrowserWindow of the host page's session with the isolated preferences and no preload,
    # opened only for a page isPreviewPage accepts (the host's name, /preview/<port>/), whose navigations, redirects and new
    # windows stay on such pages and which attaches no webview; where else it may go is previewExit's (PORTS B3, rc.1):
    # the host's own page brings that host's window forward (showHost), a new window for another site opens in the system
    # browser at most once a second, a page navigating itself off the host stays. The word may appear there and nowhere
    # else.
    preview = re.search(r'\nfunction openPreview\(.*?\n\}\n', main, re.S)
    preview_text = preview.group(0) if preview else ''
    created = re.findall(r'new (?:[\w$]+\.)?BrowserWindow\(', main)
    in_preview = re.findall(r'new (?:[\w$]+\.)?BrowserWindow\(', preview_text)
    need(main.count('BrowserWindow') == main.count('overrideBrowserWindowOptions') + len(in_preview) and
         main.count('overrideBrowserWindowOptions') <= 1 and len(in_preview) <= 1 and len(created) == len(in_preview),
         "main names BrowserWindow only in the image window's overrideBrowserWindowOptions and the preview window (openPreview)")
    # The host page's window carries the app's bridges (preload): a subframe of it goes only to the 网页 tab's pages on
    # the host's preview origin (the same scheme and name on another port), another origin than the page, so
    # a dev server's page never reaches them through `parent`; never the page's own origin, and a redirect no further.
    need('contents.on("will-frame-navigate", (event) => {\n    if (!(event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url))) event.preventDefault();\n  });' in main,
         'host page: a subframe goes only to the preview origin (will-frame-navigate)')
    need('contents.on("will-redirect", (event) => {\n    if (event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url)) return;\n    event.preventDefault();' in main,
         'host page: a subframe goes only to the preview origin (will-redirect)')
    need('function isWebTabFrame(origin, address) {\n  const url = URL.parse(address);\n  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === "/frame/" || previewPath(url));\n}' in main,
         'host page: isWebTabFrame takes another origin than the page, on its scheme and name, its frame page or previews only')
    need('function onHostName(origin, url) {\n  const home = URL.parse(origin);\n  return !!home && url.protocol === home.protocol && url.hostname === home.hostname && !url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:");\n}' in main,
         'host page: onHostName compares the scheme and the host name, no credentials, http(s) only')
    if 'overrideBrowserWindowOptions' in main:
        for needle in ('javascript: false', 'lockImageWindow', 'did-create-window'):
            need(needle in main, f'image window: main has {needle!r}')
    if in_preview:
        is_preview = re.search(r'\nfunction isPreviewPage\(origin, address\) \{(.*?)\n\}\n', main, re.S)
        rule = is_preview.group(1) if is_preview else ''
        path = re.search(r'\nconst previewPath = \(url\) => (.*?);\n', main)
        files = re.search(r'\nconst filesPath = \(url\) => (.*?);\n', main)
        need('onHostName(origin, url) && (previewPath(url) || filesPath(url))' in rule and path is not None and
             path.group(1).startswith(r'/^\/preview\/') and files is not None and files.group(1).startswith(r'/^\/files\/'),
             'preview window: isPreviewPage accepts only the host name\'s /preview/<port>/ and /files/<workspace>/ pages (its origin\'s and its preview origin\'s)')
        prefs = re.search(r'\nconst isolatedPreferences = \{(.*?)\};', main, re.S)
        prefs_text = prefs.group(1) if prefs else ''
        need(all(flag in prefs_text for flag in ('sandbox: true', 'contextIsolation: true', 'nodeIntegration: false'))
             and 'preload' not in prefs_text, 'preview window: isolatedPreferences sandboxed, context-isolated, no Node, no preload')
        guards = {
            'the host page\'s session, the isolated preferences, no preload':
                'webPreferences: { ...isolatedPreferences, session: profile }' in preview_text and 'preload' not in preview_text,
            'a page leaves only as previewExit says: the host\'s window, or the system browser at most once a second': bool(re.search(
                r'const leave = \((\w+), (\w+)\) => \{\s*const where = previewExit\(origin, \1, \2\);\s*if \(where === "host"\) showHost\(\);'
                r'\s*if \(where === "browser" && Date\.now\(\) - (\w+) >= 1e3\) \{\s*\3 = Date\.now\(\);\s*void (?:[\w$]+\.)?shell\.openExternal\(\1\);'
                r'\s*\}\s*return where;\s*\};', preview_text)) and preview_text.count('openExternal') == 1,
            'a new window only for another preview page, else left or denied': bool(re.search(
                r'setWindowOpenHandler\(\(\{ url: (\w+) \}\) => \{\s*if \(leave\(\1, "window"\) === "preview"\) openPreview\(origin, profile, \1, showHost\);'
                r'\s*return \{ action: "deny" \};\s*\}\);', preview_text)),
            'navigations stay on preview pages, else left as a navigation (never the system browser)': bool(re.search(
                r'on\("will-navigate", \(event\) => \{\s*if \(leave\(event\.url, "navigate"\) !== "preview"\) event\.preventDefault\(\);\s*\}\);', preview_text)),
            'redirects stay on preview pages': bool(re.search(
                r'on\("will-redirect", \(event\) => \{\s*if \(event\.isMainFrame && !isPreviewPage\(origin, event\.url\)\) '
                r'event\.preventDefault\(\);\s*\}\);', preview_text)),
            'no webview': 'on("will-attach-webview", (event) => event.preventDefault());' in preview_text,
        }
        for what, held in guards.items():
            need(held, f'preview window: {what}')
        # Every other call opens it only for a page isPreviewPage accepted, with the same address.
        callers = [line.strip() for line in main.splitlines() if 'openPreview(' in line and 'function openPreview(' not in line]
        need(bool(callers) and all(re.fullmatch(r'if \(isPreviewPage\(origin, (\w+)\)\) openPreview\(origin, [\w.]+, \1, showHost\);', line)
                                   or re.fullmatch(r'if \(leave\((\w+), "window"\) === "preview"\) openPreview\(origin, profile, \1, showHost\);', line)
                                   for line in callers),
             f'preview window: opened only after isPreviewPage (previewExit): {callers}')
        exit_rule = re.search(r'\nfunction previewExit\(origin, address, how\) \{(.*?)\n\}\n', main, re.S)
        exit_text = exit_rule.group(1) if exit_rule else ''
        need(all(line in exit_text for line in ('if (isPreviewPage(origin, address)) return "preview";',
                                                'if (allowsAppNavigation(origin, address)) return "host";',
                                                'return how === "window" && isExternalWebPage(origin, address) ? "browser" : "refuse";')),
             'preview window: previewExit hands the system browser only a new window for another site')
        ext = re.search(r'\nfunction isExternalWebPage\(origin, address\) \{(.*?)\n\}\n', main, re.S)
        ext_rule = ext.group(1) if ext else ''
        need('url.username || url.password' in ext_rule and 'url.protocol !== "https:" && url.protocol !== "http:"' in ext_rule
             and 'url.origin !== origin' in ext_rule,
             'preview window: isExternalWebPage accepts only another origin\'s http(s) without credentials')
    local_preload = open(f'{out_dir}/preload/local-workstation.js', encoding='utf8').read()
    for needle in ('onHostUpdateRequest', 'upgradeImage'):
        need(needle in local_preload, f'preload/local-workstation.js has {needle}')
    # dev.24 (D24-brand): the traffic lights centred in the 48px brand row: x 12, y (48 - 16) / 2 = 16.
    row = re.search(r'TRAFFIC_LIGHT_ROW_HEIGHT = (\d+);', main)
    button = re.search(r'const BUTTON = \{ width: (\d+), height: (\d+), gap: (\d+) \};', main)
    position = re.search(r'TRAFFIC_LIGHT_POSITION = \{ x: (\d+), y: \(TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON\.height\) / 2 \}', main)
    lights = (int(position.group(1)), (int(row.group(1)) - int(button.group(2))) // 2) if row and button and position else None
    need(lights == (12, 16), f'traffic lights at (12, 16): {lights}')
    need('trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }' in main, 'main has trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }')
    # dev.24 (D24-N4): each host page's session allows the clipboard for its own origin only; the GitHub device-code page and
    # the release notes open in the system browser.
    # dev.25 (D25-TS-D): 设置 → 对外访问's Tailscale login links too, only https on exactly login.tailscale.com at its default
    # port without credentials (main/workstation-url.ts isTailscaleLoginPage).
    for needle in ('HOST_PAGE_PERMISSIONS = ["clipboard-sanitized-write", "clipboard-read"]', 'https://github.com/login/device',
                   # dev.27 (IMGUPD): the old-channel banner and its homePageUrl entry are gone from the allowlist.
                   # dev.30 (TAIL1): 「下载安卓 App」 opens the Android download page, matched exactly (androidDownloadUrl).
                   # 反馈 opens the repository's GitHub new-issue form and the user's own issues (isFeedbackIssuePage).
                   'url === releasesUrl || url === githubDeviceUrl || url === androidDownloadUrl || isTailscaleLoginPage(url) || isFeedbackIssuePage(url)) void electron.shell.openExternal(url)',
                   'feedbackIssueNewUrl = "https://github.com/silgrid/polyforge/issues/new"',
                   'tailscaleLoginHost = "login.tailscale.com"',
                   'url.protocol === "https:" && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password'):
        need(needle in main, f'main has {needle!r}')
    need('homePageUrl' not in main, 'main has no homePageUrl (removed with the old-channel banner, dev.27 IMGUPD)')
    # dev.25 (D25-cleanup): the Mac image switch (switch.mjs, update.mjs, update-config.json) and its deployment records
    # (kiri-deployment/) are gone. 签名清单 is no longer a marker: dev.27's image upgrade error (shaMismatch) names the
    # channel's signed manifest.
    for gone in ('stageUpdate', 'update-config.json', 'kiri-deployment', '已恢复原镜像与卷'):
        need(gone not in main, f'main has no {gone!r}')
    # dev.22 (SS, SR): the SSH installer's main-process code (ssh2 in its own lazily loaded chunk, cpu-features left external
    # and both native requires inside try), this Mac's Kiri limits.
    for needle in ('client-remote-install:', 'KIRI_MEMORY_MIB', 'KIRI_CPUS', 'local-resources.json'):
        need(needle in main, f'main has {needle!r}')
    chunks = [name for name in os.listdir(f'{out_dir}/main') if name.startswith('ssh-session-') and name.endswith('.js')]
    if need(len(chunks) == 1, f'one ssh-session-*.js chunk: {chunks}'):
        ssh = open(f'{out_dir}/main/{chunks[0]}', encoding='utf8').read()
        need('require("cpu-features")' in ssh and 'sshcrypto.node' in ssh and 'ssh-ed25519' in ssh,
             f'{chunks[0]}: cpu-features external, sshcrypto.node, ssh-ed25519')
    return passed, failures
# --- end client build checks


def kiri_checks(kiri, apps, version, pair, default_channel):
    """The package's Resources/kiri (MACSPLIT): start.mjs = APPS', runtime.json and its archive, release.json = {version,
    minBaseLevel = kiri-pin.mjs MIN_BASE_LEVEL, dev, defaultChannel}, no host image; the paired arm64 base (PAIR, W/mac-base.json) reaches
    that level. Returns (passed lines, failures)."""
    passed, failures = [], []

    def need(cond, what):
        (passed if cond else failures).append(what)
        return cond
    names = sorted(os.listdir(kiri))
    need('base' not in names, f'Resources/kiri has no host image (base/): {names}')
    runtime = json.load(open(f'{kiri}/runtime.json')) if 'runtime.json' in names else {}
    need(names == sorted(['start.mjs', 'runtime.json', 'release.json', runtime.get('archive', '?')]),
         f'Resources/kiri = start.mjs, runtime.json, release.json and the runtime archive: {names}')
    if 'start.mjs' in names:
        need(sha(f'{kiri}/start.mjs') == sha(f'{apps}/workstation/kiri/start.mjs'), 'start.mjs = W/source')
    pin = re.search(r'^export const MIN_BASE_LEVEL = (\d+);$', open(f'{apps}/client/src/main/kiri-pin.mjs', encoding='utf8').read(), re.M)
    minimum = int(pin.group(1)) if pin else None
    need(minimum is not None, f'kiri-pin.mjs names MIN_BASE_LEVEL: {minimum}')
    release = json.load(open(f'{kiri}/release.json')) if 'release.json' in names else None
    need(release == {'version': version, 'minBaseLevel': minimum, 'dev': default_channel == 'dev', 'defaultChannel': default_channel},
         f'release.json = version {version}, minBaseLevel {minimum}, defaultChannel {default_channel}: {release}')
    level = pair.get('level')
    need(isinstance(level, int) and minimum is not None and level >= minimum,
         f'the paired arm64 base {pair.get("version")} (level {level}) reaches the app\'s lowest base level {minimum}')
    return passed, failures


sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()

if sys.argv[1:2] == ['--kiri']:
    ok_lines, bad = kiri_checks(sys.argv[2], sys.argv[3], sys.argv[4], json.load(open(sys.argv[5])), sys.argv[6])
    for line in ok_lines:
        print(f'PASS {line}')
    for line in bad:
        print(f'FAIL {line}')
    sys.exit(1 if bad else 0)

if sys.argv[1:2] == ['--static']:
    ok_lines, bad = client_build_checks(sys.argv[2], sys.argv[3])
    for line in ok_lines:
        print(f'PASS {line}')
    for line in bad:
        print(f'FAIL {line}')
    print(f'verify-mac static: {len(ok_lines)} PASS, {len(bad)} FAIL')
    sys.exit(1 if bad else 0)

W, ZIP_NAME, VERSION, DEFAULT_CHANNEL = sys.argv[1:5]
APPS = f'{W}/source/apps'  # the frozen commit's product tree (W/source is the whole checkout, its install at the root)
rel = f'{APPS}/client/release'
zip_path = f'{rel}/{ZIP_NAME}'
out = f'{W}/mac-verify'
rcodesign = os.environ['RCODESIGN']  # mac.sh passes the kit's deps/ copy
asar = f'{W}/source/node_modules/.bin/asar'  # the workspaces install hoists @electron/asar to the root
assert not os.path.exists(out)
subprocess.run(['unzip', '-q', zip_path, '-d', out], check=True)
assert os.listdir(out) == ['Polyforge.app'], os.listdir(out)
app = f'{out}/Polyforge.app'
info = plistlib.load(open(f'{app}/Contents/Info.plist', 'rb'))
assert info['CFBundleName'] == 'Polyforge' and info['CFBundleExecutable'] == 'Polyforge', info
assert info.get('CFBundleDisplayName', 'Polyforge') == 'Polyforge', info.get('CFBundleDisplayName')
assert info['CFBundleIdentifier'] == 'dev.polyforge.client' and info['CFBundleShortVersionString'] == '0.3.0', info
assert info['LSMinimumSystemVersion'] == '14', info['LSMinimumSystemVersion']  # as in the dev.14 package
print(f'PASS one top-level Polyforge.app; Info.plist CFBundleName {info["CFBundleName"]}, executable {info["CFBundleExecutable"]}, '
      f'id {info["CFBundleIdentifier"]}, version {info["CFBundleShortVersionString"]}, macOS >= {info["LSMinimumSystemVersion"]}')
kiri = f'{app}/Contents/Resources/kiri'
pair = json.load(open(f'{W}/mac-base.json'))
ok_lines, bad = kiri_checks(kiri, APPS, VERSION, pair, DEFAULT_CHANNEL)
for line in bad:
    print(f'FAIL {line}')
assert not bad, f'{len(bad)} Resources/kiri check(s) failed (FAIL lines above)'
runtime = json.load(open(f'{kiri}/runtime.json'))
assert runtime == {'version': '0.3.0', 'archive': 'Kiri-0.3.0-arm64.tar.gz',
                   'sha256': '932badac44bbfa879f0260ccabff5c28314916e2b87ff7d2fab304363ba5a8c1'}, runtime
assert sha(f'{kiri}/Kiri-0.3.0-arm64.tar.gz') == runtime['sha256']
print(f'PASS Resources/kiri = {sorted(os.listdir(kiri))}, no host image (MACSPLIT); start.mjs = W/source; runtime.json pinned '
      f'Kiri 0.3.0; release.json {open(f"{kiri}/release.json").read().strip()}; paired arm64 base {pair}')
unpacked = f'{out}-asar'
subprocess.run([asar, 'extract', f'{app}/Contents/Resources/app.asar', unpacked], check=True)
for part in ('main/index.js', 'preload/index.js', 'preload/local-workstation.js', 'renderer/index.html'):
    assert sha(f'{unpacked}/out/{part}') == sha(f'{APPS}/client/out/{part}'), part
ok_lines, bad = client_build_checks(f'{unpacked}/out', f'{unpacked}/package.json')
for line in bad:
    print(f'FAIL {line}')
assert not bad, f'{len(bad)} client build check(s) failed (FAIL lines above)'
main = open(f'{unpacked}/out/main/index.js', encoding='utf8').read()
lights = (12, 16)
chunks = [name for name in os.listdir(f'{unpacked}/out/main') if name.startswith('ssh-session-') and name.endswith('.js')]
ssh = open(f'{unpacked}/out/main/{chunks[0]}', encoding='utf8').read()
print(f'PASS dev.24 in main: one BaseWindow with WebContentsViews (no BrowserWindow), 检查主机更新… (update-workstation, '
      f'onHostUpdateRequest in the host preload), traffic lights at {lights}, clipboard for the host page\'s own origin, '
      f'GitHub device page, release notes and (dev.25) https://login.tailscale.com pages in the system browser')
print('PASS dev.25 in main: no Mac image switch (stageUpdate, update-config.json, kiri-deployment, 已恢复原镜像与卷 gone)')
# No .node anywhere in the package (dev.22: ssh2's native parts stay external).
native = []
for root, _, files in os.walk(app):
    native += [os.path.join(root, name) for name in files if name.endswith('.node')]
for root, _, files in os.walk(unpacked):
    native += [os.path.join(root, name) for name in files if name.endswith('.node')]
assert native == [], native
zipped = subprocess.run(['unzip', '-Z1', zip_path], capture_output=True, text=True, check=True).stdout.splitlines()
assert not [name for name in zipped if name.endswith('.node')]
print(f'PASS SSH install and Kiri limits in main; ssh2 in {chunks[0]} ({len(ssh)} bytes) with cpu-features external; '
      f'no .node file in the app, its asar or the ZIP ({len(zipped)} entries)')
# Every entry other users may read, a directory also enter (as dev.31's): mac.sh packages under umask 022, a release
# shell's 077 gave 0700 directories and 0600 files. Links are left out (their mode is not a permission).
closed = []
with zipfile.ZipFile(zip_path) as archive:
    for item in archive.infolist():
        mode = item.external_attr >> 16
        need = 0o005 if item.is_dir() else 0o004
        if not stat.S_ISLNK(mode) and mode & need != need:
            closed.append(f'{item.filename} {stat.filemode(mode)}')
assert not closed, f'{len(closed)} ZIP entries not readable by others: {closed[:10]}'
print(f'PASS every ZIP entry readable by others, directories enterable ({len(zipped)} entries)')
print('PASS app.asar: package.json name polyforge-client, no top-level productName (userData stays polyforge-client); '
      'out/main, out/preload, out/renderer = W/source build; main has the mock keychain, hidden-inset title bar, '
      'Chinese app menu and the update wording (no 工作站/客户端, no 「Bundle」 in its notices)')
raw = open(f'{zip_path}.blockmap', 'rb').read()
try:
    doc = json.loads(gzip.decompress(raw))
except OSError:
    doc = json.loads(zlib.decompress(raw, -15))
blocks = 0
data = open(zip_path, 'rb').read()
offset = 0
for entry in doc['files']:
    assert entry.get('offset', 0) == offset, entry.get('offset')
    for checksum, size in zip(entry['checksums'], entry['sizes']):
        chunk = data[offset:offset + size]
        assert len(chunk) == size and base64.b64encode(hashlib.blake2b(chunk, digest_size=18).digest()).decode() == checksum, offset
        offset += size
        blocks += 1
assert offset == len(data), (offset, len(data))
print(f'PASS blockmap matches all ZIP bytes ({blocks} chunks, {len(data)} bytes)')
proc = subprocess.run([rcodesign, 'verify', app], capture_output=True, text=True)
print(f'INFO rcodesign verify exit {proc.returncode}: {(proc.stdout + proc.stderr).strip()[-600:]}')
info = subprocess.run([rcodesign, 'print-signature-info', app], capture_output=True, text=True)
text = info.stdout
print(f'INFO signature-info: exit {info.returncode}, cdhash entries {text.count("cdhash")}, ADHOC flags {text.count("ADHOC")}, '
      f'code_directory {text.count("code_directory")}')
assert info.returncode == 0 and text.count('ADHOC') > 0
main_info = subprocess.run([rcodesign, 'print-signature-info', f'{app}/Contents/MacOS/Polyforge'], capture_output=True, text=True,
                           check=True).stdout
assert 'flags: CodeSignatureFlags(ADHOC)' in main_info and 'identifier: dev.polyforge.client' in main_info, main_info[-800:]
assert os.path.exists(f'{app}/Contents/_CodeSignature/CodeResources')
print('PASS ad-hoc signature: Contents/MacOS/Polyforge code directory flags ADHOC, identifier dev.polyforge.client; '
      'CodeResources sealed')
