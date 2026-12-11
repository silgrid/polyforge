"""The local smokes of the host images (M-design §7.3; seedless images since dev.27, boot/CONTRACT.md 附录 B) on real
host images, before anything is published. A seedless image's first boot downloads the channel's Bundle: every mode
points its stations at a local test channel and chooses what that channel serves (serve(): manifest-<v>.json →
manifest.json, atomically), so the first boot installs V and a later `check` sees the target.

  msmoke.py prepare --work DIR --source W/source/apps --bundle W/bundle/<arch> --pf-artifact W/pf-artifact/<arch>
                    --runtime DIR --web W/web --image HOST_IMAGE --version V --arch ARCH --tag PREFIX
      The local test channel, signed with a throwaway key (never the dev key: the dev key signs no test or broken
      package). Its private key is DIR/secrets/test.pem (0600), removed by the caller with DIR.
      - first:  package.mjs again for V with the test key: the five component ZIPs must be the real ones byte for byte
                (same inputs, reproducible), only the envelope differs (what a new volume's first boot installs);
      - next:   V.1 (a development build: its next .dev.N), the same inputs (a good M+1);
      - broken: V.2, its station/launcher/supervise.mjs made unparsable (a candidate that never comes up);
      - image PREFIX-testkey: HOST_IMAGE + a channel.json of the test key (self-check passes; no seed: seedless);
      - DIR/srv/{good,broken}/channels/test/: bundle/<arch>/manifest-<v>.json (good: V, V.1; broken: V, V.2)
        + blobs/sha256/<sha256> (the channel layout stage 0 and stage 1 read); manifest.json = V in each
        (serve() switches it); DIR/srv down world-readable, whatever the umask (its servers run as other users);
        DIR/testchan.json names it all.
  msmoke.py channel-upgrade --work DIR --prefix P --platform linux/ARCH --image IMAGE --release W/bundle/<arch>
                    --public-key PEM --key-id ID --channel CH --version V
      smoke-bundle: this release's real signed envelope and ZIPs (never re-signed) in a local copy of the distribution
      channel (DIR/srv/real/channels/CH), an IMAGE of that key pointed at it by a mounted channel.json: the first boot
      of an empty volume downloads and runs V itself.
  msmoke.py local-channel --work DIR --prefix P --subnet CIDR
      smoke-local's installer modes and ssh-e2e (INTEG2, dev.27): stations the installer starts cannot mount a
      channel.json, so the channel goes into an image. DIR/srv/local = the good tree (hard links) serving V; a network P-net
      of CIDR whose gateway is a host address every container reaches (the DinD's inner ones too; a throwaway container
      joins it first: an engine may bring the bridge up only then); a Caddy P-serve on the
      host network listening on that gateway (a free port); image P:test (the installer refuses :latest) = the test-key image with a channel.json naming
      that origin (self-check in the build). Checks the served manifest.json is V's; DIR/local-channel-P.json names it all.
  msmoke.py local-channel-down --work DIR --prefix P
      removes P-serve, P-net and image P:test.
  msmoke.py MODE --work DIR --prefix P --platform linux/ARCH [--image HOST_IMAGE]
      upgrade          the test-key image's first boot installs V from the test channel (AIHub running), then it
                       upgrades online to V.1:
                       upgraded, selection {current V.1, previous V}, the AIHub upgrade snapshot V-to-V.1 kept, data kept
      rollback-broken  the same towards V.2 (launcher broken): rolled-back with a reason, selection back on V (same id),
                       the AIHub store byte for byte as before (hub stopped for both reads), data kept
      revert           online: the test-key image upgraded to V.1 reverts to V (bootloader revert, mode online);
                       offline: upgraded to V.1 again, the container stopped, `bootloader revert` in a --network none
                       container of it (as kiri/start.mjs and the Linux installer do) → reverted, then the image boots
                       that volume again on V (login, Bundle V, data kept)
  Every container, volume and network starts with --prefix (removed at the end, --keep leaves them). One PASS line per
  check, `RESULT PASS|FAIL` last; exit 0 only when every check passed.
"""
import argparse
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smokelib import STATE, Station, docker, log, wait_engine  # noqa: E402

BOOT = '/opt/polyforge/bootstrap'
CADDY = 'caddy:2.10.2-alpine'


class Failed(Exception):
    pass


def check(name, ok, detail=''):
    if not ok:
        raise Failed(f'{name}: {detail}'[:1500])
    log(f'PASS {name}' + (f' ({detail})' if detail else ''))


def run(cmd, stdin=None, timeout=900, cwd=None):
    proc = subprocess.run(cmd, stdin=stdin, capture_output=True, text=True, timeout=timeout, cwd=cwd)
    if proc.returncode != 0:
        raise RuntimeError(f'{cmd[:4]} exit {proc.returncode}: {(proc.stderr or proc.stdout)[-800:]}')
    return proc.stdout


def sha(path):
    with open(path, 'rb') as handle:
        return hashlib.sha256(handle.read()).hexdigest()


# ------------------------------------------------------------------------------------------------ prepare
def package(a, key, version, out, pf_artifact=None, launcher=None):
    pf_dir = pf_artifact or a.pf_artifact
    base = str(payload(a.bundle, a.version)['requires']['base'])
    cmd = ['node', f'{a.source}/workstation/bundle/package.mjs', '--version', version, '--channel', 'test', '--arch', a.arch,
           '--pf-artifact', pf_dir, '--aihub-sha256', sha(f'{pf_dir}/aihub'), '--runtime', a.runtime, '--web', a.web, '--out', out,
           '--published', '2026-12-01T00:00:00Z', '--requires-base', base, '--key-name', 'test',
           '--launcher', launcher or f'{a.source}/workstation/launcher']
    # The release packaged its workflows table against the channel's live one; the same history gives the same ZIP.
    if a.official_history:
        cmd += ['--official-history', a.official_history]
    with open(key, 'rb') as stdin:
        run(cmd, stdin=stdin)
    return f'{out}/{a.arch}'


def later_versions(version):
    """Two versions after VERSION in the release order: the next development build, else VERSION.1 and VERSION.2."""
    m = re.fullmatch(r'(.+\.dev\.)([1-9][0-9]*)', version)
    if m:
        return f'{m[1]}{int(m[2]) + 1}', f'{m[1]}{int(m[2]) + 2}'
    return f'{version}.1', f'{version}.2'


def payload(out, version):
    with open(f'{out}/payload-{version}.json') as handle:
        return json.load(handle)


def channel_tree(root, arch, out, version, channel='test'):
    """Adds release VERSION (package.mjs output OUT) to the channel tree ROOT: manifest-<v>.json and its blobs."""
    base = f'{root}/channels/{channel}'
    os.makedirs(f'{base}/bundle/{arch}', exist_ok=True)
    os.makedirs(f'{base}/blobs/sha256', exist_ok=True)
    shutil.copyfile(f'{out}/manifest-{version}.json', f'{base}/bundle/{arch}/manifest-{version}.json')
    for comp in payload(out, version)['components']:
        shutil.copyfile(f'{out}/components/{comp["name"]}.zip', f'{base}/blobs/sha256/{comp["sha256"]}')
    # World-readable from ROOT down (a release shell's umask 077 makes 0700/0600): its servers run as other users (the
    # stage of tailscale-e2e.py as the image's node).
    for top, _, files in os.walk(root):
        os.chmod(top, 0o755)
        for name in files:
            os.chmod(os.path.join(top, name), 0o644)


def serve(root, arch, version, channel='test'):
    """The channel tree ROOT serves VERSION from now on (its manifest.json = manifest-<v>.json, replaced atomically)."""
    base = f'{root}/channels/{channel}/bundle/{arch}'
    temp = f'{base}/.manifest-{os.getpid()}.tmp'
    shutil.copyfile(f'{base}/manifest-{version}.json', temp)
    os.chmod(temp, 0o644)
    os.replace(temp, f'{base}/manifest.json')
    log(f'INFO {root.rsplit("/", 1)[-1]} channel serves {version}')


def build_image(context, dockerfile, tag, arch):
    with open(f'{context}/Dockerfile', 'w') as handle:
        handle.write(dockerfile)
    run(['docker', 'build', '--platform', f'linux/{arch}', '--network', 'none', '-q', '-t', tag, context], timeout=1800)
    return docker('image', 'inspect', '--format', '{{.Id}}', tag)


def prepare(a):
    work = os.path.abspath(a.work)
    if os.path.exists(work):
        raise RuntimeError(f'{work} already exists')
    secret = f'{work}/secrets'
    os.makedirs(secret, 0o700)
    key, pub = f'{secret}/test.pem', f'{work}/test-public.pem'
    run(['openssl', 'genpkey', '-algorithm', 'ed25519', '-out', key])
    os.chmod(key, 0o600)
    with open(pub, 'w') as handle:
        handle.write(run(['openssl', 'pkey', '-in', key, '-pubout']))
    v, (nxt, broken_v) = a.version, later_versions(a.version)
    seed = package(a, key, v, f'{work}/pkg/first')
    real = payload(a.bundle, v)
    test = payload(seed, v)
    check('test-key first release = the release\'s five component ZIPs byte for byte',
          [(c['name'], c['sha256'], c['tree']) for c in real['components']] == [(c['name'], c['sha256'], c['tree']) for c in test['components']])
    good = package(a, key, nxt, f'{work}/pkg/next')
    launcher = f'{work}/launcher-broken'
    shutil.copytree(f'{a.source}/workstation/launcher', launcher)
    with open(f'{launcher}/supervise.mjs', 'a') as handle:
        handle.write('\nthis is not javascript (\n')
    bad = package(a, key, broken_v, f'{work}/pkg/broken', launcher=launcher)
    # channel.json of the test key; the station containers mount one naming their own staging origin.
    key_id = run(['node', f'{a.source}/workstation/channel/envelope.mjs', 'key-id', '--name', 'test', '--public-key', pub]).strip()
    with open(pub) as handle:
        pem = handle.read()
    ctx = f'{work}/image-testkey'
    os.makedirs(ctx)
    with open(f'{ctx}/channel.json', 'w') as handle:
        json.dump({'channel': 'test', 'origins': ['http://test-channel.invalid'], 'root': '/channels/test', 'keyId': key_id,
                   'publicKeyPem': pem}, handle)
    testkey = f'{a.tag}-testkey'
    selfcheck = f'RUN {BOOT}/bootloader self-check\n'
    build_image(ctx, f'FROM {a.image}\nUSER root\nCOPY --chmod=0444 channel.json {BOOT}/channel.json\n'
                     f'{selfcheck}USER node\n', testkey, a.arch)
    srv = f'{work}/srv'
    os.makedirs(srv)
    os.chmod(srv, 0o755)   # mounted as /srv by the channel servers: see channel_tree
    for root, releases in (('good', [(seed, v), (good, nxt)]), ('broken', [(seed, v), (bad, broken_v)])):
        for out, version in releases:
            channel_tree(f'{srv}/{root}', a.arch, out, version)
        serve(f'{srv}/{root}', a.arch, v)
    info = {'version': v, 'next': nxt, 'broken': broken_v, 'arch': a.arch, 'keyId': key_id, 'publicKey': pub, 'srv': srv,
            'testkeyImage': testkey, 'hostImage': a.image}
    with open(f'{work}/testchan.json', 'w') as handle:
        json.dump(info, handle, indent=1)
    shutil.rmtree(f'{work}/pkg')
    log(f'PASS test channel ready: {json.dumps(info)}')


# ------------------------------------------------------------------------------------------------ local channel
def local_channel_down(a):
    docker('rm', '-fv', f'{a.prefix}-serve', check=False)
    docker('network', 'rm', f'{a.prefix}-net', check=False)
    docker('image', 'rm', f'{a.prefix}:test', check=False)


def local_channel(a):
    """See the module docstring: image a.prefix, whose first boot installs V from a Caddy on a host address."""
    work = os.path.abspath(a.work)
    with open(f'{work}/testchan.json') as handle:
        info = json.load(handle)
    local_channel_down(a)
    v, arch, srv = info['version'], info['arch'], info['srv']
    if not os.path.isdir(f'{srv}/local'):
        shutil.copytree(f'{srv}/good', f'{srv}/local', copy_function=os.link)
    serve(f'{srv}/local', arch, v)
    net = ipaddress.ip_network(a.subnet)
    gateway = str(net[1])
    docker('network', 'create', '--subnet', str(net), '--gateway', gateway, f'{a.prefix}-net')
    # An engine may bring a network's bridge, and with it the gateway address, up only when a first container joins it
    # (Kiri does; Docker at create): a throwaway container on it first, or the bind below fails (EADDRNOTAVAIL).
    docker('run', '--rm', '--network', f'{a.prefix}-net', '--entrypoint', 'true', CADDY)
    with socket.socket() as probe:
        probe.bind((gateway, 0))
        port = probe.getsockname()[1]
    origin = f'http://{gateway}:{port}'
    docker('run', '--detach', '--name', f'{a.prefix}-serve', '--network', 'host', '--mount',
           f'type=bind,src={srv},dst=/srv,readonly', CADDY, 'caddy', 'file-server', '--root', '/srv', '--listen',
           f'{gateway}:{port}')
    url = f'{origin}/local/channels/test/bundle/{arch}/manifest.json'
    with open(f'{srv}/local/channels/test/bundle/{arch}/manifest-{v}.json', 'rb') as handle:
        want = handle.read()
    got, deadline = None, time.time() + 30
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                got = response.read()
            break
        except OSError:
            time.sleep(0.5)
    check(f'the local channel {origin} serves {v} (manifest.json = manifest-{v}.json)', got == want, url)
    ctx = f'{work}/image-{a.prefix}'
    shutil.rmtree(ctx, ignore_errors=True)
    os.makedirs(ctx)
    with open(info['publicKey']) as handle:
        pem = handle.read()
    with open(f'{ctx}/channel.json', 'w') as handle:
        json.dump({'channel': 'test', 'origins': [origin], 'root': '/local/channels/test', 'keyId': info['keyId'],
                   'publicKeyPem': pem}, handle)
    selfcheck = f'RUN {BOOT}/bootloader self-check\n'
    image_id = build_image(ctx, f'FROM {info["testkeyImage"]}\nUSER root\nCOPY --chmod=0444 channel.json {BOOT}/channel.json\n'
                                f'{selfcheck}USER node\n', f'{a.prefix}:test', arch)
    record = {'image': f'{a.prefix}:test', 'imageId': image_id, 'origin': origin, 'version': v, 'serve': f'{a.prefix}-serve',
              'network': f'{a.prefix}-net'}
    with open(f'{work}/local-channel-{a.prefix}.json', 'w') as handle:
        json.dump(record, handle, indent=1)
    log(f'PASS local channel up: {json.dumps(record)}')


# ------------------------------------------------------------------------------------------------ modes
class Smoke:
    def __init__(self, a):
        self.a = a
        self.prefix = a.prefix
        self.net = f'{a.prefix}-net'
        self.stage = f'{a.prefix}-stage'
        self.names, self.volumes, self.images = [], [], []
        self.work = os.path.abspath(a.work)
        if a.mode == 'channel-upgrade':
            self.info = {'srv': f'{self.work}/srv'}
            os.makedirs(self.info['srv'], exist_ok=True)
        else:
            with open(f'{self.work}/testchan.json') as handle:
                self.info = json.load(handle)

    def volume_pair(self, label):
        state, workspace = f'{self.prefix}-{label}-state', f'{self.prefix}-{label}-ws'
        self.volumes += [state, workspace]
        return state, workspace

    def channel_json(self, root):
        path = f'{self.work}/channel-{self.prefix}-{root}.json'
        with open(self.info['publicKey']) as handle:
            pem = handle.read()
        with open(path, 'w') as handle:
            json.dump({'channel': 'test', 'origins': [f'http://{self.stage}:8080'], 'root': f'/{root}/channels/test',
                       'keyId': self.info['keyId'], 'publicKeyPem': pem}, handle)
        os.chmod(path, 0o644)
        return path

    def up(self):
        docker('network', 'create', self.net)
        self.names.append(self.stage)
        docker('run', '--detach', '--name', self.stage, '--network', self.net, '--mount',
               f'type=bind,src={self.info["srv"]},dst=/srv,readonly', CADDY, 'caddy', 'file-server', '--root', '/srv',
               '--listen', ':8080')

    def station(self, label, image, state, workspace, channel=None):
        """A host of IMAGE on the two volumes, started as the Mac app starts a host (privileged, root,
        smokelib.HOST_START)."""
        name = f'{self.prefix}-{label}'
        self.names.append(name)
        st = Station(name, image, state, workspace, self.net, channel_json=channel, platform=self.a.platform,
                     extra=['-e', 'PF_STATION_OWNER_NAME=smoke'])
        st.start()
        return st

    def down(self):
        if self.a.keep:
            log(f'INFO KEEP {self.names} {self.volumes} {self.net}')
            return
        for name in self.names:
            docker('rm', '-fv', name, check=False)
        for vol in self.volumes:
            docker('volume', 'rm', vol, check=False)
        docker('network', 'rm', self.net, check=False)
        for image in self.images:
            docker('image', 'rm', image, check=False)

    # -------------------------------------------------------------- helpers on a station
    @staticmethod
    def status(st):
        return json.loads(docker('exec', st.name, f'{BOOT}/bootloader', 'status', timeout=60))

    @staticmethod
    def cli(st, *args, timeout=2400):
        proc = subprocess.run(['docker', 'exec', st.name, f'{BOOT}/bootloader', *args], capture_output=True,
                              text=True, timeout=timeout)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        try:
            return proc.returncode, json.loads(lines[-1]) if lines else None, proc.stderr[-600:]
        except ValueError:
            return proc.returncode, {'_text': proc.stdout[-400:]}, proc.stderr[-600:]

    def running(self, st, wait=900):
        """stage 0 runs a release that is READY (or a dev.25 image's station answers web-auth)."""
        deadline = time.monotonic() + wait
        last = None
        while time.monotonic() < deadline:
            try:
                s = self.status(st)
                last = s
                if s.get('state') == 'running' and (s.get('running') or {}).get('ready'):
                    return s
            except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
                last = str(error)[-300:]
            time.sleep(3)
        raise Failed(f'{st.name}: not running and ready after {wait} s: {json.dumps(last)[:800]} :: {st.logs(tail=30)[-1500:]}')

    def hub_on(self, st, wait=300):
        code, out, err = self.cli(st, 'aihub', 'start', timeout=600)
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            code, out, err = self.cli(st, 'aihub', 'status', timeout=120)
            if code == 0 and out and out.get('state') == 'running':
                return out
            time.sleep(3)
        raise Failed(f'{st.name}: AIHub not running: {code} {out} {err}')

    def marker(self, st, text=None):
        if text is not None:
            st.sh(f'printf %s {text} > /workspace/msmoke-marker && printf %s {text} > {STATE}/home/msmoke-marker')
            return text
        _, out, _ = st.sh(f'cat /workspace/msmoke-marker; echo; cat {STATE}/home/msmoke-marker')
        return out

    def store_hash(self, st):
        """The AIHub store with its hub stopped: each file's sha256; a SQLite database by its content (iterdump, read
        only), so page reuse and free-list bytes a start/stop leaves behind do not count; -wal/-shm/logs left out. The
        `machines` rows are left out too: the host's daemon (pf supervise) re-registers as a runner whenever it runs
        (last-seen time, capabilities), with or without a switch. Read from a copy on this machine: the host image
        has no Python."""
        copy = tempfile.mkdtemp(prefix='store-', dir=self.work)
        try:
            docker('cp', f'{st.name}:{STATE}/aihub/data', copy, timeout=300)
            root = os.path.join(copy, 'data')
            lines = []
            for dirpath, dirs, files in sorted(os.walk(root)):
                dirs.sort()
                for name in sorted(files):
                    if name.endswith(('-wal', '-shm', '.log')):
                        continue
                    path = os.path.join(dirpath, name)
                    if name.endswith('.db'):
                        con = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
                        body = '\n'.join(line for line in con.iterdump() if not line.startswith('INSERT INTO "machines" ')).encode()
                        con.close()
                        kind = 'sql'
                    else:
                        with open(path, 'rb') as handle:
                            body = handle.read()
                        kind = 'raw'
                    lines.append(f'{hashlib.sha256(body).hexdigest()} {kind} {os.path.relpath(path, root)}')
            return '\n'.join(lines) + '\n'
        finally:
            shutil.rmtree(copy, ignore_errors=True)

    @staticmethod
    def stop(st):
        docker('stop', '--time', '90', st.name, timeout=150)

    def wait_login(self, st, wait=600):
        st.refresh_port()
        return st.login(wait=wait)

    # -------------------------------------------------------------- modes
    def serve(self, root, version):
        serve(f'{self.info["srv"]}/{root}', self.info['arch'], version)

    def upgrade(self, root='good', target=None, label='up'):
        info = self.info
        target = target or info['next']
        state, ws = self.volume_pair(label)
        self.serve(root, info['version'])
        st = self.station(label, info['testkeyImage'], state, ws, self.channel_json(root))
        s = self.running(st)
        stage0 = docker('image', 'inspect', '--format', '{{index .Config.Labels "ai.silgrid.polyforge.stage0"}}', info['testkeyImage']).strip()
        check(f'{label}: the seedless image\'s first boot installs {info["version"]} from the channel, status of its stage 0 {stage0}',
              s['selection']['current']['version'] == info['version'] and sorted(s['image']) == ['level', 'version'] and
              str(s.get('stage0')) == stage0, json.dumps({k: s.get(k) for k in ('selection', 'image', 'stage0')}))
        log(f'INFO {label}: station running with its engine {wait_engine(st.name)} s later (the default system packages installed)')
        self.wait_login(st)
        self.hub_on(st)
        mark = self.marker(st, f'{label}-{os.getpid()}')
        self.serve(root, target)
        code, chk, err = self.cli(st, 'check', '--now', timeout=120)
        check(f'{label}: check sees {target} on the test channel', code == 0 and chk['latest'] == target and chk['upgradable'] is True, f'{code} {chk} {err}')
        return st, s, mark

    def mode_upgrade(self):
        info = self.info
        st, before, mark = self.upgrade()
        code, out, err = self.cli(st, 'upgrade', info['next'])
        check('upgrade: bootloader upgrade → upgraded', code == 0 and out.get('status') == 'upgraded' and out.get('version') == info['next'], f'{code} {out} {err}')
        s = self.running(st)
        sel = s['selection']
        check('upgrade: selection current V.1, previous V (the seed release)', sel['current']['version'] == info['next'] and
              sel['previous'] == before['selection']['current'], json.dumps(sel))
        check('upgrade: lastOutcome upgraded', (s.get('lastOutcome') or {}).get('outcome') == 'upgraded', json.dumps(s.get('lastOutcome')))
        hub = self.hub_on(st)
        snaps = [x['name'] for x in hub.get('snapshots', [])]
        check('upgrade: AIHub running, its upgrade snapshot V-to-V.1 kept', any(n.endswith(f'-{info["version"]}-to-{info["next"]}') for n in snaps), json.dumps(snaps))
        self.wait_login(st)
        check('upgrade: workspace and HOME data kept', self.marker(st) == f'{mark}\n{mark}', self.marker(st))
        self.online_revert(st, before)

    def online_revert(self, st, before):
        s = self.status(st)
        c1, c0 = s['selection']['current'], s['selection']['previous']
        code, out, err = self.cli(st, 'revert', '--expect-current', c1['id'], '--to', c0['id'])
        check('revert (online): bootloader revert → reverted, mode online', code == 0 and out.get('status') == 'reverted' and out.get('mode') == 'online', f'{code} {out} {err}')
        s = self.running(st)
        check('revert (online): selection back on V (the same release), no previous', s['selection']['current'] == before['selection']['current'] and
              s['selection']['previous'] is None, json.dumps(s['selection']))
        check('revert (online): lastOutcome reverted', (s.get('lastOutcome') or {}).get('outcome') == 'reverted', json.dumps(s.get('lastOutcome')))
        self.wait_login(st)

    def mode_rollback_broken(self):
        info = self.info
        st, before, mark = self.upgrade(root='broken', target=info['broken'], label='rb')
        self.cli(st, 'aihub', 'stop', timeout=300)
        h0 = self.store_hash(st)
        self.hub_on(st)
        code, out, err = self.cli(st, 'upgrade', info['broken'])
        check('rollback-broken: upgrade to the broken V.2 → rolled-back with a reason', code == 0 and out.get('status') == 'rolled-back' and out.get('reason'), f'{code} {out} {err}')
        s = self.running(st)
        check('rollback-broken: selection back on V (same release id), nothing pending', s['selection']['current'] == before['selection']['current'] and
              s['selection'].get('pending') is None, json.dumps(s['selection']))
        last = s.get('lastOutcome') or {}
        check('rollback-broken: lastOutcome rolled-back with lastOutcome.reason', last.get('outcome') == 'rolled-back' and last.get('reason'), json.dumps(last))
        self.cli(st, 'aihub', 'stop', timeout=300)
        h1 = self.store_hash(st)
        changed = sorted(set(h0.splitlines()) ^ set(h1.splitlines()))
        check('rollback-broken: AIHub store as before the upgrade (files byte for byte, aihub.db by content, runner rows aside)', h0 == h1 and h0.strip() != '',
              f'{len(h0.splitlines())} files' + (f'; differ: {changed}' if changed else ''))
        self.hub_on(st)
        self.wait_login(st)
        check('rollback-broken: data kept', self.marker(st) == f'{mark}\n{mark}', self.marker(st))

    def mode_revert(self):
        st, before, mark = self.upgrade(label='rv')
        code, out, err = self.cli(st, 'upgrade', self.info['next'])
        check('revert: upgraded to V.1 first', code == 0 and out.get('status') == 'upgraded', f'{code} {out} {err}')
        self.online_revert(st, before)
        code, out, err = self.cli(st, 'upgrade', self.info['next'])
        check('revert (offline): upgraded to V.1 again', code == 0 and out.get('status') == 'upgraded', f'{code} {out} {err}')
        s = self.running(st)
        c1, c0 = s['selection']['current'], s['selection']['previous']
        self.stop(st)
        docker('rm', st.name)
        # as kiri/start.mjs offlineArgs: root, the station user root, so the root-owned state is readable
        proc = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--init', '--user', '0:0', '--platform', self.a.platform,
                               '--pull', 'never', '--mount', f'type=volume,src={st.state},dst={STATE}', '--env', 'PF_STATION_USER=0:0',
                               '--entrypoint', f'{BOOT}/enter-station.sh', self.info['testkeyImage'],
                               f'{BOOT}/bootloader', 'revert', '--expect-current', c1['id'], '--to', c0['id']],
                              capture_output=True, text=True, timeout=2400)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        out = json.loads(lines[-1]) if lines else {}
        check('revert (offline): bootloader revert in a --network none container → reverted', proc.returncode == 0 and out.get('status') == 'reverted',
              f'{proc.returncode} {out} {proc.stderr[-400:]}')
        back = self.station('rv-back', self.info['testkeyImage'], st.state, st.workspace, self.channel_json('good'))
        s = self.running(back)
        check('revert (offline): the image boots the volume again on V', s['selection']['current'] == c0, json.dumps(s['selection']))
        self.wait_login(back)
        check('revert (offline): data kept', self.marker(back) == f'{mark}\n{mark}', self.marker(back))

    def mode_channel_upgrade(self):
        """smoke-bundle: this release's real envelope on an image of its key, from a local channel copy."""
        a = self.a
        arch = a.platform.split('/')[1]
        image = a.image
        self.info['arch'] = arch
        os.makedirs(self.info['srv'], exist_ok=True)
        channel_tree(f'{self.info["srv"]}/real', arch, a.release, a.version, channel=a.channel)
        serve(f'{self.info["srv"]}/real', arch, a.version, channel=a.channel)
        with open(a.public_key) as handle:
            pem = handle.read()
        cj = f'{self.work}/channel-{self.prefix}.json'
        with open(cj, 'w') as handle:
            json.dump({'channel': a.channel, 'origins': [f'http://{self.stage}:8080'], 'root': f'/real/channels/{a.channel}',
                       'keyId': a.key_id, 'publicKeyPem': pem}, handle)
        os.chmod(cj, 0o644)
        state, ws = self.volume_pair('cu')
        st = self.station('cu', image, state, ws, cj)
        s = self.running(st)
        check(f'channel-upgrade: {a.image} first boot runs {a.version} (downloaded from the channel copy)',
              s['selection']['current']['version'] == a.version, json.dumps(s['selection']))
        self.wait_login(st)
        mark = self.marker(st, f'cu-{os.getpid()}')
        cookie = self.wait_login(st)
        settings = st.settings(cookie)
        check(f'channel-upgrade: the page reports Bundle {a.version}; data kept', settings.get('bundleVersion') == a.version and
              self.marker(st) == f'{mark}\n{mark}', json.dumps({k: settings.get(k) for k in ('version', 'bundleVersion')}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['prepare', 'local-channel', 'local-channel-down', 'upgrade', 'rollback-broken',
                                         'revert', 'channel-upgrade'])
    parser.add_argument('--work', required=True)
    for name in ('source', 'bundle', 'pf-artifact', 'runtime', 'web', 'image', 'version', 'arch', 'tag', 'prefix', 'platform',
                 'release', 'public-key', 'key-id', 'channel', 'subnet', 'official-history'):
        parser.add_argument(f'--{name}')
    parser.add_argument('--keep', action='store_true')
    a = parser.parse_args()
    try:
        if a.mode == 'prepare':
            prepare(a)
        elif a.mode == 'local-channel':
            local_channel(a)
        elif a.mode == 'local-channel-down':
            local_channel_down(a)
        else:
            smoke = Smoke(a)
            try:
                smoke.up()
                getattr(smoke, 'mode_' + a.mode.replace('-', '_'))()
            finally:
                smoke.down()
    except Failed as error:
        log(f'FAIL {error}')
        log('RESULT FAIL')
        return 1
    except Exception as error:  # noqa: BLE001 — any other error fails the smoke with its text
        log(f'FAIL {type(error).__name__}: {str(error)[-1500:]}')
        log('RESULT FAIL')
        return 1
    log('RESULT PASS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
