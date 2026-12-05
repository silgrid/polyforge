"""Headscale e2e of 对外访问 (polyforge#286 D25, plan §4.9; lib/smoke/tailscale-e2e.py), run by the smoke-local step on
this release's amd64 image: the host's real station drives `/api/host/remote` against a private Headscale tailnet, and
two "phones" reach it through the tailnet name. No real Tailscale account, no network beyond one Docker network.

Topology: one Docker network PREFIX-net; every container runs IMAGE (no other image is pulled):
  PREFIX-hs       Headscale (--headscale, sha256 pinned below) on TLS :443 with a test CA (the client's forceNoise443
                  re-dials :443 after a logout), its embedded DERP and no external DERP map; users `owner` and `other`;
  PREFIX-host     the host as the Linux installer starts it (docker run --privileged --user 0:0, PF_STATION_USER=1000:1000:
                  the image's entrypoint starts the engine gate, then becomes node; KIRI, dev.31), with an HTTPS primary
                  origin as a Linux host has
                  (PF_STATION_ORIGIN https://PREFIX-front: a host published beyond loopback is HTTPS only, dev.31), plus
                  the station's test-only switches: PF_STATION_TAILSCALE_PKGS (a copy of
                  --mirror: real tarballs and signatures, checked against Tailscale's pinned roots as always),
                  PF_STATION_TAILSCALE_LOGIN_SERVER (the Headscale) and PF_STATION_TAILSCALE_SERVE=http (`serve --http=80`,
                  remote origin http://<name>); SSL_CERT_FILE trusts the test CA; channel.json names PREFIX-stage;
  PREFIX-front    the host's HTTPS front, in the role of Caddyfile.linux's Caddy: node in IMAGE terminating TLS on :443
                  (a certificate for PREFIX-front under the test CA) and passing every request to PREFIX-host:30141 with
                  its Host and Origin unchanged, 502 while the station is down; published on a loopback port, where this
                  script reaches the primary origin, trusting the test CA;
  PREFIX-stage    the local test channel of msmoke.py prepare (--testchan): NEXT = this release's Bundle as V.1, signed
                  with its throwaway key; IMAGE is that run's seedless test-key image: the channel serves V for its first
                  boot (downloaded and installed by stage 0) and V.1 from step 4 on (msmoke.serve), so the host's
                  Bundle upgrade is a real one (stage 0's trial of a new release);
  PREFIX-phone-a  a userspace tailscaled logged in as `owner` (preauth key), its SOCKS5 published on loopback;
  PREFIX-phone-b  the same as `other`.
Checks (PASS or FAIL per line; the first FAIL ends the run with exit code 1, all passing exits 0):
  1 enable: install from the mirror (a tampered tarball signature first: verify-failed), waiting-login, a Headscale
    registration of the login link, connected with the tailnet address;
  2 phone-a through the tailnet name: login with the host key, the SSE stream's first frame and a terminal's output
    within 1 s, a same-origin write; cross-origin writes 403; phone-b (another Tailscale login) 403 (D2), with a forged
    Tailscale-User-Login header too;
  3 allowTailnet on: phone-b reaches the login page; off again: 403;
  4 the owner's page updates the host over HTTPS (POST /api/host/update NEXT on the primary origin, through the front):
    upgraded; tailscaled restarts with the switch (M-design Q4: stage 1 owns it); neither the HTTPS page nor phone-a,
    polling the run through the tailnet, sees a 401/403 while the station is swapped (the front answers 502, the
    tailnet name 503 remote-reconnecting with Retry-After, never the 403 a phone reads as D2); after it both keep their
    login and get a new SSE stream within 1 s; the tailnet origin still reaches the route past its gates (a POST without
    a version: 400 from the route itself);
  5 kill -9 tailscaled: the launcher starts it again, phone-a reconnects; Headscale expires the key: needs-reauth,
    relogin with a new link, connected again;
  6 disable: the tailnet name is refused, login and address kept; enable: connected without a login; logout: address
    and login gone; enable: the full login again;
  7 serve's config never has AllowFunnel (read after every connect);
  8 the Linux installer's root host (PREFIX-host-root, --privileged --user 0:0, PF_STATION_USER=0:0, its plain HTTP origin
    on loopback):
    enable, login, connected, a phone through its own tailnet name; tailscaled runs as root and /var/lib/tailscale stays
    absent (TS_LOGS_DIR).
Secrets (the host key, the preauth keys, the TLS and signing keys) are 0600 files under WORK/secrets (0700), deleted at
the end; none is printed or passed in argv, and diagnostics are redacted. Docker names start with PREFIX; all removed
at the end, WORK too (unless --keep).
Usage: tailscale-e2e.py --image IMAGE --release DIR --mirror DIR --headscale FILE --work DIR --prefix PREFIX
                        [--platform linux/amd64] [--keep]
       tailscale-e2e.py --self-test     the pure helpers only (test/run-tests.sh): no Docker, no network
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
import queue
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import threading
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from msmoke import serve  # noqa: E402  (the test channel's switch: which release it serves)

HEADSCALE_SHA256 = '4f55dc066924bdc234a4b300c7330df4fbd89d42ba180176b6335d4a3c19759b'   # headscale_0.29.8_linux_amd64
STATE = '/var/lib/polyforge/station'
TS_DIR = STATE + '/tailscale'
BOOTSTRAP = '/opt/polyforge/bootstrap/bundle.mjs'
PRIMARY_HOST = '127.0.0.1:30141'
PRIMARY = 'http://' + PRIMARY_HOST   # the root host's (step 8); the main host's primary origin is its HTTPS front's
# How the Linux installer starts a host (KIRI, dev.31: compose privileged, user 0:0, PF_STATION_USER the installing
# user's): the image's entrypoint starts the container engine's gate as root, then becomes PF_STATION_USER.
PF_LINUX_HOST = ('--privileged', '--user', '0:0', '-e', 'PF_STATION_USER=1000:1000')
INGRESS = 'http://127.0.0.1:30141'
DOMAIN = 'tse2e.test'
HOSTNAME = 'pf-e2e-host'
REMOTE_HOST = f'{HOSTNAME}.{DOMAIN}'
REMOTE = 'http://' + REMOTE_HOST
SSE_LIMIT_S = 1.0
HOST_REFUSED = '请求的 Host 地址不属于此主机。'
D2_REFUSED = '对外访问只放行此主机登录的 Tailscale 账号'

T0 = time.monotonic()
SECRETS = set()
passed = []


class Failed(Exception):
    """A product check that failed; `reported` once its FAIL line is printed."""

    def __init__(self, message, reported=False):
        super().__init__(message)
        self.reported = reported


# ---------------------------------------------------------------- pure helpers (--self-test)
def scrub(text):
    """Known secrets out, then anything shaped like a key, a registration id or a long token."""
    text = str(text)
    for value in sorted(SECRETS, key=len, reverse=True):
        if value:
            text = text.replace(value, '<redacted>')
    text = re.sub(r'(?:hskey-|tskey-)[A-Za-z0-9_-]+', '<redacted-key>', text)
    text = re.sub(r'/register/[A-Za-z0-9_-]+', '/register/<redacted>', text)
    return re.sub(r'\b[A-Za-z0-9_-]{40,}\b', '<redacted>', text)


def auth_id(url, server):
    """The registration id of a Headscale login link `<server>/register/<id>`; None for any other link."""
    match = re.fullmatch(re.escape(server) + r'/register/([A-Za-z0-9_-]{8,128})', url or '')
    return match[1] if match else None


def funnel_values(doc):
    """Every AllowFunnel value anywhere in `serve status --json`."""
    found = []
    if isinstance(doc, dict):
        for key, value in doc.items():
            if key == 'AllowFunnel':
                found.append(value)
            found.extend(funnel_values(value))
    elif isinstance(doc, list):
        for item in doc:
            found.extend(funnel_values(item))
    return found


def serve_proxy(doc, host, port):
    handler = (((doc or {}).get('Web') or {}).get(f'{host}:{port}') or {}).get('Handlers') or {}
    return (handler.get('/') or {}).get('Proxy')


def sse_frames(buffer):
    """Complete `data: <json>` frames at the front of `buffer` (bytes) and the rest."""
    frames = []
    while b'\n\n' in buffer:
        block, buffer = buffer.split(b'\n\n', 1)
        data = [line[6:] for line in block.split(b'\n') if line.startswith(b'data: ')]
        if data:
            frames.append(json.loads(b'\n'.join(data)))
    return frames, buffer


def switch_answer(status, headers, doc):
    """One answer during the Bundle switch, as tallied: a 503 counts as `503` only with Retry-After and the code
    remote-reconnecting (the host's retryable answer while tailscaled restarts), else as `503!`."""
    if status != 503:
        return str(status)
    code = doc.get('code') if isinstance(doc, dict) else None
    return '503' if (headers or {}).get('retry-after') and code == 'remote-reconnecting' else '503!'


def switch_answers_ok(outcomes):
    """No refusal while the station is swapped: any 401 or 403 (a phone reads 403 as D2) or a 503 without Retry-After
    and remote-reconnecting fails; 200, 502 (the ingress before the new station listens), the retryable 503 and
    connection errors pass."""
    return not any(code in ('401', '403', '503!') for code in outcomes)


def headscale_config(server, domain):
    return f"""server_url: {server}
listen_addr: 0.0.0.0:443
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
grpc_allow_insecure: false
trusted_proxies: []
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: true
    region_id: 999
    region_code: e2e
    region_name: e2e
    verify_clients: true
    stun_listen_addr: 0.0.0.0:3478
    private_key_path: /var/lib/headscale/derp_server_private.key
    automatically_add_embedded_derp_region: true
  urls: []
  paths: []
  auto_update_enabled: false
  update_frequency: 24h
disable_check_updates: true
node:
  expiry: 0
  ephemeral:
    inactivity_timeout: 30m
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
    write_ahead_log: true
tls_cert_path: /etc/headscale/tls.crt
tls_key_path: /etc/headscale/tls.key
log:
  level: info
  format: text
policy:
  mode: file
  path: ""
dns:
  magic_dns: true
  base_domain: {domain}
  override_local_dns: false
  nameservers:
    global: []
    split: {{}}
  search_domains: []
  extra_records: []
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
logtail:
  enabled: false
taildrop:
  enabled: false
"""


def self_test():
    failures = []

    def expect(name, got, want):
        if got != want:
            failures.append(f'{name}: got {got!r}, want {want!r}')

    expect('auth_id', auth_id('https://p-hs/register/AbC_-123456789', 'https://p-hs'), 'AbC_-123456789')
    expect('auth_id other server', auth_id('https://login.tailscale.com/register/AbC_-123456789', 'https://p-hs'), None)
    expect('auth_id empty', auth_id(None, 'https://p-hs'), None)
    expect('funnel absent', funnel_values({'TCP': {'80': {'HTTP': True}}}), [])
    expect('funnel found', funnel_values({'AllowFunnel': {'h:443': True}, 'Foreground': {'x': {'AllowFunnel': {}}}}),
           [{'h:443': True}, {}])
    doc = {'TCP': {'80': {'HTTP': True}}, 'Web': {'h.d:80': {'Handlers': {'/': {'Proxy': INGRESS}}}}}
    expect('serve_proxy', serve_proxy(doc, 'h.d', 80), INGRESS)
    expect('serve_proxy missing', serve_proxy({}, 'h.d', 80), None)
    frames, rest = sse_frames(b'data: {"type":"stream","id":"x"}\n\n: comment\n\ndata: {"a":1}\n\ndata: {"b"')
    expect('sse frames', frames, [{'type': 'stream', 'id': 'x'}, {'a': 1}])
    expect('sse rest', rest, b'data: {"b"')
    SECRETS.add('s3cret-value')
    expect('scrub secret', scrub('pw s3cret-value end'), 'pw <redacted> end')
    expect('scrub keys', scrub('hskey-auth-abc_DEF tskey-x /register/abcDEF12345'),
           '<redacted-key> <redacted-key> /register/<redacted>')
    expect('scrub long', scrub('id ' + 'Z' * 48), 'id <redacted>')
    SECRETS.clear()
    expect('switch 503 retryable', switch_answer(503, {'retry-after': '2'}, {'code': 'remote-reconnecting'}), '503')
    expect('switch 503 no retry-after', switch_answer(503, {}, {'code': 'remote-reconnecting'}), '503!')
    expect('switch 503 other code', switch_answer(503, {'retry-after': '2'}, {'error': 'x'}), '503!')
    expect('switch 403', switch_answer(403, {}, {'error': 'x'}), '403')
    expect('switch ok', switch_answers_ok(['200', '503', '502', 'TimeoutError', '200']), True)
    expect('switch 403 fails', switch_answers_ok(['200', '503', '403']), False)
    expect('switch 401 fails', switch_answers_ok(['401']), False)
    expect('switch bare 503 fails', switch_answers_ok(['503!']), False)
    config = headscale_config('https://p-hs', 'tse2e.test')
    expect('config server', 'server_url: https://p-hs\n' in config and 'base_domain: tse2e.test\n' in config, True)
    expect('config no external DERP map', '  urls: []\n' in config and 'controlplane.tailscale.com' not in config, True)
    for line in failures:
        print('FAIL', line)
    print(f'self-test: {len(failures)} failure(s)')
    return 1 if failures else 0


# ---------------------------------------------------------------- output
def stamp():
    return f'{time.monotonic() - T0:5.1f}s'


def say(kind, text):
    print(f'{kind} [{stamp()}] {scrub(text) if kind != "PASS" else text}', flush=True)


def check(name, ok, detail=''):
    if ok:
        passed.append(name)
        say('PASS', f'{name}{f": {detail}" if detail else ""}')
        return
    say('FAIL', f'{name}{f": {detail}" if detail else ""}')
    raise Failed(name, reported=True)


# ---------------------------------------------------------------- Docker and commands
def run(cmd, timeout=120, check_rc=True, stdin=None):
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=stdin, check=False)
    if check_rc and proc.returncode != 0:
        raise RuntimeError(f'{" ".join(cmd[:4])} … failed ({proc.returncode}): {scrub(proc.stderr.strip()[-800:])}')
    return proc


def docker(*args, timeout=120, check_rc=True):
    return run(['docker', *args], timeout=timeout, check_rc=check_rc).stdout.strip()


def link_or_copy(source, dest):
    """A large input the containers read as another user: a hard link when it is world-readable already (it is never
    written or chmod-ed through the link), else a 0644 copy."""
    if os.stat(source).st_mode & 0o004:
        try:
            os.link(source, dest)
            return
        except OSError:
            pass
    shutil.copyfile(source, dest)
    os.chmod(dest, 0o644)


def write_secret(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as handle:
        handle.write(text)


# ---------------------------------------------------------------- HTTP: the primary origin, and the tailnet via a phone's SOCKS5
def recv_exact(sock, count):
    data = b''
    while len(data) < count:
        chunk = sock.recv(count - len(data))
        if not chunk:
            raise ConnectionError('SOCKS5 proxy closed the connection')
        data += chunk
    return data


def socks_connect(proxy_port, host, port, timeout):
    """A TCP connection to host:port through the phone's tailscaled SOCKS5 (the name resolved there: MagicDNS)."""
    sock = socket.create_connection(('127.0.0.1', proxy_port), timeout=timeout)
    try:
        sock.sendall(b'\x05\x01\x00')
        if recv_exact(sock, 2) != b'\x05\x00':
            raise ConnectionError('SOCKS5 greeting refused')
        name = host.encode()
        sock.sendall(b'\x05\x01\x00\x03' + bytes([len(name)]) + name + port.to_bytes(2, 'big'))
        head = recv_exact(sock, 4)
        if head[1] != 0:
            raise ConnectionError(f'SOCKS5 CONNECT {host}:{port} failed (reply {head[1]})')
        if head[3] == 1:
            recv_exact(sock, 4)
        elif head[3] == 4:
            recv_exact(sock, 16)
        else:
            recv_exact(sock, recv_exact(sock, 1)[0])
        recv_exact(sock, 2)
        return sock
    except BaseException:
        sock.close()
        raise


class Reply:
    def __init__(self, status, headers, body):
        self.status, self.headers, self.body = status, headers, body
        try:
            self.json = json.loads(body) if body and 'json' in headers.get('content-type', '') else None
        except ValueError:
            self.json = None

    def error(self):
        return (self.json or {}).get('error', '') if isinstance(self.json, dict) else ''


class Origin:
    """One way in: the primary origin on the published port, or the tailnet name through a phone."""

    def __init__(self, name, host, origin, connect):
        self.name, self.host, self.origin, self.connect = name, host, origin, connect

    def request(self, method, path, body=None, cookie=None, origin='self', headers=None, timeout=10):
        conn = http.client.HTTPConnection(self.host.split(':')[0], timeout=timeout)
        conn.sock = self.connect(timeout)
        sent = {'Host': self.host, **(headers or {})}
        if origin == 'self':
            sent['Origin'] = self.origin
        elif origin:
            sent['Origin'] = origin
        if cookie:
            sent['Cookie'] = cookie
        raw = None
        if body is not None:
            raw = json.dumps(body).encode()
            sent['Content-Type'] = 'application/json'
        try:
            conn.request(method, path, raw, sent)
            response = conn.getresponse()
            data = response.read()
            return Reply(response.status, {k.lower(): v for k, v in response.getheaders()}, data)
        finally:
            conn.close()


def primary_origin(port):
    return Origin('primary', PRIMARY_HOST, PRIMARY, lambda t: socket.create_connection(('127.0.0.1', port), timeout=t))


def tls_connect(port, server_name, ca_file, timeout):
    """A TLS connection to the loopback `port`, verified for `server_name` against the test CA alone."""
    context = ssl.create_default_context(cafile=ca_file)
    sock = socket.create_connection(('127.0.0.1', port), timeout=timeout)
    try:
        return context.wrap_socket(sock, server_hostname=server_name)
    except BaseException:
        sock.close()
        raise


def front_origin(name, port, ca_file):
    """The main host's primary origin, https://NAME, through its front published on the loopback `port`."""
    return Origin('primary (HTTPS)', name, f'https://{name}', lambda t: tls_connect(port, name, ca_file, t))


# The HTTPS front (PREFIX-front), as Caddyfile.linux's Caddy does it: TLS on :443, each request passed on with its Host and
# Origin unchanged (plus X-Forwarded-For and -Proto, which the station never trusts), the answer streamed back (SSE
# included); 502 when the station does not answer.
FRONT_JS = r"""import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
const [upstream, listen] = process.argv.slice(2);
const [host, port] = upstream.split(':');
createServer({ key: readFileSync('/e2e/front/tls.key'), cert: readFileSync('/e2e/front/tls.crt') }, (req, res) => {
  const headers = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress };
  const out = request({ host, port: Number(port), method: req.method, path: req.url, headers }, answer => {
    res.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(res);
  });
  out.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end('front: no upstream\n'); else res.destroy(); });
  res.on('close', () => out.destroy());
  req.pipe(out);
}).listen(Number(listen), '0.0.0.0');
"""


def phone_origin(name, socks_port, host=REMOTE_HOST):
    via = Origin(name, host, f'http://{host}', lambda t: socks_connect(socks_port, host, 80, t))
    via.port = socks_port
    return via


def login(via, password, wait=180):
    deadline = time.monotonic() + wait
    last = None
    while time.monotonic() < deadline:
        try:
            reply = via.request('POST', '/api/web-auth', {'password': password}, timeout=10)
            if reply.status == 200 and reply.headers.get('set-cookie'):
                return reply.headers['set-cookie']
            last = (reply.status, reply.error())
        except (OSError, http.client.HTTPException) as error:
            last = repr(error)
        time.sleep(0.5)
    raise RuntimeError(f'{via.name}: the host did not accept the login: {last}')


def reach(via, cookie=None, wait=30, want=200, seen=None):
    """Polls GET /api/web-auth through `via` until it answers `want`; returns (seconds, reply or error). `seen` collects
    every answer (status or error name)."""
    began = time.monotonic()
    last = None
    while True:
        try:
            reply = via.request('GET', '/api/web-auth', cookie=cookie, origin=None, timeout=2)
            last = reply
            if seen is not None:
                seen.append(str(reply.status))
            if reply.status == want:
                return time.monotonic() - began, reply
        except (OSError, http.client.HTTPException) as error:
            last = error
            if seen is not None:
                seen.append(type(error).__name__)
        if time.monotonic() - began > wait:
            return None, last
        time.sleep(0.25)


def tally(outcomes):
    return ', '.join(f'{code}×{outcomes.count(code)}' for code in dict.fromkeys(outcomes)) or "none"


def describe(result):
    if isinstance(result, Reply):
        return f'HTTP {result.status} {result.error()}'.strip()
    return type(result).__name__ + (f' {result}' if str(result) else '')


class EventStream:
    """GET /api/stream through `via`: its frames with their arrival time, read on a thread (http.client's read1 undoes
    the chunked encoding)."""

    def __init__(self, via, cookie):
        self.frames = queue.Queue()
        self.opened = time.monotonic()
        self.conn = http.client.HTTPConnection(via.host, timeout=30)
        self.conn.sock = via.connect(10)
        self.conn.request('GET', '/api/stream', headers={'Host': via.host, 'Cookie': cookie, 'Accept': 'text/event-stream'})
        self.response = self.conn.getresponse()
        self.type = self.response.getheader('content-type', '')
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        buffer = b''
        try:
            while True:
                chunk = self.response.read1(65536)
                if not chunk:
                    break
                now = time.monotonic()
                frames, buffer = sse_frames(buffer + chunk)
                for frame in frames:
                    self.frames.put((now, frame))
        except Exception:   # closed under the reader (http.client has no clean way to stop a read1)
            pass
        self.frames.put((time.monotonic(), None))

    def until(self, predicate, timeout):
        """The first frame that satisfies `predicate` and its arrival time; (time, None) when the stream ended."""
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return None, None
            try:
                at, frame = self.frames.get(timeout=left)
            except queue.Empty:
                return None, None
            if frame is None:
                return at, None
            if predicate(frame):
                return at, frame

    def close(self):
        try:
            self.conn.sock.shutdown(socket.SHUT_RDWR)
        except (OSError, AttributeError):
            pass
        self.conn.close()


# ---------------------------------------------------------------- the run
class Run:
    def __init__(self, args):
        self.args = args
        self.arch = args.platform.split('/', 1)[1]
        prefix = args.prefix
        self.net, self.hs, self.host, self.stage = f'{prefix}-net', f'{prefix}-hs', f'{prefix}-host', f'{prefix}-stage'
        self.front = f'{prefix}-front'
        self.phones = {'phone-a': f'{prefix}-phone-a', 'phone-b': f'{prefix}-phone-b'}
        self.root = f'{prefix}-host-root'
        self.volumes = [f'{prefix}-host-state', f'{prefix}-host-workspace', f'{prefix}-root-state', f'{prefix}-root-workspace']
        self.containers = [self.front, self.host, self.root, self.phones['phone-a'], self.phones['phone-b'], self.stage, self.hs]
        self.work = os.path.abspath(args.work)
        self.secret = os.path.join(self.work, 'secrets')
        self.server = f'https://{self.hs}'
        self.password = secrets.token_hex(24)
        SECRETS.add(self.password)

    # ------------------------------------------------------------ preparation (files only)
    def prepare(self):
        if os.path.exists(self.work) and os.listdir(self.work):
            raise RuntimeError(f'{self.work} is not empty')
        os.makedirs(self.work, exist_ok=True)
        os.mkdir(self.secret, 0o700)
        for sub in ('hs', 'front', 'phone-a', 'phone-b'):
            os.mkdir(os.path.join(self.secret, sub), 0o700)
        # Headscale: linked or copied into the work directory and checked there. The docker daemon may not see deps/
        # (a daemon on the host with the release data outside the paths it shares with this machine: the dev.29 run),
        # only the work directory, so nothing is bind-mounted from deps/.
        self.headscale_bin = os.path.join(self.work, 'headscale')
        try:
            os.link(self.args.headscale, self.headscale_bin)
        except OSError:
            shutil.copyfile(self.args.headscale, self.headscale_bin)
            os.chmod(self.headscale_bin, 0o755)
        with open(self.headscale_bin, 'rb') as handle:
            digest = hashlib.sha256(handle.read()).hexdigest()
        if digest != HEADSCALE_SHA256:
            raise RuntimeError(f'{self.args.headscale}: sha256 {digest}, want {HEADSCALE_SHA256}')

        # The mirror: real files; the small ones copied (the tarball's signature is tampered with first, by writing a
        # new file), the tarball linked or copied, never written.
        mirror = os.path.join(self.work, 'mirror')
        os.mkdir(mirror)
        with open(os.path.join(self.args.mirror, 'stable.json')) as handle:
            index = json.load(handle)
        self.ts_version = index['TarballsVersion']
        self.tarball = index['Tarballs'][self.arch]
        for name in ('stable.json', 'distsign.pub', 'distsign.pub.sig', f'{self.tarball}.sha256', f'{self.tarball}.sig'):
            shutil.copyfile(os.path.join(self.args.mirror, name), os.path.join(mirror, name))
        link_or_copy(os.path.join(self.args.mirror, self.tarball), os.path.join(mirror, self.tarball))
        self.sig = os.path.join(mirror, f'{self.tarball}.sig')
        with open(self.sig, 'rb') as handle:
            self.good_sig = handle.read()
        self.replace(self.sig, bytes([self.good_sig[0] ^ 0xff]) + self.good_sig[1:])
        for name in os.listdir(mirror):   # the copies only: a chmod of the linked tarball would change deps/
            if name != self.tarball:
                os.chmod(os.path.join(mirror, name), 0o644)

        # The phones' tailscale and tailscaled, from the same tarball.
        binaries = os.path.join(self.work, 'ts')
        os.mkdir(binaries)
        with tarfile.open(os.path.join(mirror, self.tarball)) as archive:
            for member in archive.getmembers():
                base = member.name.rsplit('/', 1)[-1]
                if member.isfile() and base in ('tailscale', 'tailscaled'):
                    with archive.extractfile(member) as source, open(os.path.join(binaries, base), 'wb') as dest:
                        shutil.copyfileobj(source, dest)
                    os.chmod(os.path.join(binaries, base), 0o755)
        if sorted(os.listdir(binaries)) != ['tailscale', 'tailscaled']:
            raise RuntimeError(f'{self.tarball} has no tailscale/tailscaled')

        # TLS for Headscale :443: a test CA (key under secrets) and the server certificate; clients trust the CA via
        # SSL_CERT_FILE (the system bundle plus the CA).
        hs = os.path.join(self.secret, 'hs')
        ca_key = os.path.join(self.secret, 'ca.key')
        ca_crt = os.path.join(self.work, 'ca.crt')
        run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', ca_key,
             '-out', ca_crt, '-days', '2', '-subj', '/CN=tse2e test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
             '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
        csr = os.path.join(self.secret, 'tls.csr')
        run(['openssl', 'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout',
             os.path.join(hs, 'tls.key'), '-out', csr, '-subj', f'/CN={self.hs}'])
        ext = os.path.join(self.secret, 'ext.cnf')
        with open(ext, 'w') as handle:
            handle.write(f'subjectAltName=DNS:{self.hs}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n')
        run(['openssl', 'x509', '-req', '-in', csr, '-CA', ca_crt, '-CAkey', ca_key, '-set_serial', '0x' + secrets.token_hex(8),
             '-out', os.path.join(hs, 'tls.crt'), '-days', '2', '-extfile', ext])
        with open(os.path.join(hs, 'config.yaml'), 'w') as handle:
            handle.write(headscale_config(self.server, DOMAIN))
        for name in os.listdir(hs):
            os.chmod(os.path.join(hs, name), 0o600)
        # The host's HTTPS front: its certificate under the same test CA, and its script (a file, never argv).
        front = os.path.join(self.secret, 'front')
        run(['openssl', 'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout',
             os.path.join(front, 'tls.key'), '-out', csr, '-subj', f'/CN={self.front}'])
        with open(ext, 'w') as handle:
            handle.write(f'subjectAltName=DNS:{self.front}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n')
        run(['openssl', 'x509', '-req', '-in', csr, '-CA', ca_crt, '-CAkey', ca_key, '-set_serial', '0x' + secrets.token_hex(8),
             '-out', os.path.join(front, 'tls.crt'), '-days', '2', '-extfile', ext])
        with open(os.path.join(front, 'front.mjs'), 'w') as handle:
            handle.write(FRONT_JS)
        for name in os.listdir(front):
            os.chmod(os.path.join(front, name), 0o600)
        self.ca_crt = ca_crt
        bundle_dir = os.path.join(self.work, 'ca')
        os.mkdir(bundle_dir)
        system = '/etc/ssl/certs/ca-certificates.crt'
        with open(os.path.join(bundle_dir, 'ca-bundle.crt'), 'w') as out:
            if os.path.isfile(system):
                with open(system) as handle:
                    out.write(handle.read().rstrip('\n') + '\n')
            with open(ca_crt) as handle:
                out.write(handle.read())
        os.chmod(os.path.join(bundle_dir, 'ca-bundle.crt'), 0o644)

        # The staging channel: msmoke.py prepare's test channel (good root: NEXT = V.1), its throwaway key's channel.json.
        with open(os.path.join(self.args.testchan, 'testchan.json')) as handle:
            chan = json.load(handle)
        self.seed, self.next, self.srv = chan['version'], chan['next'], chan['srv']
        self.arch = chan['arch']
        serve(f'{self.srv}/good', self.arch, self.seed)   # the seedless first boot installs V
        with open(chan['publicKey']) as handle:
            public = handle.read()
        self.channel = os.path.join(self.work, 'channel.json')
        with open(self.channel, 'w') as handle:
            json.dump({'channel': 'test', 'origins': [f'http://{self.stage}:8080'], 'root': '/good/channels/test',
                       'keyId': chan['keyId'], 'publicKeyPem': public}, handle)
        os.chmod(self.channel, 0o644)
        self.env_file = os.path.join(self.secret, 'host.env')
        write_secret(self.env_file, f'PF_STATION_PASSWORD={self.password}\n')
        say('INFO', f'prepared {self.work}: Tailscale {self.ts_version} mirror (tarball signature tampered for the first '
                    f'enable), Headscale {self.hs} on TLS :443, staging channel {self.next} = the {self.seed} ZIP re-signed '
                    'with a throwaway key')

    @staticmethod
    def replace(path, data):
        temp = f'{path}.tmp-{secrets.token_hex(4)}'
        with open(temp, 'wb') as handle:
            handle.write(data)
        os.chmod(temp, 0o644)
        os.replace(temp, path)

    # ------------------------------------------------------------ containers
    def start(self):
        image, work = self.args.image, self.work
        docker('network', 'create', self.net)
        docker('run', '--detach', '--name', self.hs, '--network', self.net, '--user', '0:0', '--entrypoint', '/e2e/headscale',
               '--mount', f'type=bind,src={self.headscale_bin},dst=/e2e/headscale,readonly',
               '--mount', f'type=bind,src={self.secret}/hs,dst=/etc/headscale,readonly',
               '--tmpfs', '/var/lib/headscale', '--tmpfs', '/var/run/headscale', image, 'serve')
        docker('run', '--detach', '--name', self.stage, '--network', self.net, '--entrypoint', 'python3',
               '--mount', f'type=bind,src={self.srv},dst=/srv,readonly', image,
               '-m', 'http.server', '8080', '--bind', '0.0.0.0', '--directory', '/srv')
        for phone, name in self.phones.items():
            docker('run', '--detach', '--name', name, '--network', self.net, '--user', '0:0',
                   '-e', 'SSL_CERT_FILE=/e2e/ca/ca-bundle.crt', '-e', 'TS_LOGS_DIR=/state', '-e', 'HOME=/state',
                   '--tmpfs', '/state', '-p', '127.0.0.1::1055',
                   '--mount', f'type=bind,src={work}/ts,dst=/e2e/ts,readonly',
                   '--mount', f'type=bind,src={work}/ca,dst=/e2e/ca,readonly',
                   '--mount', f'type=bind,src={self.secret}/{phone},dst=/e2e/key,readonly',
                   '--entrypoint', '/e2e/ts/tailscaled', image, '--tun=userspace-networking', '--statedir=/state',
                   '--socket=/state/ts.sock', '--port=0', '--no-logs-no-support', '--socks5-server=0.0.0.0:1055')
        self.run_host(self.host, self.volumes[:2], origin=f'https://{self.front}')
        docker('run', '--detach', '--name', self.front, '--network', self.net, '--user', '0:0', '-p', '127.0.0.1::443',
               '--mount', f'type=bind,src={self.secret}/front,dst=/e2e/front,readonly', '--entrypoint', 'node', image,
               '/e2e/front/front.mjs', f'{self.host}:30141', '443')
        port = lambda name, inner: int(docker('port', name, inner).splitlines()[0].rsplit(':', 1)[1])
        self.primary = front_origin(self.front, port(self.front, '443/tcp'), self.ca_crt)
        self.spoof = Origin('spoofed Host', REMOTE_HOST, REMOTE, self.primary.connect)
        self.via = {phone: phone_origin(phone, port(name, '1055/tcp')) for phone, name in self.phones.items()}
        say('INFO', f'started {self.hs}, {self.stage}, {", ".join(self.phones.values())}, {self.host} behind {self.front} on {self.net}')

    def run_host(self, name, volumes, user=PF_LINUX_HOST, origin=PRIMARY):
        """A host container as the Linux installer starts one (privileged, entered as root, `user`'s PF_STATION_USER),
        with its primary `origin` and the station's test switches; its primary origin through the published port
        (plain HTTP)."""
        work = self.work
        docker('run', '--detach', '--init', '--name', name, '--pull=never', '--platform', self.args.platform, *user,
               '-p', '127.0.0.1::30141', '--network', self.net, '--env-file', self.env_file,
               '-e', f'PF_STATION_ORIGIN={origin}', '-e', 'PF_STATION_TAILSCALE_PKGS=/e2e/mirror',
               '-e', f'PF_STATION_TAILSCALE_LOGIN_SERVER={self.server}', '-e', 'PF_STATION_TAILSCALE_SERVE=http',
               '-e', 'SSL_CERT_FILE=/e2e/ca/ca-bundle.crt',
               '--mount', f'type=bind,src={self.channel},dst=/opt/polyforge/bootstrap/channel.json,readonly',
               '--mount', f'type=bind,src={work}/mirror,dst=/e2e/mirror,readonly',
               '--mount', f'type=bind,src={work}/ca,dst=/e2e/ca,readonly',
               '--mount', f'type=volume,src={volumes[0]},dst={STATE}',
               '--mount', f'type=volume,src={volumes[1]},dst=/workspace', self.args.image)
        return primary_origin(int(docker('port', name, '30141/tcp').splitlines()[0].rsplit(':', 1)[1]))

    def cleanup(self):
        if self.args.keep:
            say('INFO', f'KEEP containers {", ".join(self.containers)}, volumes {", ".join(self.volumes)}, work {self.work}')
            return
        docker('rm', '-fv', *self.containers, check_rc=False, timeout=120)
        docker('volume', 'rm', *self.volumes, check_rc=False)
        docker('network', 'rm', self.net, check_rc=False)
        shutil.rmtree(self.work, ignore_errors=True)
        left = [name for name in docker('ps', '-a', '--format', '{{.Names}}').split() if name.startswith(self.args.prefix)]
        left += [name for name in docker('volume', 'ls', '-q').split() if name.startswith(self.args.prefix)]
        left += [name for name in docker('network', 'ls', '--format', '{{.Name}}').split() if name.startswith(self.args.prefix)]
        say('INFO', f'cleanup: {"nothing left" if not left else "LEFT " + " ".join(left)}; work removed: {not os.path.exists(self.work)}')

    def diagnostics(self):
        for title, cmd in [(f'{self.host} log', ['logs', '--tail', '60', self.host]), (f'{self.front} log', ['logs', '--tail', '20', self.front]),
                           ('tailscaled.log', ['exec', self.host, 'tail', '-n', '40', f'{TS_DIR}/tailscaled.log']),
                           (f'{self.hs} log', ['logs', '--tail', '30', self.hs]),
                           ('phone-a log', ['logs', '--tail', '15', self.phones['phone-a']]),
                           ('phone-b log', ['logs', '--tail', '15', self.phones['phone-b']])]:
            proc = run(['docker', *cmd], check_rc=False, timeout=30)
            print(f'--- {title} ---\n{scrub((proc.stdout + proc.stderr).strip())}', flush=True)

    # ------------------------------------------------------------ helpers on the running containers
    def headscale(self, *args, timeout=30):
        return docker('exec', self.hs, '/e2e/headscale', *args, timeout=timeout)

    def phone_ts(self, phone, *args, timeout=60, check_rc=True):
        return docker('exec', self.phones[phone], '/e2e/ts/tailscale', '--socket=/state/ts.sock', *args, timeout=timeout,
                      check_rc=check_rc)

    def host_ts(self, *args, container=None):
        return docker('exec', container or self.host, 'sh', '-c', f'T={TS_DIR}; exec "$T/bin/$(cat $T/current)/tailscale" '
                      '--socket="$T/tailscaled.sock" "$@"', 'sh', *args)

    def tailscaled_pids(self, container=None):
        out = docker('exec', container or self.host, 'sh', '-c',
                     'for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = tailscaled ] && echo "${p#/proc/}"; done; true')
        return sorted(int(pid) for pid in out.split())

    def launcher(self):
        return json.loads(docker('exec', self.host, 'node', BOOTSTRAP, 'tailscale', 'status'))

    def remote(self, via=None, cookie=None):
        reply = (via or self.primary).request('GET', '/api/host/remote', cookie=cookie or self.cookie, origin=None, timeout=30)
        if reply.status != 200:
            raise RuntimeError(f'GET /api/host/remote: {describe(reply)}')
        return reply.json

    def act(self, body, want=200, via=None, cookie=None):
        reply = (via or self.primary).request('POST', '/api/host/remote', body, cookie=cookie or self.cookie, timeout=120)
        if reply.status != want:
            raise RuntimeError(f'POST /api/host/remote {body.get("action")}: {describe(reply)} {scrub(reply.body[-300:])}')
        return reply.json

    def wait_remote(self, predicate, timeout, seen, via=None, cookie=None):
        """Polls GET /api/host/remote until predicate(view); `seen` collects the states in order (and authUrl)."""
        deadline = time.monotonic() + timeout
        while True:
            view = self.remote(via, cookie)
            label = view['state'] + ('+authUrl' if view.get('authUrl') else '') + (f'({view["reason"]})' if view.get('reason') else '')
            if not seen or seen[-1] != label:
                seen.append(label)
            if predicate(view):
                return view
            if time.monotonic() > deadline:
                raise Failed(f'GET /api/host/remote did not get there in {timeout} s: {" → ".join(seen)}')
            time.sleep(0.25)

    def register(self, view):
        found = auth_id(view.get('authUrl'), self.server)
        if not found:
            raise Failed('the login link is not a Headscale registration link of this run')
        SECRETS.add(found)
        self.headscale('auth', 'register', '--auth-id', found, '--user', 'owner')

    def serve_ok(self, label, container=None, host=REMOTE_HOST):
        doc = json.loads(self.host_ts('serve', 'status', '--json', container=container) or '{}')
        funnel = funnel_values(doc)
        proxy = serve_proxy(doc, host, 80)
        check(f'serve config after {label}: {host}:80 → {proxy}, AllowFunnel {"absent" if not funnel else funnel}',
              proxy == INGRESS and not funnel and ((doc.get('TCP') or {}).get('80') or {}).get('HTTP') is True)

    # ------------------------------------------------------------ the scenario
    def scenario(self):
        self.prepare()
        self.start()

        # Headscale: users owner and other, a one-use preauth key each (files only), the phones join.
        deadline = time.monotonic() + 30
        while run(['docker', 'exec', self.hs, '/e2e/headscale', 'users', 'list', '-o', 'json'], check_rc=False).returncode:
            if time.monotonic() > deadline:
                raise Failed('Headscale did not start')
            time.sleep(0.3)
        users = {name: json.loads(self.headscale('users', 'create', name, '-o', 'json'))['id'] for name in ('owner', 'other')}
        for phone, user in (('phone-a', 'owner'), ('phone-b', 'other')):
            key = json.loads(self.headscale('preauthkeys', 'create', '--user', str(users[user]), '--expiration', '1h', '-o', 'json'))['key']
            SECRETS.add(key)
            write_secret(os.path.join(self.secret, phone, 'key'), key + '\n')
        joins = {}
        for phone in self.phones:
            deadline = time.monotonic() + 30
            while self.phone_ts(phone, 'status', '--json', check_rc=False, timeout=10) == '':
                if time.monotonic() > deadline:
                    raise Failed(f'{phone}: tailscaled did not answer')
                time.sleep(0.3)
            joins[phone] = subprocess.Popen(['docker', 'exec', self.phones[phone], '/e2e/ts/tailscale', '--socket=/state/ts.sock',
                                             'up', f'--login-server={self.server}', '--auth-key=file:/e2e/key/key',
                                             f'--hostname={phone}', '--timeout=60s'],
                                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for phone, proc in joins.items():
            out, _ = proc.communicate(timeout=90)
            if proc.returncode:
                raise Failed(f'{phone}: tailscale up failed ({proc.returncode}): {scrub(out[-400:])}')
        nodes = {node['given_name']: node['user']['name'] for node in json.loads(self.headscale('nodes', 'list', '-o', 'json'))}
        check('Headscale up; phone-a joined as owner, phone-b as other (preauth keys from 0600 files)',
              nodes.get('phone-a') == 'owner' and nodes.get('phone-b') == 'other', str(nodes))

        # The host boots like the smoke's, its page over HTTPS through the front; 对外访问 starts off and never used.
        primary_cookie = login(self.primary, self.password)
        self.cookie = primary_cookie.split(';', 1)[0]
        settings = self.primary.request('GET', '/api/settings', cookie=self.cookie, origin=None, timeout=120).json or {}
        view = self.remote()
        check(f'host {self.args.image} boots Bundle {settings.get("bundleVersion")}, its login over HTTPS ({self.primary.origin} '
              'through the front, the cookie Secure); GET /api/host/remote first use',
              settings.get('bundleVersion') == self.seed and view['state'] == 'off' and view['enabled'] is False and
              'login' not in view and 'address' not in view and 'installed' not in view and
              'Secure' in [part.strip() for part in primary_cookie.split(';')],
              f'{{state: {view["state"]}, hostname: {view["hostname"]}, minimum: {view["minimum"]}}}')

        # 1. enable: the tampered signature first (verification is on), then the real one.
        self.act({'action': 'enable', 'hostname': HOSTNAME})
        seen = []
        view = self.wait_remote(lambda v: v['state'] == 'error' or v['state'] == 'waiting-login', 30, seen)
        check('enable with a tampered tarball signature in the mirror: refused (verify-failed), nothing installed',
              view['state'] == 'error' and view.get('reason') == 'verify-failed' and 'installed' not in view and
              view['enabled'] is False, ' → '.join(seen))
        self.replace(self.sig, self.good_sig)
        began = time.monotonic()
        self.act({'action': 'enable', 'hostname': HOSTNAME})
        seen = []
        view = self.wait_remote(lambda v: v['state'] == 'waiting-login' and v.get('authUrl') or v['state'] == 'error', 60, seen)
        check(f'enable: install {self.ts_version} from the signed mirror, launcher start, waiting-login with a Headscale link',
              view['state'] == 'waiting-login' and view.get('installed') == self.ts_version and view['enabled'] is True and
              view['hostname'] == HOSTNAME, f'{" → ".join(seen)} in {time.monotonic() - began:.1f} s')
        self.register(view)
        view = self.wait_remote(lambda v: v['state'] in ('connected', 'error'), 60, seen)
        check('Headscale registers the login link → connected with the address',
              view['state'] == 'connected' and view.get('address') == REMOTE and view.get('login') == 'owner',
              f'{" → ".join(seen)}; address {view.get("address")}, login {view.get("login")}, '
              f'{time.monotonic() - began:.1f} s from enable')
        self.serve_ok('the first connect')

        # 2. phone-a (the host's own Tailscale login) through the tailnet name.
        phone_a, phone_b = self.via['phone-a'], self.via['phone-b']
        took, reply = reach(phone_a, wait=30)
        check(f'phone-a reaches {REMOTE}/api/web-auth through the tailnet', took is not None and reply.json.get('authenticated') is False,
              f'{describe(reply)} after {took if took is None else round(took, 2)} s')
        set_cookie = login(phone_a, self.password, wait=15)
        attributes = [part.strip() for part in set_cookie.split(';')]
        cookie_a = attributes[0]
        check('phone-a logs in with the host key over the tailnet: cookie HttpOnly, SameSite=Strict, host-only, no Secure (http)',
              'HttpOnly' in attributes and 'SameSite=Strict' in attributes and not any(a.lower().startswith('domain=') for a in attributes)
              and 'Secure' not in attributes and phone_a.request('GET', '/api/web-auth', cookie=cookie_a, origin=None).json.get('authenticated') is True,
              '; '.join(a for a in attributes[1:]))
        stream = EventStream(phone_a, cookie_a)
        try:
            at, first = stream.until(lambda f: f.get('type') == 'stream', 5)
            first_ms = (at - stream.opened) * 1000 if first else None
            check(f'phone-a SSE /api/stream over the tailnet: first frame within {SSE_LIMIT_S:.0f} s',
                  first is not None and 'text/event-stream' in stream.type and first_ms < SSE_LIMIT_S * 1000,
                  f'{first_ms:.0f} ms' if first_ms is not None else 'no frame')
            channel = str(uuid.uuid4())
            base = f'/api/stream/{first["id"]}'
            opened = phone_a.request('POST', f'{base}/shell', {'channel': channel, 'type': 'open', 'cols': 80, 'rows': 24}, cookie=cookie_a)
            at, ready = stream.until(lambda f: f.get('channel') == channel and (f.get('event') or {}).get('type') == 'ready', 10)
            marker = secrets.token_hex(6)
            output = ''

            def has_marker(frame):
                nonlocal output
                event = frame.get('event') or {}
                if frame.get('channel') == channel and event.get('type') == 'output':
                    output += base64.b64decode(event['data']).decode('utf-8', 'replace')
                return f'tse2e-{marker}' in output

            sent = time.monotonic()
            typed = phone_a.request('POST', f'{base}/shell', {'channel': channel, 'type': 'input',
                                                               'data': f"printf 'tse2e-%s\\n' {marker}\n"}, cookie=cookie_a)
            at, frame = stream.until(has_marker, 10)
            event_ms = (at - sent) * 1000 if frame else None
            check(f'phone-a same-origin writes open a terminal and type; its output event arrives within {SSE_LIMIT_S:.0f} s',
                  opened.status == 200 and ready is not None and typed.status == 200 and event_ms is not None and event_ms < SSE_LIMIT_S * 1000,
                  f'open {opened.status}, input {typed.status}, output event {event_ms:.0f} ms after the input POST'
                  if event_ms is not None else f'open {describe(opened)}, ready {ready is not None}, input {describe(typed)}, no output')
            phone_a.request('POST', f'{base}/close', {'channel': channel}, cookie=cookie_a)
        finally:
            stream.close()
        write = phone_a.request('PATCH', '/api/client-state', {'chatFontSize': '17'}, cookie=cookie_a)
        foreign = [phone_a.request('PATCH', '/api/client-state', {'chatFontSize': '19'}, cookie=cookie_a, origin=self.primary.origin),
                   phone_a.request('PATCH', '/api/client-state', {'chatFontSize': '19'}, cookie=cookie_a, origin='http://evil.invalid'),
                   phone_a.request('POST', '/api/host/remote', {'action': 'access', 'allowTailnet': True}, cookie=cookie_a, origin=self.primary.origin),
                   self.primary.request('PATCH', '/api/client-state', {'chatFontSize': '19'}, cookie=self.cookie, origin=REMOTE)]
        state = self.primary.request('GET', '/api/client-state', cookie=self.cookie, origin=None).json or {}
        check('same-origin write over the tailnet 200; cross-origin writes 403 (tailnet page → primary Origin, foreign Origin, '
              '/api/host/remote with the primary Origin, primary page → tailnet Origin)',
              write.status == 200 and all(r.status == 403 for r in foreign) and (state.get('state') or {}).get('chatFontSize') == '17'
              and self.remote()['allowTailnet'] is False,
              f'{write.status}; {[r.status for r in foreign]}; client-state chatFontSize {(state.get("state") or {}).get("chatFontSize")}')

        # D2: another Tailscale login is refused before any login; allowTailnet lets it reach the login page.
        took, refused = reach(phone_b, wait=30, want=403)
        tried = phone_b.request('POST', '/api/web-auth', {'password': self.password})
        forged = phone_b.request('GET', '/api/web-auth', origin=None, headers={'Tailscale-User-Login': 'owner'})
        check('phone-b (Tailscale login other) refused by the D2 gate: GET, the login POST and a forged '
              'Tailscale-User-Login: owner all 403',
              took is not None and D2_REFUSED in refused.error() and tried.status == 403 and D2_REFUSED in tried.error() and
              forged.status == 403 and D2_REFUSED in forged.error(),
              f'{describe(refused)}; login POST {tried.status}; forged header {forged.status}')
        widened = self.act({'action': 'access', 'allowTailnet': True})
        page = phone_b.request('GET', '/app/', origin=None)
        status = phone_b.request('GET', '/api/web-auth', origin=None)
        check('allowTailnet on: phone-b reaches the login page (/app/ and /api/web-auth)',
              widened['allowTailnet'] is True and page.status == 200 and 'text/html' in page.headers.get('content-type', '') and
              status.status == 200 and status.json.get('authenticated') is False, f'/app/ {page.status}, /api/web-auth {status.status}')
        narrowed = self.act({'action': 'access', 'allowTailnet': False})
        again = phone_b.request('GET', '/api/web-auth', origin=None)
        check('allowTailnet off again: phone-b 403', narrowed['allowTailnet'] is False and again.status == 403, str(again.status))

        # 4. The owner's page updates the host over HTTPS (the primary origin through its front): a real Bundle upgrade
        # (stage 0's trial); tailscaled restarts with it (Q4); the HTTPS page and phone-a on the tailnet both watch it.
        pids = self.tailscaled_pids()
        serve(f'{self.srv}/good', self.arch, self.next)
        discovered = json.loads(docker('exec', self.host, 'node', BOOTSTRAP, 'check', timeout=60))
        started = self.primary.request('POST', '/api/host/update', {'version': self.next}, cookie=self.cookie, timeout=60)
        if started.status != 202:
            raise Failed(f'POST /api/host/update over HTTPS ({self.primary.origin}): {describe(started)}')
        run_id = started.json['id']
        outcomes, secure, done, said = [], [], None, {}
        began = time.monotonic()
        while time.monotonic() - began < 900:
            for via, cookie, answers in ((phone_a, cookie_a, outcomes), (self.primary, self.cookie, secure)):
                try:
                    reply = via.request('GET', '/api/host/update', cookie=cookie, origin=None, timeout=5)
                    answers.append(switch_answer(reply.status, reply.headers, reply.json))
                    if reply.status != 200:
                        said.setdefault(f'{via.name} {answers[-1]}', f'{time.monotonic() - began:.1f} s: {reply.error() or reply.body[:120]!r}')
                    if reply.status == 200 and reply.json.get('id') == run_id and reply.json.get('phase') == 'done':
                        done = reply.json
                except (OSError, http.client.HTTPException) as error:
                    answers.append(type(error).__name__)
            if done is not None:
                break
            time.sleep(0.05)
        took = time.monotonic() - began
        after = self.tailscaled_pids()
        check(f'the owner\'s page updates the host over HTTPS ({self.seed} → {self.next}, POST /api/host/update on '
              f'{self.primary.origin}): upgraded, one tailscaled before and after (restarted with the switch), no 401/403 '
              'while the station is swapped, over HTTPS (the front\'s 502 allowed) or the tailnet (503 remote-reconnecting '
              'with Retry-After allowed)',
              discovered.get('latest') == self.next and done is not None and
              done.get('result') == {'status': 'upgraded', 'version': self.next} and len(pids) == 1 and len(after) == 1 and
              switch_answers_ok(outcomes) and switch_answers_ok(secure),
              f'{took:.1f} s; tailscaled pid {pids} → {after}; GET /api/host/update answers: HTTPS {tally(secure)}, '
              f'phone-a {tally(outcomes)} (first of each: {said}); result {done and done.get("result")}')
        still = phone_a.request('GET', '/api/web-auth', cookie=cookie_a, origin=None)
        owner = self.primary.request('GET', '/api/web-auth', cookie=self.cookie, origin=None)
        view = self.remote()
        settings = self.primary.request('GET', '/api/settings', cookie=self.cookie, origin=None, timeout=120).json or {}
        firsts = {}
        for via, cookie in ((phone_a, cookie_a), (self.primary, self.cookie)):
            stream = EventStream(via, cookie)
            try:
                at, first = stream.until(lambda f: f.get('type') == 'stream', 5)
                firsts[via.name] = (at - stream.opened) * 1000 if first else None
            finally:
                stream.close()
        # A write the route itself refuses (no version): past the station's origin and login gates on the tailnet origin.
        again = phone_a.request('POST', '/api/host/update', {}, cookie=cookie_a, timeout=60)
        check('after the swap: the HTTPS page and phone-a still logged in, each new SSE stream\'s first frame within 1 s; '
              'host connected on the new Bundle; the tailnet origin still reaches the route past its gates (no version: 400)',
              still.status == 200 and still.json.get('authenticated') is True and owner.status == 200 and
              owner.json.get('authenticated') is True and all(ms is not None and ms < SSE_LIMIT_S * 1000 for ms in firsts.values())
              and view['state'] == 'connected' and settings.get('bundleVersion') == self.next and again.status == 400 and
              'Expected a version' in again.error(),
              f'Bundle {settings.get("bundleVersion")}, {view["state"]}, first frames '
              f'{ {name: (round(ms) if ms is not None else None) for name, ms in firsts.items()} }, a POST without a version: '
              f'{describe(again)}')
        self.serve_ok('the Bundle upgrade')

        # 5. kill -9 tailscaled: the launcher brings it back; the phone reconnects (no page asks meanwhile).
        killed = self.tailscaled_pids()
        began = time.monotonic()
        docker('exec', self.host, 'sh', '-c', 'kill -9 "$1"', 'sh', str(killed[0]))
        restarted = None
        while time.monotonic() - began < 60:
            now = self.tailscaled_pids()
            if now and now != killed and self.launcher().get('state') == 'running':
                restarted = time.monotonic() - began
                break
            time.sleep(0.25)
        answers = []
        took, reply = reach(phone_a, cookie=cookie_a, wait=60, seen=answers)
        took = time.monotonic() - began if took is not None else None
        check('kill -9 tailscaled: the launcher starts it again, phone-a reconnects',
              restarted is not None and took is not None and reply.json.get('authenticated') is True,
              f'new tailscaled {self.tailscaled_pids()} running {restarted and round(restarted, 1)} s after the kill; '
              f'phone-a 200 again {took and round(took, 1)} s after the kill (its answers meanwhile: {tally(answers)})')
        self.serve_ok('kill -9')

        # Key expiry (Headscale expires the node: the 180 days of a real tailnet): needs-reauth, relogin, connected;
        # serve's config survives (plan §1 2g).
        node = next(n['id'] for n in json.loads(self.headscale('nodes', 'list', '-o', 'json')) if n['given_name'] == HOSTNAME)
        self.headscale('nodes', 'expire', '--identifier', str(node))
        seen = []
        view = self.wait_remote(lambda v: v['state'] in ('needs-reauth', 'error'), 30, seen)
        check("Headscale expires the host's key: needs-reauth (key-expired), the tailnet name refused by the station",
              view['state'] == 'needs-reauth' and view.get('reason') == 'key-expired' and
              self.spoof.request('GET', '/api/web-auth', origin=None).status == 403, ' → '.join(seen))
        began = time.monotonic()
        self.act({'action': 'relogin'})
        view = self.wait_remote(lambda v: v['state'] == 'waiting-login' and v.get('authUrl') or v['state'] in ('connected', 'error'),
                                60, seen)
        if view['state'] == 'waiting-login':
            self.register(view)
        view = self.wait_remote(lambda v: v['state'] in ('connected', 'error'), 60, seen)
        took, reply = reach(phone_a, cookie=cookie_a, wait=30)
        check('relogin: a new login link, registered → connected with the same address; phone-a back',
              view['state'] == 'connected' and view.get('address') == REMOTE and took is not None and
              any('waiting-login' in s for s in seen), f'{" → ".join(seen)} in {time.monotonic() - began:.1f} s')
        self.serve_ok('relogin after key expiry')

        # 6. disable keeps the login; enable needs none; logout clears it; enable needs the full login.
        view = self.act({'action': 'disable'})
        gone = self.tailscaled_pids()
        try:
            refused = phone_a.request('GET', '/api/web-auth', cookie=cookie_a, origin=None, timeout=5)
            refused_text = describe(refused)
            reached = refused.status == 200
        except (OSError, http.client.HTTPException) as error:
            refused_text, reached = type(error).__name__, False
        spoofed = self.spoof.request('GET', '/api/web-auth', origin=None)
        check('disable: off, login and address kept, tailscaled stopped; the tailnet name is refused (phone-a cannot '
              'reach; the station 403s that Host)',
              view['state'] == 'off' and view['enabled'] is False and view.get('login') == 'owner' and view.get('address') == REMOTE
              and gone == [] and not reached and spoofed.status == 403 and spoofed.error() == HOST_REFUSED,
              f'phone-a: {refused_text}; Host {REMOTE_HOST} on the station: {spoofed.status}')
        began = time.monotonic()
        self.act({'action': 'enable'})
        seen = []
        view = self.wait_remote(lambda v: v['state'] in ('connected', 'error', 'waiting-login'), 60, seen)
        took, reply = reach(phone_a, cookie=cookie_a, wait=30)
        check('enable after disable: connected again without a login; phone-a back',
              view['state'] == 'connected' and not any('waiting-login' in s or 'authUrl' in s for s in seen) and
              view.get('address') == REMOTE and took is not None, f'{" → ".join(seen)} in {time.monotonic() - began:.1f} s')
        self.serve_ok('enable after disable')
        view = self.act({'action': 'logout'})
        check('logout: off, the address and login cleared from GET', view['state'] == 'off' and view['enabled'] is False and
              'address' not in view and 'login' not in view and self.remote().get('address') is None, f'state {view["state"]}')
        began = time.monotonic()
        self.act({'action': 'enable'})
        seen = []
        view = self.wait_remote(lambda v: v['state'] == 'waiting-login' and v.get('authUrl') or v['state'] in ('connected', 'error'), 60, seen)
        check('enable after logout: the full login again (waiting-login with a new link)', view['state'] == 'waiting-login',
              ' → '.join(seen))
        self.register(view)
        view = self.wait_remote(lambda v: v['state'] in ('connected', 'error'), 60, seen)
        took, reply = reach(phone_a, cookie=cookie_a, wait=30)
        check('registered again → connected with the same address; phone-a back',
              view['state'] == 'connected' and view.get('address') == REMOTE and took is not None,
              f'{" → ".join(seen)} in {time.monotonic() - began:.1f} s')
        self.serve_ok('the login after logout')

        # The Linux installer's root host (PF_STATION_USER=0:0): the launcher's tailscaled runs as root, TS_LOGS_DIR keeps
        # it out of /var/lib/tailscale; enable, the login and a phone through its own tailnet name.
        root = self.run_host(self.root, self.volumes[2:], user=('--privileged', '--user', '0:0', '-e', 'PF_STATION_USER=0:0'))
        root_cookie = login(root, self.password).split(';', 1)[0]
        began = time.monotonic()
        self.act({'action': 'enable', 'hostname': 'pf-e2e-root'}, via=root, cookie=root_cookie)
        seen = []
        view = self.wait_remote(lambda v: v['state'] == 'waiting-login' and v.get('authUrl') or v['state'] == 'error', 60, seen,
                                via=root, cookie=root_cookie)
        if view['state'] == 'waiting-login':
            self.register(view)
        view = self.wait_remote(lambda v: v['state'] in ('connected', 'error'), 60, seen, via=root, cookie=root_cookie)
        root_host = f'pf-e2e-root.{DOMAIN}'
        took, reply = reach(phone_origin('phone-a', self.via['phone-a'].port, root_host), wait=30)
        pids = self.tailscaled_pids(self.root)
        owner = docker('exec', self.root, 'sh', '-c', 'stat -c %u "/proc/$1"; test ! -e /var/lib/tailscale && echo clean',
                       'sh', str(pids[0]) if pids else '1').split()
        check('root host (PF_STATION_USER=0:0): enable → login → connected; phone-a reaches its tailnet name; tailscaled '
              'runs as uid 0 and /var/lib/tailscale stays absent',
              view['state'] == 'connected' and view.get('address') == f'http://{root_host}' and took is not None and
              len(pids) == 1 and owner == ['0', 'clean'],
              f'{" → ".join(seen)} in {time.monotonic() - began:.1f} s; phone-a {describe(reply)}; tailscaled uid {owner[:1]}')
        self.serve_ok('the root host\'s login', container=self.root, host=root_host)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n', 1)[0])
    parser.add_argument('--self-test', action='store_true')
    for name in ('--image', '--testchan', '--mirror', '--headscale', '--work', '--prefix'):
        parser.add_argument(name)
    parser.add_argument('--platform', default='linux/amd64')
    parser.add_argument('--keep', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        sys.exit(self_test())
    missing = [name for name in ('image', 'testchan', 'mirror', 'headscale', 'work', 'prefix') if not getattr(args, name)]
    if missing:
        parser.error('missing ' + ', '.join('--' + name for name in missing))
    if args.platform != 'linux/amd64':
        parser.error('the pinned Headscale binary is linux/amd64')
    this = Run(args)
    rc = 1
    try:
        this.scenario()
        rc = 0
    except Failed as failure:
        if not failure.reported:
            say('FAIL', str(failure))
        this.diagnostics()
    except Exception as error:   # a setup or Docker failure: the run cannot judge the product
        say('FAIL', f'{type(error).__name__}: {error}')
        this.diagnostics()
    finally:
        try:
            this.cleanup()
        except Exception as error:
            say('FAIL', f'cleanup: {error}')
            rc = 1
    print(f'RESULT {"PASS" if rc == 0 else "FAIL"}: {len(passed)} checks passed in {time.monotonic() - T0:.1f} s', flush=True)
    sys.exit(rc)


if __name__ == '__main__':
    main()
