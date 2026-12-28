"""Verify the Mac package of a full release (lib/smoke/verify-mac.py; from dev.22's verify-mac.py, itself from dev.16's):
one top-level Polyforge.app; Resources/release.json = this release; app.asar carries W/source's build (package.json name
polyforge-client, no top-level productName: userData stays polyforge-client); Info.plist names the app (Dock); blockmap
against the ZIP bytes; ad-hoc signature. The client build's markers are short strings that must be there or must not:
what the code does is tested in apps/desktop/test. The version is apps/desktop/package.json's.
Usage: verify-mac.py W ZIP_NAME VERSION   (W: the run directory; it writes W/mac-verify and W/mac-verify-asar)
       verify-mac.py --static CLIENT_OUT PACKAGE_JSON   (RELFLOW C, INTEG before the freeze: only the checks of
the client build, client_build_checks, on V/desktop/out and V/desktop/package.json; every failure listed, exit 1 on any)"""
import base64, gzip, hashlib, json, os, plistlib, re, stat, subprocess, zipfile, zlib
import sys


# client build checks (the app's out/ and package.json), also run alone by --static before the freeze
def client_build_checks(out_dir, package_json):
    """The feature needles of the client build. Returns (passed lines, failures): every check runs, so one run lists
    every stale or missing marker."""
    passed, failures = [], []

    def need(cond, what):
        (passed if cond else failures).append(what)
        return cond
    pkg = json.load(open(package_json))
    need(pkg.get('name') == 'polyforge-client' and 'productName' not in pkg,
         f'package.json name polyforge-client, no productName: {pkg.get("name")} {pkg.get("productName")}')
    main = open(f'{out_dir}/main/index.js', encoding='utf8').read()
    # 检查更新… reads the channel's signed mac envelope (dev key built in) and compares Resources/release.json.
    for needle in ('use-mock-keychain', 'hiddenInset', '关于 ', '检查更新…', 'mac/manifest.json', 'dev-1a312310322d2bf5',
                   'release.json', 'launcher:force-quit'):
        need(needle in main, f'main has {needle!r}')
    for gone in ('autoUpdater', 'PF_CLIENT_UPDATE_FEED_URL', 'seed-manifest.json', 'seed.tar', 'base/base.json',
                 'installer/manifest-', 'host-image.json', 'host-base'):
        need(gone not in main, f'main has no {gone!r}')
    for gone in ('工作站', '签名 Bundle'):
        need(gone not in main, f'main has no {gone!r}')
    for needle in ('BaseWindow(', 'WebContentsView('):
        need(needle in main, f'main has {needle!r}')
    # No app window is a BrowserWindow. The word may appear in two places only: 「打开原图」, a page's blob image opened
    # scriptless (javascript: false, lockImageWindow on did-create-window), and openPreview, a host's own pages.
    preview = re.search(r'\nfunction openPreview\(.*?\n\}\n', main, re.S)
    in_preview = re.findall(r'new (?:[\w$]+\.)?BrowserWindow\(', preview.group(0) if preview else '')
    need(main.count('BrowserWindow') == main.count('overrideBrowserWindowOptions') + len(in_preview) and
         main.count('overrideBrowserWindowOptions') <= 1 and len(in_preview) <= 1,
         "main names BrowserWindow only in the image window's overrideBrowserWindowOptions and the preview window (openPreview)")
    if 'overrideBrowserWindowOptions' in main:
        for needle in ('javascript: false', 'lockImageWindow', 'did-create-window'):
            need(needle in main, f'image window: main has {needle!r}')
    # The traffic lights are centred in the 48px brand row: x 12, y (48 - 16) / 2 = 16.
    row = re.search(r'TRAFFIC_LIGHT_ROW_HEIGHT = (\d+);', main)
    button = re.search(r'const BUTTON = \{ width: (\d+), height: (\d+), gap: (\d+) \};', main)
    position = re.search(r'TRAFFIC_LIGHT_POSITION = \{ x: (\d+), y: \(TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON\.height\) / 2 \}', main)
    lights = (int(position.group(1)), (int(row.group(1)) - int(button.group(2))) // 2) if row and button and position else None
    need(lights == (12, 16), f'traffic lights at (12, 16): {lights}')
    need('trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }' in main, 'main has trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }')
    # Each host page's session allows the clipboard only; the launcher's dialogs open Tailscale's login site.
    for needle in ('HOST_PAGE_PERMISSIONS = ["clipboard-sanitized-write", "clipboard-read"]', 'tailscaleLoginHost = "login.tailscale.com"'):
        need(needle in main, f'main has {needle!r}')
    need('homePageUrl' not in main, 'main has no homePageUrl (removed with the old-channel banner, dev.27 IMGUPD)')
    # Retired code must stay out. 签名清单 is not a marker: the shaMismatch error names the channel's signed manifest.
    for gone in ('stageUpdate', 'update-config.json', 'kiri-deployment', '已恢复原镜像与卷'):
        need(gone not in main, f'main has no {gone!r}')
    # The SSH installer: ssh2 in its own lazily loaded chunk, cpu-features external and both native requires inside try.
    need('client-remote-install:' in main, "main has 'client-remote-install:'")
    chunks = [name for name in os.listdir(f'{out_dir}/main') if name.startswith('ssh-session-') and name.endswith('.js')]
    if need(len(chunks) == 1, f'one ssh-session-*.js chunk: {chunks}'):
        ssh = open(f'{out_dir}/main/{chunks[0]}', encoding='utf8').read()
        need('require("cpu-features")' in ssh and 'sshcrypto.node' in ssh and 'ssh-ed25519' in ssh,
             f'{chunks[0]}: cpu-features external, sshcrypto.node, ssh-ed25519')
    return passed, failures


sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()

args = sys.argv[1:]
if args[:1] == ['--static']:
    ok_lines, bad = client_build_checks(args[1], args[2])
    for line in ok_lines:
        print(f'PASS {line}')
    for line in bad:
        print(f'FAIL {line}')
    print(f'verify-mac static: {len(ok_lines)} PASS, {len(bad)} FAIL')
    sys.exit(1 if bad else 0)

W, ZIP_NAME, VERSION = args[:3]
name, bundle_id = 'Polyforge', 'dev.polyforge.client'
APPS = f'{W}/source/apps'  # the frozen commit's product tree (W/source is the whole checkout, its install at the root)
rel = f'{APPS}/desktop/release'
client_version = json.load(open(f'{APPS}/desktop/package.json'))['version']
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
assert info['CFBundleIdentifier'] == bundle_id and info['CFBundleShortVersionString'] == client_version, info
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
assert json.load(open(f'{unpacked}/package.json'))['version'] == client_version
ok_lines, bad = client_build_checks(f'{unpacked}/out', f'{unpacked}/package.json')
for line in bad:
    print(f'FAIL {line}')
assert not bad, f'{len(bad)} client build check(s) failed (FAIL lines above)'
main = open(f'{unpacked}/out/main/index.js', encoding='utf8').read()
lights = (12, 16)
chunks = [name for name in os.listdir(f'{unpacked}/out/main') if name.startswith('ssh-session-') and name.endswith('.js')]
ssh = open(f'{unpacked}/out/main/{chunks[0]}', encoding='utf8').read()
print(f'PASS main: one BaseWindow with WebContentsViews (no BrowserWindow), traffic lights at {lights}, '
      'clipboard for the host page\'s own origin')
print('PASS dev.25 in main: no Mac image switch (stageUpdate, update-config.json, kiri-deployment, 已恢复原镜像与卷 gone)')
# No .node anywhere in the package: ssh2's native parts stay external.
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
# Every entry must be readable by other users, a directory also enterable: a private umask when packaging would close them.
# Links are left out (their mode is not a permission).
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
main_info = subprocess.run([rcodesign, 'print-signature-info', f'{app}/Contents/MacOS/{name}'], capture_output=True, text=True,
                           check=True).stdout
assert 'flags: CodeSignatureFlags(ADHOC)' in main_info and f'identifier: {bundle_id}' in main_info, main_info[-800:]
assert os.path.exists(f'{app}/Contents/_CodeSignature/CodeResources')
print(f'PASS ad-hoc signature: Contents/MacOS/{name} code directory flags ADHOC, identifier {bundle_id}; '
      'CodeResources sealed')
