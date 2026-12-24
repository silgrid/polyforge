"""Verify the Mac package of a full release (lib/smoke/verify-mac.py; from dev.22's verify-mac.py, itself from dev.16's):
one top-level Polyforge.app (Polyforge Dev.app and bundle id dev.polyforge.client.dev for a dev client);
Resources/release.json = this release; app.asar carries W/source's build (package.json name polyforge-client, no
top-level productName, or productName Polyforge Dev in a dev client: userData stays polyforge-client / Polyforge Dev);
Info.plist names the app (Dock); blockmap against the ZIP bytes; ad-hoc signature. Feature needles: update them here
when a feature changes.
Usage: verify-mac.py W ZIP_NAME VERSION   (W: the run directory; it writes W/mac-verify and W/mac-verify-asar)
       verify-mac.py --static [--dev] CLIENT_OUT PACKAGE_JSON   (RELFLOW C, INTEG before the freeze: only the checks of
the client build, client_build_checks, on V/desktop/out and V/desktop/package.json; every failure listed, exit 1 on any)
       verify-mac.py --identity VERSION   (the app name and bundle id verify-mac.py expects for VERSION)"""
import base64, gzip, hashlib, json, os, plistlib, re, stat, subprocess, zipfile, zlib
import sys


# --- client build checks (the app's out/ and package.json; also run alone by --static before the freeze)
def client_build_checks(out_dir, package_json, dev=False):
    """The feature needles of the client build. Returns (passed lines, failures): every check runs, so one run lists
    every stale or missing marker."""
    passed, failures = [], []

    def need(cond, what):
        (passed if cond else failures).append(what)
        return cond
    pkg = json.load(open(package_json))
    if dev:
        need(pkg.get('name') == 'polyforge-client' and pkg.get('productName') == 'Polyforge Dev' and pkg.get('version') == '0.3.0',
             f'package.json name polyforge-client, productName Polyforge Dev, version 0.3.0: {pkg.get("name")} {pkg.get("productName")} {pkg.get("version")}')
    else:
        need(pkg.get('name') == 'polyforge-client' and 'productName' not in pkg and pkg.get('version') == '0.3.0',
             f'package.json name polyforge-client, no productName, version 0.3.0: {pkg.get("name")} {pkg.get("version")}')
    main = open(f'{out_dir}/main/index.js', encoding='utf8').read()
    # 检查更新… reads the channel's signed mac envelope (dev key built in) and compares Resources/release.json; quitting
    # is one quit whose box offers 「强制退出」 over the launcher's launcher:force-quit; neither the Squirrel feed nor a
    # container host's image paths (installer envelope, host-image.json, host-base) may appear.
    for needle in ('use-mock-keychain', 'hiddenInset', '关于 ', '检查更新…', 'mac/manifest.json', 'dev-1a312310322d2bf5',
                   'release.json', 'launcher:force-quit'):
        need(needle in main, f'main has {needle!r}')
    for gone in ('autoUpdater', 'PF_CLIENT_UPDATE_FEED_URL', 'seed-manifest.json', 'seed.tar', 'base/base.json',
                 'installer/manifest-', 'host-image.json', 'host-base'):
        need(gone not in main, f'main has no {gone!r}')
    for gone in ('工作站', '签名 Bundle'):
        need(gone not in main, f'main has no {gone!r}')
    # One BaseWindow, the launcher and every host a WebContentsView, no BrowserWindow.
    for needle in ('BaseWindow(', 'WebContentsView('):
        need(needle in main, f'main has {needle!r}')
    # No app window is a BrowserWindow. Two windows of their own are: 「打开原图」, a page's blob image
    # opened through window.open with overrideBrowserWindowOptions, scriptless (javascript: false) and locked by
    # lockImageWindow on did-create-window; and the preview window (main/index.ts openPreview), a host's
    # /preview/<port>/ and /files/<workspace>/ pages in a BrowserWindow of the host page's session with the isolated preferences and no preload,
    # opened only for a page isPreviewPage accepts (the host's name, such a path), whose navigations, redirects and new
    # windows stay on such pages and which attaches no webview; where else it may go is previewExit's (PORTS B3):
    # the host's own page brings that host's window forward (showHost), a new window for another site opens in the system
    # browser (openInBrowser, at most once a second for the host page and every preview window together), a page navigating itself off the host stays. The word may appear there and nowhere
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
    need('function isWebTabFrame(origin, address) {\n  const url = URL.parse(address);\n  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === "/frame/" || previewPath(url) || filesPath(url));\n}' in main,
         'host page: isWebTabFrame takes another origin than the page, on its scheme and name, its frame page, previews or static pages only')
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
            'a page leaves only as previewExit says: the host\'s window, or the system browser (openInBrowser)': bool(re.search(
                r'const leave = \((\w+), (\w+)\) => \{\s*const where = previewExit\(origin, \1, \2\);\s*if \(where === "host"\) showHost\(\);'
                r'\s*if \(where === "browser"\) openInBrowser\(\1\);\s*return where;\s*\};', preview_text)) and 'openExternal' not in preview_text,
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
        need(bool(callers) and all(re.fullmatch(r'if \(isPreviewPage\(origin, (\w+)\)\) previewWindows\.open\(origin, \1, \(\) => openPreview\(origin, [\w.]+, \1, showHost\)\);', line)
                                   or re.fullmatch(r'if \(leave\((\w+), "window"\) === "preview"\) openPreview\(origin, profile, \1, showHost\);', line)
                                   for line in callers),
             f'preview window: opened only after isPreviewPage (previewExit): {callers}')
        # A new window the host page or a 网页 tab in it opens: a preview in its one window, a web page off the host in the
        # system browser, nothing else.
        need(re.search(r'if \(isPreviewPage\(origin, url\)\) previewWindows\.open\(origin, url, \(\) => openPreview\(origin, contents\.session, url, showHost\)\);'
                       r'\s*else if \(isExternalWebPage\(origin, url\)\) openInBrowser\(url\);\s*return \{ action: "deny" \};', main) is not None,
             'host page: a new window is a preview in its one window, a web page off the host in the system browser, or denied')
        need(re.search(r'const openInBrowser = oncePerSecond\(\((\w+)\) => void (?:[\w$]+\.)?shell\.openExternal\(\1\)\);', main) is not None
             and re.search(r'function oncePerSecond\(open, now = Date\.now\) \{\s*let last = -Infinity;\s*return \((\w+)\) => \{\s*if \(now\(\) - last < 1e3\) return;'
                           r'\s*last = now\(\);\s*open\(\1\);\s*\};\s*\}', main) is not None,
             'the system browser gets at most one link a second (openInBrowser)')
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
             'isExternalWebPage accepts only another origin\'s http(s) without credentials')
    # dev.24 (D24-brand): the traffic lights centred in the 48px brand row: x 12, y (48 - 16) / 2 = 16.
    row = re.search(r'TRAFFIC_LIGHT_ROW_HEIGHT = (\d+);', main)
    button = re.search(r'const BUTTON = \{ width: (\d+), height: (\d+), gap: (\d+) \};', main)
    position = re.search(r'TRAFFIC_LIGHT_POSITION = \{ x: (\d+), y: \(TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON\.height\) / 2 \}', main)
    lights = (int(position.group(1)), (int(row.group(1)) - int(button.group(2))) // 2) if row and button and position else None
    need(lights == (12, 16), f'traffic lights at (12, 16): {lights}')
    need('trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }' in main, 'main has trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }')
    # dev.24 (D24-N4): each host page's session allows the clipboard for its own origin only. The launcher's dialogs open
    # Tailscale's login site, only https on exactly login.tailscale.com at its default port without credentials
    # (main/workstation-url.ts isTailscaleLoginPage).
    for needle in ('HOST_PAGE_PERMISSIONS = ["clipboard-sanitized-write", "clipboard-read"]',
                   'if (isTailscaleLoginPage(url)) void electron.shell.openExternal(url)',
                   'tailscaleLoginHost = "login.tailscale.com"',
                   'url.protocol === "https:" && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password'):
        need(needle in main, f'main has {needle!r}')
    need('homePageUrl' not in main, 'main has no homePageUrl (removed with the old-channel banner, dev.27 IMGUPD)')
    # The Mac image switch (switch.mjs, update.mjs, update-config.json) and its deployment records
    # (kiri-deployment/) are gone. 签名清单 is not a marker: the image upgrade error (shaMismatch) names the
    # channel's signed manifest.
    for gone in ('stageUpdate', 'update-config.json', 'kiri-deployment', '已恢复原镜像与卷'):
        need(gone not in main, f'main has no {gone!r}')
    # The SSH installer's main-process code: ssh2 in its own lazily loaded chunk, cpu-features left external and both
    # native requires inside try.
    need('client-remote-install:' in main, "main has 'client-remote-install:'")
    chunks = [name for name in os.listdir(f'{out_dir}/main') if name.startswith('ssh-session-') and name.endswith('.js')]
    if need(len(chunks) == 1, f'one ssh-session-*.js chunk: {chunks}'):
        ssh = open(f'{out_dir}/main/{chunks[0]}', encoding='utf8').read()
        need('require("cpu-features")' in ssh and 'sshcrypto.node' in ssh and 'ssh-ed25519' in ssh,
             f'{chunks[0]}: cpu-features external, sshcrypto.node, ssh-ed25519')
    return passed, failures
# --- end client build checks


def app_identity(version, dev=False):
    """The Mac app name and bundle id expected for `version`; a -dev. release is the dev client."""
    if dev or '-dev.' in version:
        return 'Polyforge Dev', 'dev.polyforge.client.dev'
    return 'Polyforge', 'dev.polyforge.client'


sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()

args = sys.argv[1:]
dev_flag = '--dev' in args
if dev_flag:
    args.remove('--dev')
if args[:1] == ['--identity']:
    print(' '.join(app_identity(args[1])))
    sys.exit(0)
if args[:1] == ['--static']:
    ok_lines, bad = client_build_checks(args[1], args[2], dev_flag)
    for line in ok_lines:
        print(f'PASS {line}')
    for line in bad:
        print(f'FAIL {line}')
    print(f'verify-mac static: {len(ok_lines)} PASS, {len(bad)} FAIL')
    sys.exit(1 if bad else 0)

W, ZIP_NAME, VERSION = args[:3]
name, bundle_id = app_identity(VERSION, dev_flag)
APPS = f'{W}/source/apps'  # the frozen commit's product tree (W/source is the whole checkout, its install at the root)
rel = f'{APPS}/desktop/release'
zip_path = f'{rel}/{ZIP_NAME}'
out = f'{W}/mac-verify'
rcodesign = os.environ['RCODESIGN']  # mac.sh passes the kit's deps/ copy
asar = f'{W}/source/node_modules/.bin/asar'  # the workspaces install hoists @electron/asar to the root
assert not os.path.exists(out)
subprocess.run(['unzip', '-q', zip_path, '-d', out], check=True)
assert os.listdir(out) == [f'{name}.app'], os.listdir(out)
app = f'{out}/{name}.app'
info = plistlib.load(open(f'{app}/Contents/Info.plist', 'rb'))
assert info['CFBundleName'] == name and info['CFBundleExecutable'] == name, info
assert info.get('CFBundleDisplayName', name) == name, info.get('CFBundleDisplayName')
assert info['CFBundleIdentifier'] == bundle_id and info['CFBundleShortVersionString'] == '0.3.0', info
assert info['LSMinimumSystemVersion'] == '13.0', info['LSMinimumSystemVersion']  # electron-builder's default since the Kiri runtime (macOS 14) left the app
print(f'PASS one top-level {name}.app; Info.plist CFBundleName {info["CFBundleName"]}, executable {info["CFBundleExecutable"]}, '
      f'id {info["CFBundleIdentifier"]}, version {info["CFBundleShortVersionString"]}, macOS >= {info["LSMinimumSystemVersion"]}')
release = json.load(open(f'{app}/Contents/Resources/release.json'))
assert release == {'version': VERSION}, release
print(f'PASS Resources/release.json = {release}')
unpacked = f'{out}-asar'
subprocess.run([asar, 'extract', f'{app}/Contents/Resources/app.asar', unpacked], check=True)
for part in ('main/index.js', 'preload/index.js', 'preload/local-workstation.js', 'renderer/index.html'):
    assert sha(f'{unpacked}/out/{part}') == sha(f'{APPS}/desktop/out/{part}'), part
ok_lines, bad = client_build_checks(f'{unpacked}/out', f'{unpacked}/package.json', dev_flag or '-dev.' in VERSION)
for line in bad:
    print(f'FAIL {line}')
assert not bad, f'{len(bad)} client build check(s) failed (FAIL lines above)'
main = open(f'{unpacked}/out/main/index.js', encoding='utf8').read()
lights = (12, 16)
chunks = [name for name in os.listdir(f'{unpacked}/out/main') if name.startswith('ssh-session-') and name.endswith('.js')]
ssh = open(f'{unpacked}/out/main/{chunks[0]}', encoding='utf8').read()
print(f'PASS main: one BaseWindow with WebContentsViews (no BrowserWindow), traffic lights at {lights}, clipboard for the '
      f'host page\'s own origin, web pages off the host in the system browser at most one a second, preview windows kept to the host\'s own previews and static pages')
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
print(f'PASS SSH install in main; ssh2 in {chunks[0]} ({len(ssh)} bytes) with cpu-features external; '
      f'no .node file in the app, its asar or the ZIP ({len(zipped)} entries)')
# Every entry other users may read, a directory also enter: mac.sh packages under umask 022, a release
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
pkg_note = 'top-level productName Polyforge Dev (userData stays Polyforge Dev)' if (dev_flag or '-dev.' in VERSION) else 'no top-level productName (userData stays polyforge-client)'
print(f'PASS app.asar: package.json name polyforge-client, {pkg_note}; '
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
main_info = subprocess.run([rcodesign, 'print-signature-info', f'{app}/Contents/MacOS/{name}'], capture_output=True, text=True,
                           check=True).stdout
assert 'flags: CodeSignatureFlags(ADHOC)' in main_info and f'identifier: {bundle_id}' in main_info, main_info[-800:]
assert os.path.exists(f'{app}/Contents/_CodeSignature/CodeResources')
print(f'PASS ad-hoc signature: Contents/MacOS/{name} code directory flags ADHOC, identifier {bundle_id}; '
      'CodeResources sealed')
