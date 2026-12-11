"""Shared helpers for the dev.20 rollback drill (docker + station HTTP); copied unchanged from the dev.16 run."""
import http.client
import json
import secrets
import subprocess
import time

STATE = '/var/lib/polyforge/station'
HOME = STATE + '/home'
UPDATER = '/opt/polyforge/bootstrap/bootloader'
ORIGIN = 'http://127.0.0.1:30143'


def log(message):
    print(message, flush=True)


def wait_engine(name, wait=900):
    """Seconds until the host container NAME's launcher reports its station running with the engine (launcher-status
    station.state running, not degraded). The station starts its engine only once it has installed the default system
    packages (service/system-packages.ts: git, python3 for the terminal, ...), over the network, after the start; until
    then an upgrade is refused (components-not-ready) and the terminal is unavailable."""
    began = time.monotonic()
    last = None
    while time.monotonic() - began < wait:
        probe = subprocess.run(['docker', 'exec', name, UPDATER, 'launcher-status'], capture_output=True, text=True, timeout=60)
        try:
            last = json.loads(probe.stdout.strip().splitlines()[-1])['station']
        except (IndexError, KeyError, TypeError, ValueError):
            last = (probe.stdout + probe.stderr)[-300:]
        if isinstance(last, dict) and last.get('state') == 'running':
            return round(time.monotonic() - began, 1)
        time.sleep(2)
    raise RuntimeError(f'{name}: the station not running with its engine after {wait} s (the default system packages not '
                       f'installed?): {last}')


def docker(*cmd, timeout=180, check=True, input=None):
    proc = subprocess.run(['docker', *cmd], capture_output=True, text=True, timeout=timeout, check=False, input=input)
    if check and proc.returncode != 0:
        raise RuntimeError(f'docker {cmd[:3]} failed ({proc.returncode}): {proc.stderr.strip()[-600:]}')
    return proc.stdout.strip()


def run_exec(name, script, user=None, env=None, timeout=180, check=True):
    """Run a bash script in the container; returns (code, stdout, stderr)."""
    cmd = ['docker', 'exec']
    if user:
        cmd += ['--user', user]
    for key, value in (env or {}).items():
        cmd += ['-e', f'{key}={value}']
    cmd += [name, 'bash', '-c', script]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    if check and proc.returncode != 0:
        raise RuntimeError(f'exec failed ({proc.returncode}): {script[:120]} :: {proc.stderr.strip()[-600:]}')
    return proc.returncode, proc.stdout, proc.stderr


# How a host container starts (KIRI, MACROOT, dev.31): privileged and entered as root, so the image's entrypoint starts
# the container engine's gate, the station user root (PF_STATION_USER=0:0, IS_SANDBOX=1), as the Mac app's kiri/start.mjs
# runs it (the Linux installer the same: the host runs as root only, polyforge#321; the HOME bind at /root is left out
# here, smoke-local.sh and kiri/smoke-exec-user.sh check it). An older image the smoke keeps on the way its own app
# started it (legacy: its image user, unprivileged).
HOST_START = ('--privileged', '--user', '0:0', '-e', 'PF_STATION_USER=0:0', '-e', 'IS_SANDBOX=1')


class Station:
    def __init__(self, name, image, state_volume, workspace_volume, network, channel_json=None,
                 platform=None, extra=(), legacy=False):
        self.name = name
        self.image = image
        self.state = state_volume
        self.workspace = workspace_volume
        self.network = network
        self.channel_json = channel_json
        self.platform = platform
        self.extra = list(extra)
        self.legacy = legacy
        self.password = secrets.token_hex(24)
        self.port = None
        self.identity = None

    def start(self):
        cmd = ['run', '--detach', '--init', '--name', self.name, '--pull=never', '-p', '127.0.0.1::30141',
               *(() if self.legacy else HOST_START),
               '--network', self.network, '-e', f'PF_STATION_ORIGIN={ORIGIN}', '-e', f'PF_STATION_PASSWORD={self.password}',
               '--mount', f'type=volume,src={self.state},dst={STATE}',
               '--mount', f'type=volume,src={self.workspace},dst=/workspace']
        if self.platform:
            cmd += ['--platform', self.platform]
        if self.channel_json:
            cmd += ['--mount', f'type=bind,src={self.channel_json},dst=/opt/polyforge/bootstrap/channel.json,readonly']
        cmd += self.extra + [self.image]
        self.identity = docker(*cmd)
        self.refresh_port()
        return self.identity

    def refresh_port(self):
        self.port = int(docker('port', self.name, '30141/tcp').rsplit(':', 1)[1])

    def remove(self):
        docker('rm', '-f', self.name, check=False)

    def logs(self, tail=None):
        args = ['logs'] + (['--tail', str(tail)] if tail else []) + [self.name]
        proc = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=60)
        return proc.stdout + proc.stderr

    def api(self, path, body=None, cookie=None, method=None, timeout=20, raw=False):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        headers = {'Host': '127.0.0.1:30143', 'Origin': ORIGIN}
        if body is not None:
            headers['Content-Type'] = 'application/json'
        if cookie:
            headers['Cookie'] = cookie
        try:
            connection.request(method or ('POST' if body is not None else 'GET'), path,
                               json.dumps(body) if body is not None else None, headers)
            response = connection.getresponse()
            data = response.read()
            if raw:
                return response.status, response.getheader('Set-Cookie'), data
            try:
                parsed = json.loads(data) if data else None
            except ValueError:
                parsed = {'_text': data.decode('utf8', 'replace')[:400]}
            return response.status, response.getheader('Set-Cookie'), parsed
        finally:
            connection.close()

    def login(self, wait=60):
        deadline = time.monotonic() + wait
        last = None
        while time.monotonic() < deadline:
            try:
                code, cookie, body = self.api('/api/web-auth', {'password': self.password}, timeout=8)
                if code == 200 and cookie:
                    return cookie.split(';', 1)[0]
                last = (code, body)
            except (OSError, ValueError) as error:
                last = error
            time.sleep(.5)
        raise RuntimeError(f'Workstation did not accept login: {last}')

    def bundle(self, *segments, timeout=600):
        return json.loads(docker('exec', self.name, UPDATER, *segments, timeout=timeout))

    def settings(self, cookie):
        code, _, data = self.api('/api/settings', cookie=cookie, timeout=30)
        assert code == 200 and data.get('version'), (code, data)
        return data

    def sh(self, script, **kw):
        return run_exec(self.name, script, **kw)

    def wait_harness(self, cookie, harness, wait=300):
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            code, _, result = self.api('/api/harnesses', cookie=cookie)
            assert code == 200, result
            row = next(row for row in result['harnesses'] if row['id'] == harness)
            if row['state'] == 'failed' or row.get('updateStatus') == 'failed':
                raise AssertionError(row)
            if row['state'] == 'ready':
                return row
            time.sleep(1)
        raise RuntimeError(f'Harness {harness} did not become ready')


def stage_channel(network, name, mounts):
    """Start a caddy file server on the network; mounts = [(src, dst_under_/srv)]."""
    cmd = ['run', '--detach', '--name', name, '--network', network]
    for src, dst in mounts:
        cmd += ['--mount', f'type=bind,src={src},dst=/srv/{dst},readonly']
    cmd += ['caddy:2.10.2-alpine', 'caddy', 'file-server', '--root', '/srv', '--listen', ':8080']
    docker(*cmd)
    return f'http://{name}:8080'


def write_channel(path, origin, channel_path, public_pem_file):
    with open(public_pem_file) as handle:
        key = handle.read()
    with open(path, 'w') as handle:
        json.dump({'origin': origin, 'path': channel_path, 'publicKeyPem': key}, handle)
    import os
    os.chmod(path, 0o644)
