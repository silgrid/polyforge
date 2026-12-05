"""Online-upgrade smoke of the release kit (lib/smoke/smoke.py; from dev.22's smoke22.py, itself from dev.21's
smoke21.py): a host image (the last full release's <arch> image, seed --boot) upgrades online, hop by hop, to the signed
releases served by a staging channel; the last hop is the release under test. Then that release's page is checked in a
browser (--ui-check, ui-check.mjs).

The image boots --boot; each --hop VERSION=RELEASE_DIR is published to the staging channel directory (--stage-dir, the
directory Caddy serves as /bundle/dev2/<arch>) and installed online in that order.
A hop runs through the host's own update route (POST /api/host/update, dev.24 on: D24-N7) when the host serves it, and
through `docker exec … bundle.mjs upgrade` when it answers 404 (0.3.0-dev.23 and earlier); a host from ROUTE_SINCE on
must serve it.
Checks on the last hop: upgraded in place (same container), the new version after a restart, workspace/state data,
client-state and a session kept, login and settings read; then, on the new version, Pi and Claude Code installed through
the host from its default npm registry (npmmirror, the tarball checked against the official registry), the Pi
extensions' state pending, the work-item routes' unconfigured scope; the host update route (login, explicit Origin,
input, a real run of the bootstrap that keeps the version: version-not-newer); the workspace routes (hostRoot,
GET /api/workspaces/folders); then the web UI, whose bridge-less page updates through the route too.
Last, an old host's migration entry (added 12-03 after dev.26 shipped a banner that never showed; from dev.27 the image
layer of the two-layer update, lane IMGUPD): the same volumes in a new container of IMAGE as a dev.22–25 Linux host runs it
after taking the release from /bundle/dev2 — the image's own channel.json (old format, the old server; the hops above
mount the staging one), the Linux installer's PF_STATION_STATE_HOST/PF_STATION_WORKSPACE_HOST — must answer
GET /api/host/image with a legacy image of its seed version and GET /api/host/image/check with the migration due, and the
page's Settings → 主机 must show 「旧版镜像（…）」 with 「有新镜像可用」 (--legacy-image-check, legacy-image-check.mjs).
Transition code: delete this phase, LEGACY_* and legacy-image-check.mjs with the legacy images (the old server's
retirement, workstation/service/host-image.ts migrationChannel).
Feature checks are dev.24's: update them here when a feature changes.
Keep-going (RELFLOW C): the independent checks after the last hop go through check(); with SMOKE_KEEP_GOING=1 every
failed one is listed (FAIL lines) and the smoke fails once at the end; ui-check's own sections likewise (keepgoing.mjs).
Container and volume names start with --prefix (the run's pf286-devN-<arch>); they are removed at the end.
Usage: smoke.py IMAGE --boot V --hop V=DIR [--hop ...] --stage-dir DIR --stage NAME --network NET --prefix P
                --channel-json FILE --platform linux/ARCH --ui-check FILE --legacy-image-check FILE --client-dir DIR --shot DIR
                --legacy-origin ORIGIN [--keep]
"""
import argparse
import http.client
import json
import os
import re
import secrets
import shutil
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('image')
parser.add_argument('--boot', required=True)
parser.add_argument('--hop', action='append', required=True)
parser.add_argument('--stage-dir', required=True)
parser.add_argument('--stage', required=True)
parser.add_argument('--network', required=True)
parser.add_argument('--channel-json', required=True)
parser.add_argument('--platform', required=True)
parser.add_argument('--ui-check', required=True)
parser.add_argument('--legacy-image-check', required=True)
parser.add_argument('--legacy-origin', required=True)
parser.add_argument('--shot', required=True)
parser.add_argument('--keep', action='store_true')
parser.add_argument('--prefix', required=True)
parser.add_argument('--client-dir', required=True)
args = parser.parse_args()

hops = [tuple(hop.split('=', 1)) for hop in args.hop]
LATEST = hops[-1][0]
PREVIOUS = hops[-2][0] if len(hops) > 1 else args.boot
arch = args.platform.split('/', 1)[1]
STATE = '/var/lib/polyforge/station'
SESSIONS = STATE + '/sessions'
UPDATER = '/opt/polyforge/bootstrap/bundle.mjs'
PORT = {'amd64': 30143, 'arm64': 30144}[arch]
ORIGIN = f'http://127.0.0.1:{PORT}'
ROUTE_SINCE = '0.3.0-dev.24'   # the first release whose host serves /api/host/update (D24-N7)
# The legacy image phase (transition code, see the docstring): the old server dev.22–25 images name (common.sh ORIGIN, from
# the release config), and the data directory the Linux installer would have been given (its state directory is DIR/station).
LEGACY_ORIGIN = args.legacy_origin
LEGACY_DATA_DIR = '/srv/polyforge/data'
name = f'{args.prefix}-smoke-' + secrets.token_hex(4)
state_volume, workspace_volume = name + '-state', name + '-workspace'
password = secrets.token_hex(24)
marker = secrets.token_hex(12)


def log(message):
    print(message, flush=True)


KEEP_GOING = os.environ.get('SMOKE_KEEP_GOING') == '1'
failures = []


def check(ok, detail):
    """An independent check (RELFLOW C). Without SMOKE_KEEP_GOING it fails at once, as an assert did; with it
    (dev-release.sh --keep-going) a failure is logged and recorded and the smoke goes on: the recorded ones fail it at the
    end, all listed. The steps that later checks need (hops, restart, logins, container runs) still stop it at once."""
    if ok:
        return True
    if not KEEP_GOING:
        raise AssertionError(detail)
    failures.append(str(detail)[:300])
    log(f'FAIL {str(detail)[:600]}')
    return False


def docker(*cmd, timeout=180, check=True):
    proc = subprocess.run(['docker', *cmd], capture_output=True, text=True, timeout=timeout, check=False)
    if check and proc.returncode != 0:
        raise RuntimeError(f'docker {cmd[:3]} failed ({proc.returncode}): {proc.stderr.strip()[-600:]}')
    return proc.stdout.strip()


def version_key(version):
    """X.Y.Z-dev.N ranks before X.Y.Z (lib/common.sh version_cmp)."""
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)(?:-dev\.(\d+))?', version)
    assert match, version
    x, y, z, dev = match.groups()
    return (int(x), int(y), int(z), int(dev) if dev is not None else float('inf'))


def api(path, body=None, cookie=None, method=None, timeout=30, origin=ORIGIN):
    connection = http.client.HTTPConnection('127.0.0.1', PORT, timeout=timeout)
    headers = {'Host': f'127.0.0.1:{PORT}'}
    if origin:
        headers['Origin'] = origin
    if body is not None:
        headers['Content-Type'] = 'application/json'
    if cookie:
        headers['Cookie'] = cookie
    try:
        connection.request(method or ('POST' if body is not None else 'GET'), path,
                           json.dumps(body) if body is not None else None, headers)
        response = connection.getresponse()
        data = response.read()
        try:
            parsed = json.loads(data) if data else None
        except ValueError:
            parsed = {'_text': data.decode('utf8', 'replace')[:300]}
        return response.status, response.getheader('Set-Cookie'), parsed
    finally:
        connection.close()


def login(wait=600):
    deadline = time.monotonic() + wait
    last = None
    while time.monotonic() < deadline:
        try:
            code, cookie, body = api('/api/web-auth', {'password': password}, timeout=10)
            if code == 200 and cookie:
                return cookie.split(';', 1)[0]
            last = (code, body)
        except (OSError, ValueError) as error:
            last = error
        time.sleep(.5)
    raise RuntimeError(f'Host did not accept login: {last}')


def bundle(*segments):
    return json.loads(docker('exec', name, 'node', UPDATER, *segments, timeout=900))


def host_update(cookie, version, wait=1200):
    """The page's update of its own host (dev.24, D24-N7): POST /api/host/update {version} (202), then its GET until this
    run is done. A restart in between (connection refused or reset, the front's 502/503, a login the new service no
    longer knows) is waited out. Returns the done status and the cookie."""
    code, _, started = api('/api/host/update', {'version': version}, cookie, timeout=60)
    assert code == 202 and started.get('phase') in ('running', 'done') and started.get('version') == version, (code, started)
    run = started['id']
    seen = []
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        time.sleep(1)
        try:
            code, _, status = api('/api/host/update', cookie=cookie, timeout=10)
        except (OSError, http.client.HTTPException) as error:
            seen.append(type(error).__name__)
            continue
        if code == 401:
            seen.append('401')
            cookie = login()
            continue
        if code in (502, 503):
            seen.append(str(code))
            continue
        assert code == 200, (code, status)
        seen.append(status.get('step') or status.get('phase'))
        if status.get('id') == run and status.get('phase') == 'done':
            log(f'INFO /api/host/update {version}: 202 {started.get("phase")}/{started.get("step")}, then '
                f'{" ".join(dict.fromkeys(seen))}: {status["result"]}')
            return status, cookie
    raise RuntimeError(f'the host update to {version} did not end: {seen[-10:]}')


def settings(cookie):
    code, _, data = api('/api/settings', cookie=cookie, timeout=120)
    assert code == 200 and data.get('version'), (code, data)
    if 'workflows' in data:
        # Bundles before 0.3.0-dev.28 list the lanes in the settings.
        assert len(data['workflows']) >= 5, (code, data)
    else:
        # From 0.3.0-dev.28 the lanes are the 工作流 page's (per workspace); the settings still read `pf workflows` for
        # the tier catalog, where a tier other than default is builtin only when a built-in lane names it
        # (settings-service.ts builtinTierNames).
        tiers = data.get('tiers') or []
        assert not (data.get('issues') or {}).get('tiers') and \
            any(tier.get('builtin') and tier.get('id') != 'default' for tier in tiers), (code, data)
    return data


def wait_harness(cookie, harness, wait=900):
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        code, _, result = api('/api/harnesses', cookie=cookie, timeout=60)
        assert code == 200, result
        row = next(row for row in result['harnesses'] if row['id'] == harness)
        if row['state'] == 'failed':
            print(docker('logs', '--tail', '80', name, check=False), flush=True)
            raise AssertionError(row)
        if row['state'] == 'ready':
            return row
        time.sleep(2)
    raise RuntimeError(f'Harness {harness} did not become ready')


def sh(script, stdin=None):
    if stdin is None:
        return docker('exec', name, 'bash', '-c', script)
    proc = subprocess.run(['docker', 'exec', '-i', name, 'bash', '-c', script], input=stdin, capture_output=True, text=True,
                          timeout=120, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f'docker exec failed ({proc.returncode}): {proc.stderr.strip()[-600:]}')
    return proc.stdout.strip()


def session_ids(cookie):
    code, _, listed = api('/api/sessions', cookie=cookie)
    assert code == 200, (code, listed)
    return {row['id'] for row in listed['sessions']}


def stage(version, release):
    """Serve RELEASE (a signed release/dev2/<arch> directory) on the staging channel: ZIP, sig, then manifest."""
    with open(os.path.join(release, 'manifest.json')) as handle:
        manifest = json.load(handle)
    assert manifest['version'] == version, (manifest, version)
    for item in [manifest['archive'], 'manifest.sig', 'manifest.json']:
        temp = os.path.join(args.stage_dir, f'.{item}.staging')
        shutil.copyfile(os.path.join(release, item), temp)
        os.chmod(temp, 0o644)
        os.replace(temp, os.path.join(args.stage_dir, item))
    with open(os.path.join(release, 'manifest.json'), 'rb') as handle:
        want = handle.read()
    served = subprocess.run(['docker', 'exec', args.stage, 'wget', '-qO-',
                             f'http://127.0.0.1:8080/bundle/dev2/{arch}/manifest.json'], capture_output=True, timeout=30)
    assert served.returncode == 0 and served.stdout == want, served
    log(f'INFO staging channel now serves {version} ({manifest["archive"]} sha256 {manifest["sha256"]})')


ui_state = {'theme': 'dark', 'chatFontSize': '18'}
try:
    identity = docker('run', '--detach', '--init', '--name', name, '--pull=never', '--platform', args.platform,
                      '-p', f'127.0.0.1:{PORT}:30141', '--network', args.network,
                      '--mount', f'type=bind,src={args.channel_json},dst=/opt/polyforge/bootstrap/channel.json,readonly',
                      '-e', f'PF_STATION_ORIGIN={ORIGIN}', '-e', f'PF_STATION_PASSWORD={password}',
                      '--mount', f'type=volume,src={state_volume},dst={STATE}',
                      '--mount', f'type=volume,src={workspace_volume},dst=/workspace', args.image)
    cookie = login()
    before = settings(cookie)
    assert before['bundleVersion'] == args.boot, before.get('bundleVersion')
    log(f'PASS {args.image} boots Bundle {before["bundleVersion"]} (pf {before["version"]}), login and settings read')

    # Data the upgrade must keep: files on both volumes, the page's client-state, harness installs and a session.
    sh(f'printf %s {marker} > /workspace/smoke-marker.txt && printf %s {marker} > {STATE}/smoke-marker.txt')
    code, _, saved = api('/api/client-state', ui_state, cookie, method='PATCH')
    assert code == 200 and all(saved['state'].get(k) == v for k, v in ui_state.items()), (code, saved)
    # The kept session is written as the station stores one (meta.json and history.jsonl): no harness is installed yet on
    # the boot version (ensure_session needs one); the new release installs them through its own registry path below.
    kept_session = '6f1d2c3a-0000-4000-8000-0000000000fb'
    sh(f'umask 077 && mkdir -p {SESSIONS}/{kept_session}/runtime && printf %s '
       f'\'{{"id":"{kept_session}","harness":"pi","cwd":"/workspace","createdAt":1764547200000,"inFlight":false,"firstMessage":"保留的会话"}}\' '
       f'> {SESSIONS}/{kept_session}/meta.json && printf "%s\\n" '
       f'\'{{"id":"kept-1","message":{{"role":"user","content":[{{"type":"text","text":"保留的会话"}}]}},"at":1764547200000}}\' '
       f'> {SESSIONS}/{kept_session}/history.jsonl')
    log(f'INFO session {kept_session} written on {args.boot} as the station stores it (listed after the upgrade restarts the station)')

    current = args.boot
    for version, release in hops:
        stage(version, release)
        discovered = bundle('check')   # not `check`: that is the keep-going check() below
        assert discovered == {'current': current, 'latest': version, 'upgradable': True}, discovered
        log(f'PASS discovery from the staging channel {discovered}')
        code, _, probe = api('/api/host/update', cookie=cookie)
        assert code in (200, 404), (code, probe)
        assert code == 200 or version_key(current) < version_key(ROUTE_SINCE), f'{current} answers {code} on /api/host/update'
        if code == 200:
            done, cookie = host_update(cookie, version)
            result = done['result']
        else:
            result = bundle('upgrade', version)
        log(f'INFO hop {current} -> {version} through {"POST /api/host/update" if code == 200 else "docker exec bundle.mjs upgrade (no route: 404)"}')
        assert result == {'status': 'upgraded', 'version': version}, result
        assert docker('inspect', '--format', '{{.Id}}', name) == identity
        cookie = login()
        after = settings(cookie)
        assert after['bundleVersion'] == version and after['bundlePreviousVersion'] == current, after
        assert bundle('check')['current'] == version
        log(f'PASS online upgrade {current} -> {result}: same container {identity[:12]}, settings Bundle '
            f'{after["bundleVersion"]} previous {after["bundlePreviousVersion"]}, pf {after["version"]}')
        current = version

    # From dev.22 on, the harnesses install from the host's npm registry, npmmirror by default, each tarball checked
    # against the official registry; an install in progress says since when.
    code, _, listed = api('/api/harnesses', cookie=cookie, timeout=60)
    assert code == 200 and listed.get('registry') == {'choice': 'npmmirror', 'url': 'https://registry.npmmirror.com/'}, listed
    for harness in ('pi', 'claude'):
        began = time.monotonic()
        code, _, result = api('/api/harnesses', {'harness': harness}, cookie, timeout=120)
        assert code in (200, 202), (harness, code, result)
        row = next(row for row in result['harnesses'] if row['id'] == harness)
        assert row['state'] == 'ready' or isinstance(row.get('startedAt'), int), row
        row = wait_harness(cookie, harness)
        log(f'PASS harness {harness} installed on {LATEST} from npmmirror in {time.monotonic() - began:.0f} s: {row.get("version")}')
    warned = [line for line in docker('logs', name, check=False).splitlines() if line.startswith('[harnesses]')]
    log(f'INFO host log [harnesses] lines: {warned or "none"}')
    # dev.25 (D25-fix L8, R2-A-10): the Pi extensions' state comes from GET /api/harnesses only, no longer from Settings.
    code, _, now = api('/api/settings', cookie=cookie, timeout=120)
    ok = check(code == 200 and 'piExtensions' not in now and 'piExtensions' not in now['issues'],
               ('/api/settings carries no piExtensions', code, now.get('piExtensions') if isinstance(now, dict) else now))
    code, _, rows = api('/api/harnesses', cookie=cookie, timeout=60)
    ok &= check(code == 200 and rows.get('piExtensions') == {'state': 'pending'},
                ('/api/harnesses piExtensions pending', code, rows.get('piExtensions') if isinstance(rows, dict) else rows))
    code, _, cards = api('/api/polyforge/cards', cookie=cookie, timeout=60)
    ok &= check(code == 200 and cards.get('unconfigured') is True and cards.get('cards') is None, ('/api/polyforge/cards unconfigured', code, cards))
    if ok:
        log(f'PASS harnesses piExtensions {rows["piExtensions"]} (not in settings, no issue); '
            '/api/polyforge/cards unconfigured (no AIHub · 项目 linked)')

    # A session the UI opens after the restart: a prompt and a reply in its history projection, its title in meta.json.
    code, _, made = api('/api/agent/new', {'type': 'ensure_session', 'harness': 'pi', 'cwd': '/workspace'}, cookie)
    assert code == 200 and made.get('success'), (code, made)
    ui_session = made['sessionId']
    now = int(time.time() * 1000)
    rows = [{'id': 'smoke-row-1', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': '冒烟提问'}]}, 'at': now - 60_000},
            {'id': 'smoke-row-2', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': '冒烟回答'}]}, 'at': now - 30_000}]
    sh(f'umask 077 && cat > {SESSIONS}/{ui_session}/history.jsonl', ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows))
    sh(f"cd {SESSIONS}/{ui_session} && node -e 'const fs = require(\"fs\"); const m = JSON.parse(fs.readFileSync(\"meta.json\", \"utf8\"));"
       f" m.firstMessage = \"冒烟提问\"; fs.writeFileSync(\".meta.tmp\", JSON.stringify(m), {{ mode: 0o600 }}); fs.renameSync(\".meta.tmp\", \"meta.json\")'")
    log(f'INFO session {ui_session} seeded with a prompt and a reply for the UI check')

    docker('restart', name, timeout=300)
    assert docker('inspect', '--format', '{{.Id}}', name) == identity
    cookie = login()
    restored = settings(cookie)
    assert restored['bundleVersion'] == LATEST and restored['bundlePreviousVersion'] == PREVIOUS, restored
    assert bundle('check') == {'current': LATEST, 'latest': LATEST, 'upgradable': False}
    log(f'PASS restart keeps {LATEST} (settings Bundle {restored["bundleVersion"]} previous {restored["bundlePreviousVersion"]}, '
        f'pf {restored["version"]}; bundle.mjs check current {LATEST}, not upgradable)')
    out = sh(f'cat /workspace/smoke-marker.txt; echo; cat {STATE}/smoke-marker.txt')
    assert out.split() == [marker, marker], out
    code, _, loaded = api('/api/client-state', cookie=cookie)
    assert code == 200 and all(loaded['state'].get(k) == v for k, v in ui_state.items()), (code, loaded)
    assert kept_session in session_ids(cookie)
    harnesses = {h: wait_harness(cookie, h, wait=120).get('version') for h in ('pi', 'claude')}
    log(f'PASS data kept across upgrade and restart: workspace and state markers, client-state {loaded["state"]}, '
        f'session {kept_session}; harnesses after the restart {harnesses}')

    # dev.24 (D24-N7): the host update route on the new version. Login and an explicit Origin (the service's own) are
    # required, the input is checked, and a real run of the bootstrap's upgrade, detached from the service, reports back:
    # here to the version it runs, so it keeps it (version-not-newer). The UI's bridge-less page runs another below.
    code, _, _ = api('/api/host/update')
    ok = check(code == 401, ('GET /api/host/update without login: 401', code))
    for origin in (None, 'http://elsewhere.invalid'):
        code, _, refused = api('/api/host/update', {'version': LATEST}, cookie, origin=origin)
        ok &= check(code == 403, ('POST /api/host/update without or with a foreign Origin: 403', origin, code, refused))
    code, _, refused = api('/api/host/update', {'version': 'latest'}, cookie)
    ok &= check(code == 400, ('POST /api/host/update with a bad version: 400', code, refused))
    # Idle, or done with the last hop when that hop ran through the route.
    code, _, before_run = api('/api/host/update', cookie=cookie)
    ok &= check(code == 200 and (before_run == {'phase': 'idle'} or before_run.get('phase') == 'done' and
                                 before_run['result'] == {'status': 'upgraded', 'version': LATEST}), ('update route idle', code, before_run))
    done, cookie = host_update(cookie, LATEST)
    ok &= check(done['result'] == {'status': 'unchanged', 'version': LATEST, 'reason': 'version-not-newer'}, ('route update to itself', done))
    ok &= check(docker('inspect', '--format', '{{.Id}}', name) == identity and bundle('check')['current'] == LATEST,
                f'after the route update: same container, still {LATEST}')
    if ok:
        log(f'PASS /api/host/update on {LATEST}: 401 without login, 403 without or with a foreign Origin, 400 for a bad '
            f'version; POST {LATEST} 202 ran the bootstrap detached: {done["result"]}, same container, still {LATEST}')

    # The workspace routes: no host path in the Kiri image (hostRoot null), the first-level folders.
    sh('mkdir -p /workspace/smoke-existing /workspace/.smoke-hidden && printf "# 冒烟文件\\n\\n文件标签里的内容。\\n" > /workspace/smoke-file.md')
    code, _, index = api('/api/workspaces', cookie=cookie)
    ok = check(code == 200 and index.get('hostRoot') is None and index.get('root') == '/workspace', ('/api/workspaces', code, index))
    code, _, listed = api('/api/workspaces/folders', cookie=cookie)
    folders = listed.get('folders') if isinstance(listed, dict) else None
    ok &= check(code == 200 and folders is not None and {'name': 'smoke-existing', 'state': 'free'} in folders,
                ('/api/workspaces/folders lists smoke-existing', code, listed))
    ok &= check(folders is not None and not any(row['name'].startswith('.') for row in folders), ('/api/workspaces/folders hides dot folders', listed))
    code, _, refused = api('/api/workspaces/folders?x=1', cookie=cookie)
    ok &= check(code == 400, ('/api/workspaces/folders with a query: 400', code, refused))
    if ok:
        log(f'PASS /api/workspaces hostRoot null, root /workspace; /api/workspaces/folders {listed}; a query answers 400')

    # The web UI of the new release.
    os.makedirs(args.shot, exist_ok=True)
    ui = subprocess.run(['node', args.ui_check, ORIGIN, args.shot, ui_session, LATEST], input=password, capture_output=True,
                        text=True, timeout=900, env={**os.environ, 'SMOKE_CLIENT_DIR': args.client_dir})
    print(ui.stdout, end='', flush=True)
    if ui.returncode != 0:
        print(ui.stderr[-3000:], flush=True)
    # A failed ui-check (keep-going: with every failed section in its FAIL lines) skips what depends on the page's actions.
    if check(ui.returncode == 0, f'ui-check failed ({ui.returncode})'):
        report = json.loads(ui.stdout.strip().splitlines()[-1])
        check(report['session'] == ui_session and report['streams'] == 1 and report['legacyEvents'] == 0, ('ui-check report', report))
        # What the dialog made: the folder and its registration.
        code, _, index = api('/api/workspaces', cookie=cookie)
        made = next(row for row in index['workspaces'] if row['path'] == '/workspace/smoke-ws')
        ok = check(made['name'] == 'smoke-ws' and made['bindings'] == [], ('the dialog\'s workspace', made))
        # dev.21 on: the station runs with umask 077 and sets 0750 explicitly after mkdir.
        owner, mode = sh('stat -c "%U %a" /workspace/smoke-ws').split()
        ok &= check(owner == 'node' and mode == '750', ('/workspace/smoke-ws owner node mode 750', owner, mode))
        umask = sh("for p in $(pgrep -u node -f 'station|src.ts'); do grep -m1 Umask /proc/$p/status; done | sort -u")
        log(f'INFO station process umask: {umask!r}')
        # The terminals the UI closed for the update are gone on the host too.
        code, _, terminals = api('/api/workstation/terminals', cookie=cookie)
        ok &= check(code == 200 and terminals == {'running': 0}, ('no terminal left after 关闭终端并更新', code, terminals))
        # The UI's bridge-less page updated through the route: to a version the channel does not serve, so nothing changed.
        code, _, last = api('/api/host/update', cookie=cookie)
        ok &= check(code == 200 and last.get('phase') == 'done' and last.get('version') == report['hostUpdate'] and
                    last['result'] == {'status': 'unchanged', 'version': LATEST, 'reason': 'channel-version-changed'},
                    ('the page\'s route update', code, last))
        ok &= check(bundle('check')['current'] == LATEST, f'still {LATEST} after the page\'s route update')
        if ok:
            log(f'PASS the page\'s route update to {report["hostUpdate"]}: {last["result"]}; the host still runs {LATEST}')
            log(f'PASS the dialog created /workspace/smoke-ws (owner {owner}, mode {mode}), registered as {made["name"]} with bindings {made["bindings"]}')

    # An old host's migration entry (transition code, see the docstring). The image's own channel.json first: a start image
    # that does not name the old server is no legacy image, and smoke.sh only takes dev.22–25 images.
    own = json.loads(docker('run', '--rm', '--pull=never', '--platform', args.platform, '--network', 'none', '--entrypoint', 'cat',
                            args.image, '/opt/polyforge/bootstrap/channel.json'))
    check(own.get('origin') == LEGACY_ORIGIN and 'origins' not in own, ('the start image\'s own channel.json names the old server', own))
    docker('stop', '--time', '90', name, timeout=150)
    docker('rm', name)
    # The same volumes, port and network; no channel.json mount; the Linux installer's two host directories. The old
    # launcher reads its channel only for check/upgrade, which nothing below asks.
    identity = docker('run', '--detach', '--init', '--name', name, '--pull=never', '--platform', args.platform,
                      '-p', f'127.0.0.1:{PORT}:30141', '--network', args.network,
                      '-e', f'PF_STATION_ORIGIN={ORIGIN}', '-e', f'PF_STATION_PASSWORD={password}',
                      '-e', f'PF_STATION_STATE_HOST={LEGACY_DATA_DIR}/station', '-e', f'PF_STATION_WORKSPACE_HOST={LEGACY_DATA_DIR}/workspace',
                      '--mount', f'type=volume,src={state_volume},dst={STATE}',
                      '--mount', f'type=volume,src={workspace_volume},dst=/workspace', args.image)
    cookie = login()
    ok = check(settings(cookie)['bundleVersion'] == LATEST, f'{LATEST} under the old launcher')
    # The station's own environment (no pgrep in these images; the pattern does not match this shell's own command line):
    # the old launcher sets no PF_STATION_LAUNCHER. Under QEMU (arm64 on amd64) the command line starts with qemu-<arch>.
    env = sh("for p in /proc/[0-9]*; do if tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -qE '^([^ ]*qemu-[a-z0-9_]+ )?[^ ]*node .*/station/src[.]ts '; then "
             "tr '\\0' '\\n' < $p/environ; fi; done").splitlines()
    ok &= check(f'PF_STATION_STATE_HOST={LEGACY_DATA_DIR}/station' in env and not any(line.startswith('PF_STATION_LAUNCHER=') for line in env),
                ('the station\'s environment under the old launcher', env))
    # The image layer's facts: no base.json, the old channel.json, the seed's version; a Linux host with its data directory.
    host = {'platform': 'linux', 'dataDir': LEGACY_DATA_DIR}
    code, _, facts = api('/api/host/image', cookie=cookie)
    ok &= check(code == 200 and facts == {'image': {'kind': 'legacy', 'version': args.boot}, 'host': host}, ('GET /api/host/image', code, facts))
    # Its check: the migration is due whatever the new channel answers (this network may not reach it: channelError then).
    code, _, checked = api('/api/host/image/check', cookie=cookie)
    ok &= check(code == 200 and isinstance(facts, dict) and checked.get('image') == facts.get('image') and
                checked.get('update') == {'available': True, 'reasons': ['legacy']}, ('GET /api/host/image/check', code, checked))
    # Never a query string: the host refuses one (the dev.26 banner's failure).
    code, _, refused = api('/api/host/image?for=image', cookie=cookie)
    ok &= check(code == 400, ('GET /api/host/image with a query: 400', code, refused))
    if ok:
        log(f'PASS {LATEST} under the {args.boot} image\'s old launcher with its own channel.json ({LEGACY_ORIGIN}): '
            f'GET /api/host/image {facts}; check update {checked["update"]}'
            f'{"; channel " + checked["channelError"]["code"] if "channelError" in checked else ""}')
    shown = subprocess.run(['node', args.legacy_image_check, ORIGIN, args.shot, args.boot], input=password, capture_output=True,
                           text=True, timeout=300, env={**os.environ, 'SMOKE_CLIENT_DIR': args.client_dir})
    print(shown.stdout, end='', flush=True)
    if shown.returncode != 0:
        print(shown.stderr[-3000:], flush=True)
    if check(shown.returncode == 0, f'legacy-image-check failed ({shown.returncode})'):
        check(json.loads(shown.stdout.strip().splitlines()[-1]).get('legacy') is True, 'legacy-image-check report: legacy')
    if failures:
        raise RuntimeError(f'{len(failures)} check(s) failed (SMOKE_KEEP_GOING): ' + ' | '.join(failures))
except BaseException:
    print(docker('logs', '--tail', '60', name, check=False), flush=True)
    raise
finally:
    if args.keep:
        log(f'KEEP container={name} state={state_volume} workspace={workspace_volume}')
    else:
        docker('rm', '-f', name, check=False)
        docker('volume', 'rm', state_volume, workspace_volume, check=False)
