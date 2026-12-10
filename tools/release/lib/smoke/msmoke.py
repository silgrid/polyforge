"""The local smokes of the host images (M-design §7.3; seedless images since dev.27, boot/CONTRACT.md 附录 B) on real
host images, before anything is published. A seedless image's first boot downloads the channel's Bundle: every mode
points its stations at a local test channel and chooses what that channel serves (serve(): manifest-<v>.json →
manifest.json, atomically), so the first boot installs V and a later `check` sees the target.

  msmoke.py prepare --work DIR --source W/source/apps --bundle W/bundle/<arch> --pf-artifact W/pf-artifact/<arch> --web W/web
                    --image HOST_IMAGE --version V --arch ARCH --tag PREFIX
      The local test channel, signed with a throwaway key (never the dev key: the dev key signs no test or broken
      package). Its private key is DIR/secrets/test.pem (0600), removed by the caller with DIR.
      - first:  package.mjs again for V with the test key: the four component ZIPs must be the real ones byte for byte
                (same inputs, reproducible), only the envelope differs (what a new volume's first boot installs);
      - next:   V.1 (a development build: its next .dev.N), the same inputs (a good M+1);
      - broken: V.2, its station/launcher/supervise.mjs made unparsable (a candidate that never comes up);
      - badseed: V with the AIHub (station/aihub/aihub, CONTRACT 附录 D2) cut to 4 KiB (its ELF header stays; it cannot
                run), test key: a legacy volume's candidate whose hub, running before the switch, fails its seed trial;
      - image PREFIX-testkey: HOST_IMAGE + a channel.json of the test key (self-check passes; no seed: seedless);
      - DIR/srv/{good,broken,badseed}/channels/test/: bundle/<arch>/manifest-<v>.json (good: V, V.1; broken: V, V.2;
        badseed: V) + blobs/sha256/<sha256> (the channel layout stage 0 and stage 1 read); manifest.json = V in each
        (serve() switches it); DIR/srv down world-readable, whatever the umask (its servers run as other users);
        DIR/testchan.json names it all.
  msmoke.py channel-upgrade --work DIR --prefix P --platform linux/ARCH --image IMAGE --release W/bundle/<arch>
                    --public-key PEM --key-id ID --channel CH --version V [--seed-version S]
      smoke-bundle (SEEDLESS): this release's real signed envelope and ZIPs (never re-signed) in a local copy of the
      distribution channel (DIR/srv/real/channels/CH), an IMAGE of the dev key pointed at it by a mounted channel.json.
      With --seed-version (the M image, stage 0 version 1 with its seed S): the first boot runs S, then `upgrade V` →
      upgraded, previous S, data kept. Without (a seedless image): the first boot downloads and runs V itself.
      --resign-seed (a rehearsal: CH is test, KEY-ID a throwaway key whose private PEM is on stdin) runs it on a derived
      image PREFIX-resigned whose seed .release.json is the same payload with channel CH, signed with that key (stage 0
      verifies the seed with the channel.json key and channel); needs --source (envelope.mjs). Never for dev.
  msmoke.py local-channel --work DIR --prefix P --subnet CIDR
      smoke-local's installer modes and ssh-e2e (INTEG2, dev.27): stations the installer starts cannot mount a
      channel.json, so the channel goes into an image. DIR/srv/local = the good tree (hard links) serving V; a network P-net
      of CIDR whose gateway is a host address every container reaches (the DinD's inner ones too; a throwaway container
      joins it first: an engine may bring the bridge up only then); a Caddy P-serve on the
      host network listening on that gateway (a free port); image P:test (the installer refuses :latest) = the test-key image with a channel.json naming
      that origin (self-check in the build). Checks the served manifest.json is V's; DIR/local-channel-P.json names it all.
  msmoke.py local-channel-down --work DIR --prefix P
      removes P-serve, P-net and image P:test.
  msmoke.py MODE --work DIR --prefix P --platform linux/ARCH [--old-image IMAGE --old-version V] [--image HOST_IMAGE]
      upgrade          the test-key image's first boot installs V from the test channel (AIHub running), then it
                       upgrades online to V.1:
                       upgraded, selection {current V.1, previous V}, the AIHub upgrade snapshot V-to-V.1 kept, data kept
      rollback-broken  the same towards V.2 (launcher broken): rolled-back with a reason, selection back on V (same id),
                       the AIHub store byte for byte as before (hub stopped for both reads), data kept
      legacy-adopt     a dev.25 volume (AIHub running; --old-image is the last dev.22–25 image, common.sh LEGACY_*) taken
                       over by the test-key image: the channel's V downloaded as the candidate, fostering the dev.25
                       release, then adopted (lastOutcome seed upgraded, the dev.25 release in boot-state.legacy),
                       AIHub running, data kept; then a second dev.25 volume against the badseed channel: the candidate
                       fails its trial, the dev.25 release keeps running (foster), seedRejected [V], data kept (skipped
                       with --no-reject: arm64 under QEMU)
      revert           online: the test-key image upgraded to V.1 reverts to V (bundle.mjs revert, mode online);
                       offline: a dev.25 volume adopted by the test-key image, the container stopped, `bundle.mjs revert`
                       in a --network none container of it (as kiri/start.mjs and the Linux installer do) → reverted,
                       then the dev.25 image boots that volume again (login, Bundle 0.3.0-dev.25, data kept)
  Every container, volume and network starts with --prefix (removed at the end, --keep leaves them). One PASS line per
  check, `RESULT PASS|FAIL` last; exit 0 only when every check passed.
"""
import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smokelib import STATE, Station, docker, log  # noqa: E402

BOOT = '/opt/polyforge/bootstrap'
NODE = '/opt/polyforge/node/bin/node'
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
    cmd = ['node', f'{a.source}/workstation/bundle/package.mjs', '--version', version, '--channel', 'test', '--arch', a.arch,
           '--pf-artifact', pf_dir, '--aihub-sha256', sha(f'{pf_dir}/aihub'), '--web', a.web, '--out', out,
           '--published', '2026-12-01T00:00:00Z', '--requires-base', '1', '--key-name', 'test',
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


def resign_seed_file(source, src, out, channel, key_id, key_stdin):
    """Writes OUT: the seed .release.json SRC with its payload's channel set to CHANNEL, signed by the private key read
    from KEY_STDIN (bytes) under KEY_ID's name. A rehearsal's throwaway key only: a public channel (release, rc, dev) is
    refused, and so is a key whose id is not KEY_ID (nothing is written then)."""
    if channel in ('release', 'rc', 'dev'):
        raise RuntimeError(f'resign_seed_file: the public channel {channel} is never re-signed')
    name = key_id.split('-', 1)[0]
    with open(src, 'rb') as handle:
        doc = json.loads(handle.read().decode('utf-8'))
    payload = json.loads(base64.b64decode(doc['envelope']['payload'], validate=True).decode('utf-8'))
    payload['channel'] = channel
    tmp = f'{out}.d'
    os.makedirs(tmp)
    try:
        with open(f'{tmp}/payload', 'wb') as handle:
            handle.write(json.dumps(payload, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))
        proc = subprocess.run(['node', f'{source}/workstation/channel/envelope.mjs', 'sign', '--name', name, f'{tmp}/payload',
                               f'{tmp}/envelope'], input=key_stdin.read(), capture_output=True, timeout=60)
        if proc.returncode != 0:
            raise RuntimeError(f'envelope.mjs sign exit {proc.returncode}: {proc.stderr.decode(errors="replace")[-400:]}')
        with open(f'{tmp}/envelope') as handle:
            envelope = json.load(handle)
        if envelope['key'] != key_id:
            raise RuntimeError(f'resign_seed_file: the key on stdin is {envelope["key"]}, not {key_id}')
        with open(out, 'x') as handle:
            json.dump({'schema': 1, 'envelope': envelope}, handle, separators=(',', ':'))
        os.chmod(out, 0o644)
    finally:
        shutil.rmtree(tmp)
    return out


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
    check('test-key first release = the release\'s four component ZIPs byte for byte',
          [(c['name'], c['sha256'], c['tree']) for c in real['components']] == [(c['name'], c['sha256'], c['tree']) for c in test['components']])
    good = package(a, key, nxt, f'{work}/pkg/next')
    launcher = f'{work}/launcher-broken'
    shutil.copytree(f'{a.source}/workstation/launcher', launcher)
    with open(f'{launcher}/supervise.mjs', 'a') as handle:
        handle.write('\nthis is not javascript (\n')
    bad = package(a, key, broken_v, f'{work}/pkg/broken', launcher=launcher)
    pf_bad = f'{work}/pf-broken'
    shutil.copytree(a.pf_artifact, pf_bad)
    with open(f'{a.pf_artifact}/aihub', 'rb') as handle:
        head = handle.read(4096)
    with open(f'{pf_bad}/aihub', 'wb') as handle:
        handle.write(head)
    os.chmod(f'{pf_bad}/aihub', 0o755)
    badseed = package(a, key, v, f'{work}/pkg/badseed', pf_artifact=pf_bad)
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
    selfcheck = f'RUN {NODE} --disable-warning=ExperimentalWarning {BOOT}/bundle.mjs self-check\n'
    build_image(ctx, f'FROM {a.image}\nUSER root\nCOPY --chmod=0444 channel.json {BOOT}/channel.json\n'
                     f'{selfcheck}USER node\n', testkey, a.arch)
    srv = f'{work}/srv'
    os.makedirs(srv)
    os.chmod(srv, 0o755)   # mounted as /srv by the channel servers: see channel_tree
    for root, releases in (('good', [(seed, v), (good, nxt)]), ('broken', [(seed, v), (bad, broken_v)]), ('badseed', [(badseed, v)])):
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
    selfcheck = f'RUN {NODE} --disable-warning=ExperimentalWarning {BOOT}/bundle.mjs self-check\n'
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

    def station(self, label, image, state, workspace, channel=None, legacy=False):
        """A host of IMAGE on the two volumes; this release's image starts as dev.31's Mac app starts a host
        (privileged, root, smokelib.HOST_START), an older one (legacy) as its own app started it."""
        name = f'{self.prefix}-{label}'
        self.names.append(name)
        st = Station(name, image, state, workspace, self.net, channel_json=channel, platform=self.a.platform,
                     extra=['-e', 'PF_STATION_OWNER_NAME=smoke'], legacy=legacy)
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
        return json.loads(docker('exec', st.name, 'node', f'{BOOT}/bundle.mjs', 'status', timeout=60))

    @staticmethod
    def cli(st, *args, timeout=2400):
        # `node` from PATH: the dev.25 image has no /opt/polyforge/node (the M image has both).
        proc = subprocess.run(['docker', 'exec', st.name, 'node', f'{BOOT}/bundle.mjs', *args], capture_output=True,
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

    @staticmethod
    def store_hash(st):
        """The AIHub store with its hub stopped: each file's sha256; a SQLite database by its content (iterdump, read
        only), so page reuse and free-list bytes a start/stop leaves behind do not count; -wal/-shm/logs left out. The
        `machines` rows are left out too: the host's daemon (pf supervise) re-registers as a runner whenever it runs
        (last-seen time, capabilities), with or without a switch."""
        script = r'''
import hashlib, os, sqlite3, sys
root = sys.argv[1]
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
            body = open(path, 'rb').read()
            kind = 'raw'
        print(hashlib.sha256(body).hexdigest(), kind, os.path.relpath(path, root))
'''
        _, out, _ = st.sh(f"python3 -I -c {shlex.quote(script)} {STATE}/aihub/data", user='0:0')
        return out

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
        check(f'{label}: the seedless image\'s first boot installs {info["version"]} from the channel (no seed)',
              s['selection']['current']['version'] == info['version'] and s['image']['seed'] is None and s.get('stage0') == 2,
              json.dumps({k: s.get(k) for k in ('selection', 'image', 'stage0')}))
        self.wait_login(st)
        self.hub_on(st)
        mark = self.marker(st, f'{label}-{os.getpid()}')
        self.serve(root, target)
        code, chk, err = self.cli(st, 'check', timeout=120)
        check(f'{label}: check sees {target} on the test channel', code == 0 and chk['latest'] == target and chk['upgradable'] is True, f'{code} {chk} {err}')
        return st, s, mark

    def mode_upgrade(self):
        info = self.info
        st, before, mark = self.upgrade()
        code, out, err = self.cli(st, 'upgrade', info['next'])
        check('upgrade: bundle.mjs upgrade → upgraded', code == 0 and out.get('status') == 'upgraded' and out.get('version') == info['next'], f'{code} {out} {err}')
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
        check('revert (online): bundle.mjs revert → reverted, mode online', code == 0 and out.get('status') == 'reverted' and out.get('mode') == 'online', f'{code} {out} {err}')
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

    def legacy_volume(self, label):
        """A dev.25 volume: the old image's first boot, its AIHub started, a marker; then the container stopped."""
        state, ws = self.volume_pair(label)
        old = self.station(f'{label}-old', self.a.old_image, state, ws, legacy=True)
        self.wait_login(old)
        code, out, err = self.cli(old, 'aihub', 'start', timeout=900)
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            code, out, err = self.cli(old, 'aihub', 'status', timeout=120)
            if code == 0 and out and out.get('state') == 'running':
                break
            time.sleep(3)
        check(f'{label}: {self.a.old_version} image runs with its AIHub', code == 0 and out.get('state') == 'running', f'{code} {out} {err}')
        mark = self.marker(old, f'{label}-{os.getpid()}')
        self.stop(old)
        docker('rm', old.name)
        return state, ws, mark

    def adopt(self, label):
        state, ws, mark = self.legacy_volume(label)
        self.serve('good', self.info['version'])
        new = self.station(f'{label}-m', self.info['testkeyImage'], state, ws, self.channel_json('good'))
        s = self.running(new, wait=1800)
        last = s.get('lastOutcome') or {}
        check(f'{label}: the seedless image takes the channel\'s {self.info["version"]} as the candidate and adopts it (transition seed, upgraded)',
              s['selection']['current']['version'] == self.info['version'] and last.get('kind') == 'seed' and last.get('outcome') == 'upgraded',
              json.dumps({'selection': s['selection'], 'lastOutcome': last}))
        check(f'{label}: the {self.a.old_version} release is registered as legacy and is previous',
              s['selection']['previous'] and s['selection']['previous']['version'] == self.a.old_version and s['selection']['previous']['id'] in s.get('legacy', []),
              json.dumps({'previous': s['selection']['previous'], 'legacy': s.get('legacy')}))
        self.wait_login(new)
        hub = self.hub_on(new)
        check(f'{label}: AIHub running after the takeover', hub.get('state') == 'running', json.dumps(hub)[:300])
        check(f'{label}: data kept', self.marker(new) == f'{mark}\n{mark}', self.marker(new))
        return new, s, state, ws, mark

    def mode_legacy_adopt(self):
        self.adopt('la')
        if self.a.no_reject:
            log('INFO legacy-adopt: the rejected-seed half is not run here (--no-reject)')
            return
        state, ws, mark = self.legacy_volume('lr')
        bad = self.station('lr-bad', self.info['testkeyImage'], state, ws, self.channel_json('badseed'))
        deadline = time.monotonic() + 2400
        s = None
        while time.monotonic() < deadline:
            try:
                s = self.status(bad)
                if self.info['version'] in s.get('seedRejected', []) and s.get('state') == 'running' and (s.get('running') or {}).get('ready'):
                    break
            except (RuntimeError, ValueError, subprocess.TimeoutExpired):
                pass
            time.sleep(5)
        check('legacy-adopt: a seed that cannot run is rejected (seedRejected), the dev.25 release keeps running',
              s and self.info['version'] in s.get('seedRejected', []) and s['selection']['current']['version'] == self.a.old_version,
              json.dumps({k: (s or {}).get(k) for k in ('state', 'selection', 'lastOutcome', 'seedRejected', 'running')})[:1200])
        check('legacy-adopt: lastOutcome rolled-back for the seed transition', ((s.get('lastOutcome') or {}).get('kind'), (s.get('lastOutcome') or {}).get('outcome')) == ('seed', 'rolled-back'),
              json.dumps(s.get('lastOutcome')))
        self.wait_login(bad)
        check('legacy-adopt: data kept after the rejected seed', self.marker(bad) == f'{mark}\n{mark}', self.marker(bad))

    def mode_revert(self):
        st, before, _ = self.upgrade(label='rv')
        code, out, err = self.cli(st, 'upgrade', self.info['next'])
        check('revert: upgraded to V.1 first', code == 0 and out.get('status') == 'upgraded', f'{code} {out} {err}')
        self.online_revert(st, before)
        new, s, state, ws, mark = self.adopt('ro')
        c1, c0 = s['selection']['current'], s['selection']['previous']
        self.stop(new)
        docker('rm', new.name)
        # as kiri/start.mjs offlineArgs since dev.31 (MACROOT): root, the station user root, so the root-owned state is readable
        proc = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--init', '--user', '0:0', '--platform', self.a.platform,
                               '--pull', 'never', '--mount', f'type=volume,src={state},dst={STATE}', '--env', 'PF_STATION_USER=0:0',
                               '--entrypoint', f'{BOOT}/enter-station.sh', self.info['testkeyImage'],
                               NODE, f'{BOOT}/bundle.mjs', 'revert', '--expect-current', c1['id'], '--to', c0['id']],
                              capture_output=True, text=True, timeout=2400)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        out = json.loads(lines[-1]) if lines else {}
        check('revert (offline): bundle.mjs revert in a --network none container → reverted', proc.returncode == 0 and out.get('status') == 'reverted',
              f'{proc.returncode} {out} {proc.stderr[-400:]}')
        # The older app runs its host as node; dev.31 (MACROOT) left root's files in both volumes. docs/upgrade.md's
        # recovery for going back to an older Mac app hands them back to node first: run that very command here.
        rec = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--user', '0:0', '--platform', self.a.platform,
                              '--pull', 'never', '--entrypoint', '/bin/sh', '--mount', f'type=volume,src={state},dst=/s',
                              '--mount', f'type=volume,src={ws},dst=/w', self.info['testkeyImage'], '-c',
                              r'find /w /s -xdev \( -path /s/containers/home -o -path /s/containers/lib \) -prune -o -uid 0 '
                              r'-exec chown -h 1000:1000 {} +'], capture_output=True, text=True, timeout=1200)
        check("revert (offline): upgrade.md's recovery hands root's files in both volumes back to node",
              rec.returncode == 0, f'{rec.returncode} {rec.stderr[-400:]}')
        back = self.station('ro-back', self.a.old_image, state, ws, legacy=True)
        cookie = self.wait_login(back)
        settings = back.settings(cookie)
        check(f'revert (offline): the {self.a.old_version} image boots the volume again, Bundle {self.a.old_version}',
              settings.get('bundleVersion') == self.a.old_version, json.dumps({k: settings.get(k) for k in ('version', 'bundleVersion')}))
        check('revert (offline): data kept', self.marker(back) == f'{mark}\n{mark}', self.marker(back))


    def resigned_image(self, image, arch):
        """IMAGE plus one layer: its seed .release.json re-signed for this run's channel and key (--resign-seed)."""
        a = self.a
        ctx = f'{self.work}/resigned'
        os.makedirs(ctx)
        name = f'{self.prefix}-seedread'
        self.names.append(name)
        docker('create', '--platform', a.platform, '--name', name, image)
        docker('cp', f'{name}:{BOOT}/seed/.release.json', f'{ctx}/original.json')
        docker('rm', '-fv', name)
        resign_seed_file(a.source, f'{ctx}/original.json', f'{ctx}/release.json', a.channel, a.key_id, sys.stdin.buffer)
        tag = f'{self.prefix}-resigned:local'
        self.images.append(tag)
        image_id = build_image(ctx, f'FROM {image}\nCOPY --chmod=0444 release.json {BOOT}/seed/.release.json\n', tag, arch)
        log(f'PASS channel-upgrade: {image}\'s seed re-signed for channel {a.channel} with {a.key_id} ({tag} {image_id})')
        return tag

    def mode_channel_upgrade(self):
        """smoke-bundle: this release's real dev-key envelope on an image of the dev key, from a local channel copy.
        A rehearsal (--resign-seed) runs the same on the image with its seed re-signed by the run's throwaway key."""
        a = self.a
        arch = a.platform.split('/')[1]
        image = self.resigned_image(a.image, arch) if a.resign_seed else a.image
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
        # the M image (its seed) is a dev.26 host as its app started it; a seedless image starts as dev.31's apps do
        st = self.station('cu', image, state, ws, cj, legacy=bool(a.seed_version))
        s = self.running(st)
        first = a.seed_version or a.version
        check(f'channel-upgrade: {a.image} first boot runs {first}' + (' (its seed)' if a.seed_version else ' (downloaded from the channel copy)'),
              s['selection']['current']['version'] == first, json.dumps(s['selection']))
        self.wait_login(st)
        mark = self.marker(st, f'cu-{os.getpid()}')
        if a.seed_version:
            code, chk, err = self.cli(st, 'check', timeout=120)
            check(f'channel-upgrade: check sees {a.version} (real envelope, key {a.key_id})', code == 0 and chk['latest'] == a.version and chk['upgradable'] is True,
                  f'{code} {chk} {err}')
            code, out, err = self.cli(st, 'upgrade', a.version)
            check(f'channel-upgrade: upgrade → upgraded {a.version}', code == 0 and out.get('status') == 'upgraded' and out.get('version') == a.version, f'{code} {out} {err}')
            s = self.running(st)
            check(f'channel-upgrade: selection current {a.version}, previous {a.seed_version}', s['selection']['current']['version'] == a.version and
                  (s['selection']['previous'] or {}).get('version') == a.seed_version, json.dumps(s['selection']))
            self.wait_login(st)
        cookie = self.wait_login(st)
        settings = st.settings(cookie)
        check(f'channel-upgrade: the page reports Bundle {a.version}; data kept', settings.get('bundleVersion') == a.version and
              self.marker(st) == f'{mark}\n{mark}', json.dumps({k: settings.get(k) for k in ('version', 'bundleVersion')}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['prepare', 'local-channel', 'local-channel-down', 'upgrade', 'rollback-broken', 'legacy-adopt',
                                         'revert', 'channel-upgrade'])
    parser.add_argument('--work', required=True)
    for name in ('source', 'bundle', 'pf-artifact', 'web', 'image', 'version', 'arch', 'tag', 'prefix', 'platform',
                 'old-image', 'old-version', 'release', 'public-key', 'key-id', 'channel', 'seed-version', 'subnet',
                 'official-history'):
        parser.add_argument(f'--{name}')
    parser.add_argument('--no-reject', action='store_true')
    parser.add_argument('--resign-seed', action='store_true')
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
