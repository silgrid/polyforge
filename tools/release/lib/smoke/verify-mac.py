"""Verify the Mac package of a full release (lib/smoke/verify-mac.py; from dev.22's verify-mac.py, itself from dev.16's):
one top-level Polyforge.app; Kiri resources against the exported base (M: kiri/start.mjs + base/{base.json,
base.tar.zst} from kiri/export-base.mjs, VERSION = the release's); app.asar carries W/source's build (package.json
name polyforge-client, no top-level productName: userData stays polyforge-client); Info.plist names Polyforge (Dock);
blockmap against the ZIP bytes; ad-hoc signature. Feature needles are dev.24's: update them here when a feature changes.
Usage: verify-mac.py W ARM64_IMAGE ZIP_NAME VERSION   (W: the run directory, W/kiri-base the export-base output; it
writes W/mac-verify and W/mac-verify-asar)
       verify-mac.py --static CLIENT_OUT PACKAGE_JSON   (RELFLOW C, INTEG before the freeze: only the checks of the client
build, client_build_checks, on V/client/out and V/client/package.json; every failure listed, exit 1 on any)"""
import base64, gzip, hashlib, json, os, plistlib, re, subprocess, zlib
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
    # installer source is the channel's installer envelope, the local host boots base/base.json and records host-image.json,
    # quitting stops it with a 90 s grace (「正在停止主机…」); the Squirrel feed is gone.
    for needle in ('use-mock-keychain', 'hiddenInset', '关于 ', '检查更新…', '本机更新结果无法确认', '检查本机更新',
                   '关闭终端并更新', '/api/workstation/terminals', '未更新：', '主机正忙（有终端或会话在运行，或正在安装）',
                   'mac/manifest.json', 'installer/manifest-', 'dev-1a312310322d2bf5', 'host-image.json', 'base/base.json',
                   '正在停止主机…'):
        need(needle in main, f'main has {needle!r}')
    for gone in ('autoUpdater', 'PF_CLIENT_UPDATE_FEED_URL', 'seed-manifest.json', 'seed.tar'):
        need(gone not in main, f'main has no {gone!r}')
    for gone in ('工作站', '客户端', '签名 Bundle'):
        need(gone not in main, f'main has no {gone!r}')
    # dev.24 (D24-single-window): one BaseWindow, the launcher and every host a WebContentsView, no BrowserWindow; ⌘⇧U
    # 「检查主机更新…」 (update-workstation) also for a remote host's page that subscribed (the preload's onHostUpdateRequest).
    for needle in ('BaseWindow(', 'WebContentsView(', '检查主机更新…', '"update-workstation"', 'CLIENT_HOST_UPDATE'):
        need(needle in main, f'main has {needle!r}')
    # No app window is a BrowserWindow. The one BrowserWindow the app lets Electron make is dev.29 IMGZOOM's 「打开原图」:
    # a page's blob image opened through window.open with overrideBrowserWindowOptions, scriptless (javascript: false)
    # and locked by lockImageWindow on did-create-window — so the word may appear there and nowhere else.
    need(main.count('BrowserWindow') == main.count('overrideBrowserWindowOptions') <= 1,
         "main names BrowserWindow only in the image window's overrideBrowserWindowOptions")
    if 'overrideBrowserWindowOptions' in main:
        for needle in ('javascript: false', 'lockImageWindow', 'did-create-window'):
            need(needle in main, f'image window: main has {needle!r}')
    need('onHostUpdateRequest' in open(f'{out_dir}/preload/local-workstation.js', encoding='utf8').read(),
         'preload/local-workstation.js has onHostUpdateRequest')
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
                   'url === releasesUrl || url === githubDeviceUrl || url === androidDownloadUrl || isTailscaleLoginPage(url)) void electron.shell.openExternal(url)',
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


if sys.argv[1:2] == ['--static']:
    ok_lines, bad = client_build_checks(sys.argv[2], sys.argv[3])
    for line in ok_lines:
        print(f'PASS {line}')
    for line in bad:
        print(f'FAIL {line}')
    print(f'verify-mac static: {len(ok_lines)} PASS, {len(bad)} FAIL')
    sys.exit(1 if bad else 0)

W, IMAGE, ZIP_NAME, VERSION = sys.argv[1:5]
APPS = f'{W}/source/apps'  # the frozen commit's product tree (W/source is the whole checkout, its install at the root)
rel = f'{APPS}/client/release'
zip_path = f'{rel}/{ZIP_NAME}'
out = f'{W}/mac-verify'
rcodesign = os.environ['RCODESIGN']  # mac.sh passes the kit's deps/ copy
asar = f'{W}/source/node_modules/.bin/asar'  # the workspaces install hoists @electron/asar to the root
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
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
names = sorted(os.listdir(kiri))
assert names == sorted(['base', 'start.mjs', 'runtime.json', 'Kiri-0.3.0-arm64.tar.gz']), names
assert sorted(os.listdir(f'{kiri}/base')) == ['base.json', 'base.tar.zst'], os.listdir(f'{kiri}/base')
base = json.load(open(f'{W}/kiri-base/base.json'))
assert open(f'{kiri}/base/base.json', 'rb').read() == open(f'{W}/kiri-base/base.json', 'rb').read()
assert sha(f'{kiri}/base/base.tar.zst') == sha(f'{W}/kiri-base/base.tar.zst') == base['sha256']
assert os.path.getsize(f'{kiri}/base/base.tar.zst') == base['size']
assert sha(f'{kiri}/start.mjs') == sha(f'{APPS}/workstation/kiri/start.mjs')
runtime = json.load(open(f'{kiri}/runtime.json'))
assert runtime == {'version': '0.3.0', 'archive': 'Kiri-0.3.0-arm64.tar.gz',
                   'sha256': '932badac44bbfa879f0260ccabff5c28314916e2b87ff7d2fab304363ba5a8c1'}, runtime
assert sha(f'{kiri}/Kiri-0.3.0-arm64.tar.gz') == runtime['sha256']
image_id = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', IMAGE],
                          capture_output=True, text=True, check=True).stdout.strip()
# Seedless (boot/CONTRACT.md 附录 B): base.json names the image's stage 0 version (export-base.mjs, from the label).
assert sorted(base) == sorted(['schema', 'platform', 'version', 'level', 'imageId', 'sha256', 'size', 'rawSize', 'stage0']), base
assert base['stage0'] >= 2, base
assert base['imageId'] == image_id and base['platform'] == 'linux/arm64' and base['version'] == VERSION, (base, image_id)
print(f'PASS Resources/kiri = {names} + base/{{base.json, base.tar.zst}}; base.tar.zst sha256 {base["sha256"]} = image {IMAGE} '
      f'{base["imageId"]}, version {base["version"]}, level {base["level"]}; start.mjs = W/source; runtime.json pinned Kiri 0.3.0')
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
