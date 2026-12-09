// The SSH install (main/remote-install.ts) against ssh2's own Server on 127.0.0.1. Each exec runs the real script in
// /bin/sh (its own process group, as sshd starts it), with stand-ins for docker, curl, systemctl, id, uname and the
// installer, and the server's paths (/root/.ssh, /etc/docker, /etc/os-release, …) moved into a temporary directory.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// @ts-expect-error -- ssh2 ships no type declarations.
import ssh2 from 'ssh2';
import type { ImageUpgradeJob, RemoteInstallEvent, WorkstationInstall } from '../src/shared/client-app-bridge.ts';
import { hostTagVersion, RemoteInstaller, savedInstall, tunnelCommand } from '../src/main/remote-install.ts';
import type { RemoteInstallDeps } from '../src/main/remote-install.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { KNOWN_HOSTS_FILE, newEd25519Key, SSH_DIR, SshStore } from '../src/main/ssh-identity.ts';
import { hostCa } from '../src/main/host-trust.ts';
import { ipLeaf, otherRoot, root as caRoot } from './host-trust-certs.ts';

test('a host image tag names its version: any release of the release order (dev, rc, the bridge, X.dev.N); nothing else', { timeout: 10_000 }, () => {
  for (const [tag, version] of [
    ['polyforge-base:0.3.0-dev.26', 'v0.3.0-dev.26'], ['polyforge-base:0.3.0-rc.1', 'v0.3.0-rc.1'], ['polyforge-base:0.3.0', 'v0.3.0'],
    ['polyforge-base:0.3.0-rc.3.1', 'v0.3.0-rc.3.1'], ['polyforge-base:0.3.0-rc.4.dev.1', 'v0.3.0-rc.4.dev.1'],
    ['polyforge-base:0.3.0-rc.3.2', undefined],
    ['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.18', 'v0.3.0-dev.18'], ['polyforge-base:0.3.0-beta.1', undefined],
    ['polyforge-base:latest', undefined], ['other:0.3.0-rc.1', undefined],
  ] as const) assert.equal(hostTagVersion(tag), version, tag);
});

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-remote-install-')));
const ubuntu = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\nID_LIKE=debian\n';
writeFileSync(join(root, 'os-release'), ubuntu);
writeFileSync(join(root, 'meminfo'), 'MemTotal:       16384000 kB\n');
mkdirSync(join(root, 'systemd'));

const tools = ['base64', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'date', 'dirname', 'df', 'find', 'flock', 'grep', 'gzip', 'head', 'mkdir',
  'mktemp', 'mv', 'printf', 'realpath', 'rm', 'sed', 'sh', 'sha256sum', 'sleep', 'sort', 'stat', 'tail', 'tar', 'touch', 'tr', 'kill'];
const toolPath = Object.fromEntries(tools.map(tool => [tool, execFileSync('sh', ['-c', `command -v ${tool} || true`], { encoding: 'utf8' }).trim()]));
const dockerStub = String.raw`#!/bin/bash
[ "$1" = --host ] && shift 2
# FAKE_DOCKER_HANG: dockerd hangs, docker info never returns (keepalive still answers).
[ "$1" = info ] && [ -n "$FAKE_DOCKER_HANG" ] && exec sleep 60
# $FAKE/objects: one 'KIND PROJECT ID' line for each container, network and volume of a Compose project.
objects() {
  local p=${'$'}{2##*compose.project=}
  [ ! -f "$FAKE/objects" ] || grep "^$1 ${'$'}{p%% *} " "$FAKE/objects" | cut -d' ' -f3
}
remove() {
  local kind=$1 id
  shift
  for id in "$@"; do
    echo "rm $kind $id" >> "$FAKE/docker.log"
    grep -v "^$kind [^ ]* $id$" "$FAKE/objects" > "$FAKE/objects.next"
    mv "$FAKE/objects.next" "$FAKE/objects"
  done
}
case $1 in
  --version) echo 'Docker version 29.1.0, build 1234567' ;;
  version) echo 'Server: Docker Engine 29.1.0' ;;
  info) [ "$2" = --format ] && echo 'linux|x86_64|29.1.0|/var/lib/docker|[]|2' ;;
  compose) echo 2.40.3 ;;
  ps) case "$*" in
      *service=station*) [ ! -f "$FAKE/ids" ] || cat "$FAKE/ids" ;;
      # The HTTPS front: one when $FAKE/caddy-root holds its internal CA, its project recorded in $FAKE/caddy-projects.
      *service=caddy*) [ ! -f "$FAKE/caddy-root" ] || { echo "${'$'}{4#label=com.docker.compose.project=}" >> "$FAKE/caddy-projects"; echo caddy0123; } ;;
      *compose.project=*) objects container "$*" ;;
    esac ;;
  exec) [ "$2" = caddy0123 ] && [ "$4" = /data/caddy/pki/authorities/local/root.crt ] && cat "$FAKE/caddy-root" ;;
  network|volume) case $2 in ls) objects "$1" "$*" ;; rm) kind=$1; shift 2; remove "$kind" "$@" ;; esac ;;
  rm) shift; [ "$1" = --force ] && shift; remove container "$@" ;;
  inspect)
    case $5 in
      *PF_STATION_PASSWORD*) echo "PF_STATION_PASSWORD=$(cat "$FAKE/station-key")" ;;
      *PF_STATION_ORIGIN*) cat "$FAKE/hosts" ;;
      '{{.Image}}') cat "$FAKE/images" ;;
      *State.Status*) echo running/healthy ;;
    esac ;;
  image) [ "$3" = --format ] && cat "$FAKE/tags" ;;
  # $FAKE/update-fail: docker update's stderr, and it exits 1; $FAKE/update-hang: it marks $FAKE/update-reached and
  # never returns.
  update)
    [ ! -f "$FAKE/update-hang" ] || { : > "$FAKE/update-reached"; exec sleep 60; }
    [ ! -f "$FAKE/update-fail" ] || { cat "$FAKE/update-fail" >&2; exit 1; }
    echo "$*" >> "$FAKE/docker.log" ;;
  start) echo "$*" >> "$FAKE/docker.log" ;;
esac
exit 0
`;

/** A bin directory for one server: the real tools it needs and the stand-ins; `docker` false leaves Docker out. */
function makeBin(dir: string, { docker = true } = {}) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const tool of tools) if (toolPath[tool]) symlinkSync(toolPath[tool], join(bin, tool));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), body.startsWith('#!') ? body : `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('id', '[ "$1" = -u ] && { echo "${FAKE_UID:-0}"; exit 0; }; exec /usr/bin/id "$@"');
  stub('uname', 'case $1 in -s) echo Linux ;; -m) echo x86_64 ;; esac');
  stub('nproc', 'echo 4');
  stub('bash', 'exec /bin/bash "$@"');
  stub('systemctl', 'echo "systemctl $*"');
  writeFileSync(join(dir, 'docker-stub'), dockerStub, { mode: 0o755 });
  if (docker) copyFileSync(join(dir, 'docker-stub'), join(bin, 'docker'));
  stub('curl', String.raw`out=; url=; prev=
for a in "$@"; do [ "$prev" = -o ] && out=$a; case $a in http://*|https://*) url=$a ;; esac; prev=$a; done
case $url in
  *get.docker.com*) printf '#!/bin/sh\necho "# Executing docker install script"\nsleep 1\ncp "%s/docker-stub" "%s/bin/docker"\n' "$FAKE" "$FAKE" > "$out" ;;
  *installer.tar.gz*)
    [ -z "$FAKE_DOWNLOAD_FAIL" ] || { echo 'curl: (22) The requested URL returned error: 404' >&2; exit 22; }
    cp "$FAKE_TARBALL" "$out" ;;
  *api/web-auth*) echo "${'$'}{FAKE_PROBE:-000}" ;;
  *) echo 401 ;;
esac`);
  return bin;
}

// The installer bundle the stand-in curl serves: install-workstation.sh records its argv and key, then acts by FAKE_INSTALL.
const stage = join(root, 'stage', 'polyforge-host-installer');
mkdirSync(stage, { recursive: true });
writeFileSync(join(stage, 'install-workstation.sh'), String.raw`#!/bin/bash
printf '%s\n' "$@" > "$FAKE/installer-args"
IFS= read -r key || { echo 'install-workstation: no key on stdin' >&2; exit 1; }
printf '%s' "$key" > "$FAKE/installer-key"
printf '\033[1mDownloading the host image\033[0m polyforge-base-0.3.0-dev.21-amd64.tar.zst …\n'
echo "a careless line with $key in it" >&2
case "${'$'}{FAKE_INSTALL:-ok}" in
  ok) echo "Workstation available at ${'$'}{FAKE_ORIGIN:-https://office.example.com:8443}/app/ (Compose project pf-station-0123)"
      case " $* " in *' --aihub '*) echo "AIHub: ${'$'}{FAKE_AIHUB:-running}" ;; esac
      echo 'Resources: cpus=2 memory=4096m' ;;
  pull) echo 'install-workstation: downloading the host image failed (http-403); rerun the same command to resume' >&2; exit 1 ;;
  rollback) echo 'The host did not become healthy on the new image (health-timeout); going back to the previous image 0123456789ab...'
      echo 'install-workstation: the new host image abcdef012345 did not start (health-timeout); the host runs the previous image 0123456789ab again. The new image stays for a retry.'
      exit 10 ;;
  rollback-quiet) exit 10 ;;
  # install-workstation.sh moving an HTTP host on a non-loopback address to HTTPS (dev.31): the station's origin
  # changes; move-rollback goes back to the previous image afterwards (exit 10), still on HTTPS.
  move|move-rollback)
      sed -i 's|PF_STATION_ORIGIN=http://|PF_STATION_ORIGIN=https://|' "$FAKE/hosts"
      echo 'Moving the host from http://office.example.com:8080 to https://office.example.com:8080: a host published on 0.0.0.0 is HTTPS only (Caddy in front).'
      [ "$FAKE_INSTALL" = move ] || exit 10
      echo 'Workstation available at https://office.example.com:8080/app/ (Compose project pf-station-0123)'
      echo 'Resources: cpus=2 memory=4096m' ;;
  hang) echo 'Starting the host (waiting up to 180 s for its health check)…'; sleep 30 ;;
  # Ctrl-C ignored, as a migration stopping the old station with its 90 s grace takes its time.
  stubborn) trap '' INT; echo 'Starting the host (waiting up to 180 s for its health check)…'; sleep 30 ;;
  compose)
    # Compose creates the project named after the data directory, its directories made, then waits for health.
    data=; prev=
    for arg in "$@"; do [ "$prev" = --data-dir ] && data=$arg; prev=$arg; done
    data=$(realpath -m -- "$data")
    project=pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)
    mkdir -p "$data/station"
    printf 'container %s new-station
container %s new-caddy
network %s new-net
volume %s new-vol
'       "$project" "$project" "$project" "$project" >> "$FAKE/objects"
    echo 'Starting the host (waiting up to 180 s for its health check)…'; sleep 30 ;;
esac
`, { mode: 0o755 });
const tarball = join(root, 'installer.tar.gz');
execFileSync('tar', ['-czf', tarball, '-C', join(root, 'stage'), 'polyforge-host-installer']);

/** A result's failure code; undefined for a success. */
const code = (result: object) => (result as { code?: string }).code;
const hostKey = () => newEd25519Key('host');
const children = new Set<ChildProcess>();

type ServerOptions = {
  hostKeys?: string[];
  /** Methods the server takes; default publickey and password. */
  methods?: string[];
  password?: string;
  /** false: the server ignores authorized_keys (sshd's StrictModes or AuthorizedKeysFile elsewhere). */
  acceptKeys?: boolean;
  env?: Record<string, string>;
  docker?: boolean;
  port?: number;
  /** The internal CA (PEM) of its HTTPS front, which caScript reads; false: no front. Default: caRoot. */
  ca?: string | false;
};
type Exec = { script: string; stdin: { text: string; afterInstall: boolean }[]; pgid?: number };

async function sshServer(options: ServerOptions = {}) {
  const dir = mkdtempSync(join(root, 'server-'));
  const bin = makeBin(dir, { docker: options.docker });
  const home = join(dir, 'home');
  mkdirSync(home);
  const authorized = join(dir, 'root-ssh', 'authorized_keys');
  if (options.ca !== false) writeFileSync(join(dir, 'caddy-root'), options.ca ?? caRoot.pem);
  const execs: Exec[] = [];
  const connections = new Set<{ end(): void }>();
  const methods = options.methods ?? ['publickey', 'password'];
  const keys = options.hostKeys ?? [hostKey()];
  const server = new ssh2.Server({ hostKeys: keys }, (client: any) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx: any) => {
      if (!methods.includes(ctx.method)) return ctx.reject(methods);
      if (ctx.method === 'password') return ctx.password === options.password ? ctx.accept() : ctx.reject(methods);
      if (ctx.method === 'keyboard-interactive') {
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers: string[]) =>
          answers[0] === options.password ? ctx.accept() : ctx.reject(methods));
      }
      if (ctx.method !== 'publickey' || options.acceptKeys === false) return ctx.reject(methods);
      const line = (existsSync(authorized) ? readFileSync(authorized, 'utf8') : '').split('\n')
        .find(text => text.split(' ')[1] === ctx.key.data.toString('base64'));
      if (!line) return ctx.reject(methods);
      if (!ctx.signature) return ctx.accept();
      return ssh2.utils.parseKey(line).verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(methods);
    });
    client.on('ready', () => client.on('session', (acceptSession: () => any) => {
      acceptSession().on('exec', (accept: () => any, _reject: unknown, info: { command: string }) => {
        const stream = accept();
        const encoded = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(info.command)?.[1] ?? '';
        const script = Buffer.from(encoded, 'base64').toString('utf8')
          .replaceAll('/root/.ssh', join(dir, 'root-ssh'))
          .replaceAll('/etc/docker', join(dir, 'etc-docker'))
          .replaceAll('/etc/os-release', join(root, 'os-release'))
          .replaceAll('/proc/meminfo', join(root, 'meminfo'))
          .replaceAll('/run/systemd/system', join(root, 'systemd'))
          .replaceAll('/var/run/docker.sock', join(dir, 'docker.sock'));
        const record: Exec = { script, stdin: [] };
        execs.push(record);
        // sshd's login shell runs the command line: sh -c '<the wrapper>' with the moved paths.
        const child = spawn('/bin/sh', ['-c', script], {
          detached: true, cwd: home,
          env: { PATH: bin, HOME: home, FAKE: dir, FAKE_TARBALL: tarball, LANG: 'C.UTF-8', ...options.env },
        });
        children.add(child);
        record.pgid = child.pid;
        let out = '';
        child.stdout!.on('data', (chunk: Buffer) => { out += chunk; stream.write(chunk); });
        child.stderr!.on('data', (chunk: Buffer) => stream.stderr.write(chunk));
        child.stdin!.on('error', () => {});
        stream.on('data', (chunk: Buffer) => {
          record.stdin.push({ text: chunk.toString(), afterInstall: out.includes('@pf\tphase\tinstall\n') });
          child.stdin!.write(chunk);
        });
        stream.on('end', () => child.stdin!.end());
        stream.on('error', () => {});
        child.on('close', (code, signal) => {
          children.delete(child);
          try {
            if (signal) stream.exit(signal); else stream.exit(code ?? 1);
            stream.end();
          } catch { /* the connection went away */ }
        });
      });
    }));
  });
  server.listen(options.port ?? 0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const blob = (ssh2.utils.parseKey(keys[0]) as { getPublicSSH(): Buffer }).getPublicSSH();
  return {
    dir, port, execs, authorized, blob,
    target: { host: '127.0.0.1', port, user: 'root' },
    /** The SSH connections open now. */
    get open() { return connections.size; },
    /** Ends every SSH connection, as a network drop would. */
    drop() { for (const connection of connections) connection.end(); },
    close() {
      for (const connection of connections) connection.end();
      return new Promise(resolve => server.close(resolve));
    },
  };
}
type Server = Awaited<ReturnType<typeof sshServer>>;

test.after(() => {
  for (const child of children) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
});

const source = {
  url: 'https://dl.example.com/channels/dev/installer/installer.tar.gz', version: 'v0.3.0-dev.21',
  sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'), size: statSync(tarball).size,
};
const plan = { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '~/polyforge/data', workspaceDir: '~/polyforge/workspace' } as const;
/** The servers' internal CA as hostCa saves it. */
const ca = hostCa(caRoot.pem)!.pem;

function installer(overrides: Partial<RemoteInstallDeps> = {}) {
  const userData = mkdtempSync(join(root, 'userdata-'));
  const events: RemoteInstallEvent[] = [];
  const calls: { add: Parameters<RemoteInstallDeps['addHost']>[0][]; opens: boolean[]; update: unknown[][] } = { add: [], opens: [], update: [] };
  const waiters: (() => void)[] = [];
  const core = new RemoteInstaller({
    userData,
    installerSource: async () => source,
    saved: () => [],
    addHost: async (input, options) => {
      calls.add.push(input);
      calls.opens.push(options?.open !== false);
      return { ok: true, id: 'r-00000000000000aa' };
    },
    updateHost: async (...args) => { calls.update.push(args); return { ok: true }; },
    emit: (_owner, event) => { events.push(event); for (const wake of waiters.splice(0)) wake(); },
    login: { readyTimeout: 5000, keepaliveInterval: 0 },
    retryDelay: 10,
    // This Mac's account (main/mac-owner.ts, tested on its own).
    aihubOwner: async () => 'Zoë Owner',
    ...overrides,
  });
  /** The run's 'done' event. */
  const done = async (run: string) => {
    for (;;) {
      const found = events.find(event => event.run === run && event.type === 'done');
      if (found && found.type === 'done') return found.result;
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { core, userData, events, calls, done };
}

/** Logs in with the app key after trusting the server and putting the app key in its authorized_keys. */
async function session(core: RemoteInstaller, server: Server, owner = 1) {
  const identity = await core.identity();
  mkdirSync(join(server.authorized, '..'), { recursive: true });
  writeFileSync(server.authorized, `${identity.publicKey}\n`);
  const result = await core.connect(owner, { ...server.target, auth: { method: 'key' }, trust: fingerprint(server.blob) });
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { session: string }).session;
}

test('an unknown server asks for its fingerprint first; the confirmed key is remembered after the key exchange', async () => {
  const server = await sshServer();
  const { core, userData } = installer();
  try {
    const login = { ...server.target, auth: { method: 'key' } as const };
    const unknown = await core.connect(1, login);
    assert.deepEqual(unknown, {
      ok: false, code: 'host-unknown', message: '首次连接这台服务器，请先核对指纹。',
      hostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) },
    });
    assert.equal(existsSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE)), false);
    assert.equal(code(await core.connect(1, { ...login, trust: 'SHA256:wrong' })), 'host-unknown');
    // Trusted, but the key is not on the server yet: the host is remembered all the same.
    const rejected = await core.connect(1, { ...login, trust: fingerprint(server.blob) });
    assert.deepEqual(rejected, { ok: false, code: 'auth-rejected', message: '服务器还没有这把公钥：在服务器上运行追加命令后点「重试」，或改用密码。' });
    assert.equal(readFileSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE), 'utf8'),
      `[127.0.0.1]:${server.port} ssh-ed25519 ${server.blob.toString('base64')}\n`);
    const identity = await core.identity();
    assert.match(identity.appendCommand, /^mkdir -p \/root\/\.ssh && chmod 700 \/root\/\.ssh && /);
    mkdirSync(join(server.authorized, '..'), { recursive: true });
    writeFileSync(server.authorized, `${identity.publicKey}\n`);
    const ok = await core.connect(1, login);
    assert.deepEqual(ok.ok && [ok.hostKey, ok.keyAdded, /^[0-9a-f]{16}$/.test(ok.session)],
      [{ algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) }, false, true]);
  } finally { await server.close(); }
});

test('a changed server key is refused with both fingerprints until the user confirms the new one', async () => {
  const first = await sshServer();
  const { core, userData } = installer();
  const port = first.port;
  await session(core, first);
  const authorized = readFileSync(first.authorized, 'utf8');
  await first.close();
  const second = await sshServer({ port });
  try {
    mkdirSync(join(second.authorized, '..'), { recursive: true });
    writeFileSync(second.authorized, authorized);
    const login = { ...second.target, auth: { method: 'key' } as const };
    const changed = await core.connect(1, login);
    assert.deepEqual(changed, {
      ok: false, code: 'host-changed', message: '服务器指纹变了（重装或被冒充），请先在服务器上核对。',
      hostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(second.blob) },
      knownHostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(first.blob) },
    });
    // A trust without replace, or a replace for another key, changes nothing.
    assert.equal(code(await core.connect(1, { ...login, trust: fingerprint(second.blob) })), 'host-changed');
    assert.equal(code(await core.connect(1, { ...login, trust: fingerprint(first.blob), replace: true })), 'host-changed');
    assert.equal((await core.connect(1, { ...login, trust: fingerprint(second.blob), replace: true })).ok, true);
    assert.equal(readFileSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE), 'utf8'), `[127.0.0.1]:${port} ssh-ed25519 ${second.blob.toString('base64')}\n`);
    assert.equal((await core.connect(1, login)).ok, true);
  } finally { await second.close(); }
});

test('a remembered server is asked for the same key type first, so a second host key is no change', async () => {
  const ecdsa = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'sec1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const only = await sshServer({ hostKeys: [ecdsa] });
  const { core } = installer();
  await session(core, only);
  const authorized = readFileSync(only.authorized, 'utf8');
  const port = only.port;
  await only.close();
  // The same server now also has an Ed25519 key, which a fresh client would prefer.
  const both = await sshServer({ hostKeys: [ecdsa, hostKey()], port });
  try {
    mkdirSync(join(both.authorized, '..'), { recursive: true });
    writeFileSync(both.authorized, authorized);
    const again = await core.connect(1, { ...both.target, auth: { method: 'key' } });
    assert.deepEqual(again.ok && again.hostKey.algorithm, 'ecdsa-sha2-nistp256');
  } finally { await both.close(); }
});

test('a password login adds the app key once (0700 / 0600), checks it, and is never kept', async () => {
  const server = await sshServer({ password: 'pa ss' });
  const { core } = installer();
  try {
    const login = { ...server.target, trust: fingerprint(server.blob) };
    const wrong = await core.connect(1, { ...login, auth: { method: 'password', password: 'nope' } });
    assert.deepEqual(wrong, { ok: false, code: 'auth-rejected', field: 'password',
      message: '用户名或密码不对，或服务器禁止 root 密码登录（sshd 的 PermitRootLogin）；可改用公钥。' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const added = await core.connect(1, { ...login, auth: { method: 'password', password: 'pa ss' } });
      assert.deepEqual(added.ok && added.keyAdded, true);
    }
    const identity = await core.identity();
    assert.equal(readFileSync(server.authorized, 'utf8').split('\n').filter(line => line === identity.publicKey).length, 1);
    assert.deepEqual(execFileSync('stat', ['-c', '%a', join(server.authorized, '..'), server.authorized], { encoding: 'utf8' }).trim().split('\n'), ['700', '600']);
    // The password reached the server only as the login: no script carries it.
    assert.ok(server.execs.every(exec => !exec.script.includes('pa ss') && exec.stdin.length === 0));
    // Now the key logs in by itself.
    assert.equal((await core.connect(1, { ...server.target, auth: { method: 'key' } })).ok, true);
  } finally { await server.close(); }
});

test('password logins: keyboard-interactive, a server without passwords, a key that still fails, not root', async () => {
  const keyboard = await sshServer({ methods: ['publickey', 'keyboard-interactive'], password: 'pw' });
  const keysOnly = await sshServer({ methods: ['publickey'], password: 'pw' });
  const strict = await sshServer({ password: 'pw', acceptKeys: false });
  const user = await sshServer({ password: 'pw', env: { FAKE_UID: '1000' } });
  const { core } = installer();
  const login = (server: Server) => core.connect(1, { ...server.target, trust: fingerprint(server.blob), auth: { method: 'password', password: 'pw' } });
  try {
    assert.deepEqual((await login(keyboard)).ok, true);
    assert.deepEqual(await login(keysOnly), { ok: false, code: 'password-not-allowed',
      message: '服务器禁止密码登录：先以 root 运行追加命令，再用公钥。' });
    assert.equal(code(await login(strict)), 'key-not-accepted');
    assert.deepEqual(await login(user), { ok: false, code: 'not-root', message: '第一期需要用 root 登录部署。' });
    assert.equal(existsSync(user.authorized), false);
  } finally {
    for (const server of [keyboard, keysOnly, strict, user]) await server.close();
  }
});

test('nothing reaches the SSH port: unreachable; a bad target or auth is a form issue', async () => {
  const { core } = installer();
  const closed = await sshServer();
  await closed.close();
  assert.deepEqual(await core.connect(1, { ...closed.target, auth: { method: 'key' } }),
    { ok: false, code: 'unreachable', field: 'sshHost', message: '连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。' });
  assert.deepEqual(await core.connect(1, { host: 'bad host', port: 22, user: 'root', auth: { method: 'key' } }),
    { ok: false, code: 'invalid', field: 'sshHost', message: '请输入服务器的域名或 IP 地址。' });
  assert.equal(code(await core.connect(1, { host: 'h.example.com', port: 22, user: 'root', auth: { method: 'password', password: ' ' } })), 'invalid');
});

test('precheck over SSH: root, facts and checks; another window cannot use the session', async () => {
  const server = await sshServer();
  const user = await sshServer({ env: { FAKE_UID: '1000' } });
  const { core } = installer();
  try {
    const id = await session(core, server);
    const result = await core.precheck(1, id, plan);
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(result.checks.slice(0, 3).map(check => check.id), ['root', 'os', 'docker']);
    assert.deepEqual(result.facts, { system: 'Ubuntu 24.04.1 LTS', cpus: 4, memoryMiB: 16000, docker: '29.1.0', compose: '2.40.3' });
    assert.deepEqual(await core.precheck(2, id, plan), { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' });
    assert.equal(code(await core.precheck(1, id, { ...plan, dataDir: 'relative' })), 'invalid');
    const other = await session(core, user, 3);
    const notRoot = await core.precheck(3, other, plan);
    assert.deepEqual(notRoot.ok && notRoot.checks, [{ id: 'root', status: 'fail', message: '第一期需要用 root 登录部署。' }]);
    await core.close(1, id);
    assert.equal(code(await core.precheck(1, id, plan)), 'not-found');
  } finally {
    await server.close();
    await user.close();
  }
});

test('Docker installs only where precheck found none and offered it, writing daemon.json first', async () => {
  const server = await sshServer({ docker: false });
  const { core, events, done } = installer();
  try {
    const id = await session(core, server);
    const options = { dataRoot: '/data/docker', logMaxSize: '10m', logMaxFile: 3 };
    assert.equal(code(await core.installDocker(1, id, options)), 'docker-unsupported');
    const before = await core.precheck(1, id, plan);
    assert.deepEqual(before.ok && [before.dockerInstall, before.checks.find(check => check.id === 'docker')?.action], [{ auto: true }, 'install-docker']);
    assert.equal(code(await core.installDocker(1, id, { ...options, dataRoot: 'docker' })), 'invalid');
    const started = await core.installDocker(1, id, options);
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(code(await core.precheck(1, id, plan)), 'busy');
    assert.deepEqual(await done(started.run), { ok: true });
    const mine = events.filter(event => event.run === started.run);
    assert.deepEqual(mine.filter(event => event.type === 'phase').map(event => event.type === 'phase' && event.phase), ['config', 'download', 'install', 'start', 'verify']);
    assert.ok(mine.every(event => event.kind === 'docker'));
    const logged = mine.flatMap(event => event.type === 'log' ? event.lines : []);
    assert.ok(logged.includes('# Executing docker install script'));
    assert.ok(logged.includes('systemctl enable --now docker'));
    assert.ok(!logged.some(line => line.startsWith('@pf')));
    assert.equal(readFileSync(join(server.dir, 'etc-docker', 'daemon.json'), 'utf8'),
      '{\n  "data-root": "/data/docker",\n  "log-driver": "json-file",\n  "log-opts": {\n    "max-size": "10m",\n    "max-file": "3"\n  }\n}\n');
    // Docker is there now: never again.
    assert.equal(code(await core.installDocker(1, id, options)), 'docker-present');
    const after = await core.precheck(1, id, plan);
    assert.deepEqual(after.ok && after.dockerInstall, undefined);
  } finally { await server.close(); }
});

test('install: the key goes in only after the install marker, logs stream masked, then the host is added without limits', async () => {
  const server = await sshServer();
  const { core, events, calls, done, userData } = installer();
  try {
    const id = await session(core, server);
    const key = 'the-new-host-key-0123456789abcdefghijklmnop';
    const wanted = { ...plan, cpus: 2, memoryMiB: 4096 };
    assert.equal(code(await core.install(1, id, { name: '办公室', plan: { ...wanted, cpus: 99 }, key: { kind: 'new', key } })), 'invalid');
    const started = await core.install(1, id, { name: '办公室', plan: wanted, key: { kind: 'new', key } });
    assert.equal(started.ok, true, JSON.stringify(started));
    if (!started.ok) return;
    assert.deepEqual(await done(started.run), { ok: true, id: 'r-00000000000000aa' });
    const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
    // Nothing on stdin before the installer's turn, then the key and a newline, once.
    assert.deepEqual(run.stdin.map(chunk => [chunk.text, chunk.afterInstall]), [[`${key}\n`, true]]);
    assert.ok(!run.script.includes(key));
    assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), key);
    assert.deepEqual(readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n'), ['--scheme', 'https', '--host', 'office.example.com',
      '--port', '8443', '--data-dir', `${server.dir}/home/polyforge/data`, '--workspace-dir', `${server.dir}/home/polyforge/workspace`,
      '--cpus', '2', '--memory', '4096', '--aihub-owner', 'Zoë Owner', '--key-stdin']);
    const mine = events.filter(event => event.run === started.run);
    assert.deepEqual(mine.filter(event => event.type === 'phase').map(event => event.type === 'phase' && event.phase), ['download', 'install', 'verify', 'open']);
    const logs = mine.flatMap(event => event.type === 'log' ? event.lines.map(line => `${event.stream}:${line}`) : []);
    assert.ok(logs.includes('out:Downloading the host image polyforge-base-0.3.0-dev.21-amd64.tar.zst …'), logs.join('\n'));
    assert.ok(logs.includes('err:a careless line with •••• in it'));
    assert.ok(!JSON.stringify(events).includes(key));
    // remote-workstations.json keeps exactly the five install fields: the limits live in Compose.
    assert.deepEqual(calls.add, [{ name: '办公室', origin: 'https://office.example.com:8443', key, install: plan, ca }]);
    assert.deepEqual(Object.keys(calls.add[0].install!).sort(), ['dataDir', 'host', 'port', 'scheme', 'workspaceDir']);
    assert.deepEqual(savedInstall(wanted), plan satisfies WorkstationInstall);
    assert.deepEqual(await core.targets(), { 'r-00000000000000aa': server.target });
    // The new host's window hid this one: the session ended with the run, and the page's close is a no-op.
    assert.equal(code(await core.precheck(1, id, plan)), 'not-found');
    await core.close(1, id);
    assert.ok(existsSync(join(userData, SSH_DIR, 'targets.json')));
    await core.forget('r-00000000000000aa');
    assert.deepEqual(await core.targets(), {});
  } finally { await server.close(); }
});

test('install failures: the installer\'s sentence, the download, an origin that differs, a Mac that cannot reach the host', async () => {
  const cases: [Record<string, string>, Partial<RemoteInstallDeps>, object][] = [
    // Exit 10: the upgrade went back to the previous image; the host still runs it. Said so even without the last line.
    [{ FAKE_INSTALL: 'rollback' }, {}, { ok: false, code: 'install-failed', message: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。' }],
    [{ FAKE_INSTALL: 'rollback-quiet' }, {}, { ok: false, code: 'install-failed', message: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。' }],
    [{ FAKE_INSTALL: 'pull' }, {}, { ok: false, code: 'install-failed', message: '镜像下载失败：检查服务器能否访问 dl.polyforge.silgrid.ai（代理设 https_proxy）；重试会续传。' }],
    [{ FAKE_DOWNLOAD_FAIL: '1' }, {}, { ok: false, code: 'install-failed',
      message: '服务器连不上下载站 dl.example.com，请检查代理和防火墙后重新检查（代理设 https_proxy）。' }],
    [{ FAKE_ORIGIN: 'https://elsewhere.example.com:8443' }, {}, { ok: false, code: 'install-failed',
      message: '安装器报告的地址 https://elsewhere.example.com:8443 与填写的 https://office.example.com:8443 不一致，未添加。' }],
    [{ FAKE_PROBE: '401' }, { addHost: async () => ({ ok: false, code: 'unreachable', message: 'x' }) }, { ok: false, code: 'unreachable',
      message: '主机已运行但连不上 https://office.example.com:8443：请放行端口 8443（云服务器含安全组）。',
      fix: 'ufw allow 8443/tcp\nfirewall-cmd --add-port=8443/tcp --permanent && firewall-cmd --reload' }],
    [{ FAKE_PROBE: '000' }, { addHost: async () => ({ ok: false, code: 'timeout', message: 'x' }) }, { ok: false, code: 'unreachable',
      message: '主机没有响应。可在服务器上查看容器日志后重试。' }],
    [{}, { addHost: async () => ({ ok: false, code: 'tls', message: '无法验证 办公室 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。' }) },
      { ok: false, code: 'tls', message: '无法验证 办公室 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。' }],
  ];
  for (const [env, deps, expected] of cases) {
    const server = await sshServer({ env });
    const { core, done } = installer(deps);
    try {
      const id = await session(core, server);
      const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
      assert.equal(started.ok, true);
      if (started.ok) assert.deepEqual(await done(started.run), expected, JSON.stringify(env));
    } finally { await server.close(); }
  }
});

test('the built-in AIHub: --aihub for aihub: true only, the Mac account as --aihub-owner, a failed start adds without opening', async () => {
  const server = await sshServer({ env: { FAKE_AIHUB: 'failed aihub-busy' } });
  const owners: (() => Promise<string | undefined>)[] = [async () => `Zoë O'Brien $HOME`, async () => 'a\nb', async () => undefined,
    async () => { throw new Error('no id'); }];
  let next = 0;
  const { core, events, calls, done } = installer({ aihubOwner: () => owners[next++]() });
  const args = () => readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n');
  try {
    // A failed start is a line in the log; the host is added all the same, with the five install fields only, but
    // not opened: the dialog says why and opens it on request.
    let id = await session(core, server);
    let started = await core.install(1, id, { name: '办公室', plan: { ...plan, aihub: true }, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    const run = started.run;
    assert.deepEqual(await done(run), { ok: true, id: 'r-00000000000000aa' });
    assert.deepEqual(args().slice(-5), [`${server.dir}/home/polyforge/workspace`, '--aihub', '--aihub-owner', `Zoë O'Brien $HOME`, '--key-stdin']);
    const logs = events.filter(event => event.run === run && event.type === 'log').flatMap(event => event.type === 'log' ? event.lines : []);
    assert.ok(logs.includes('AIHub: failed aihub-busy'), logs.join('\n'));
    assert.deepEqual(calls.add.at(-1)!.install, plan);
    assert.deepEqual(calls.opens, [false]);
    // Only exactly true starts it (an old page sends nothing); a name the installer refuses, none or a failure to
    // read one leaves --aihub-owner out.
    for (const aihub of ['yes', false, undefined]) {
      id = await session(core, server);
      started = await core.install(1, id, { name: '办公室', plan: { ...plan, aihub }, key: { kind: 'new', key: 'k-0123456789' } });
      assert.ok(started.ok, JSON.stringify(started));
      await done(started.run);
      assert.deepEqual(args().slice(-3), ['--workspace-dir', `${server.dir}/home/polyforge/workspace`, '--key-stdin'], String(aihub));
    }
    // Without --aihub there is no AIHub line: the new host opens as before.
    assert.deepEqual(calls.opens, [false, true, true, true]);
    // A host this Mac already lists gets the key without being opened either.
    const known = installer({ saved: () => [{ id: 'r-0123456789abcdef', name: '办公室', origin: 'https://office.example.com:8443' }] });
    const again = await known.core.install(1, await session(known.core, server), { name: '办公室', plan: { ...plan, aihub: true },
      key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(again.ok, JSON.stringify(again));
    assert.deepEqual(await known.done(again.run), { ok: true, id: 'r-0123456789abcdef' });
    assert.deepEqual(known.calls.update, [['r-0123456789abcdef', { key: 'k-0123456789', ca }, { open: false }]]);
  } finally { await server.close(); }
});

test('cancel sends Ctrl-C to the run\'s process group; a dropped connection ends the run as disconnected', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'hang' } });
  const { core, events, done } = installer();
  try {
    const id = await session(core, server);
    const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    while (!events.some(event => event.run === started.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await core.cancel(2, started.run);
    assert.equal(events.some(event => event.run === started.run && event.type === 'done'), false);
    const began = Date.now();
    await core.cancel(1, started.run);
    assert.ok(Date.now() - began < 10_000);
    assert.deepEqual(await done(started.run), { ok: false, code: 'cancelled', message: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。' });
    const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
    assert.ok(server.execs.some(exec => exec.script === `kill -INT -${run.pgid}\n`));
    // The session is free again; this time the connection drops.
    const again = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(again.ok, true);
    if (!again.ok) return;
    while (!events.some(event => event.run === again.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    server.drop();
    assert.equal(code(await done(again.run) as { code: string }), 'disconnected');
  } finally { await server.close(); }
});

test('a cancelled install removes the Compose project it created, never one there before or a directory', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'compose' } });
  const { core, events, done } = installer();
  const objects = join(server.dir, 'objects');
  const data = join(server.dir, 'home', 'polyforge', 'data');
  const created = `pf-station-${createHash('sha256').update(data).digest('hex').slice(0, 24)}`;
  // Another host on the same server: its project, network and volume stay whatever happens.
  const other = `pf-station-${'a'.repeat(24)}`;
  const others = `container ${other} old-station\nnetwork ${other} old-net\nvolume ${other} old-vol\n`;
  writeFileSync(objects, others);
  const cancelled = { ok: false, code: 'cancelled', message: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。' };
  const cancelWhileStarting = async () => {
    const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(started.ok, true, JSON.stringify(started));
    if (!started.ok) throw new Error('not started');
    while (!events.some(event => event.run === started.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await core.cancel(1, started.run);
    assert.deepEqual(await done(started.run), cancelled);
    return events.filter(event => event.run === started.run).flatMap(event => event.type === 'log' ? event.lines.map(line => `${event.stream}:${line}`) : []);
  };
  const removals = () => existsSync(join(server.dir, 'docker.log'))
    ? readFileSync(join(server.dir, 'docker.log'), 'utf8').split('\n').filter(line => line.startsWith('rm ')) : [];
  const id = await session(core, server);
  try {
    // The project was not there: Compose's containers, network and volume go; the data directory and the other host stay.
    const logs = await cancelWhileStarting();
    assert.equal(readFileSync(objects, 'utf8'), others);
    assert.deepEqual(removals(), ['rm container new-station', 'rm container new-caddy', 'rm network new-net', 'rm volume new-vol']);
    assert.ok(logs.includes(`out:Removed what the cancelled install had created in Docker (Compose project ${created}); the directories were kept.`),
      logs.join('\n'));
    assert.ok(existsSync(join(data, 'station')));
    // It was looked up before the installer ran, over the run's own connection.
    const order = server.execs.map(exec => exec.script.includes('install-workstation.sh') ? 'install'
      : exec.script.includes('@pf\\tabsent') ? 'project' : exec.script.includes('rm --force') ? 'cleanup' : undefined).filter(Boolean);
    assert.deepEqual(order, ['project', 'install', 'cleanup']);

    // A reinstall over the same data directory: the project is there before (here a stopped station), so the cancel
    // leaves everything, what this run added included.
    writeFileSync(objects, `${others}container ${created} kept-station\n`);
    const again = await cancelWhileStarting();
    assert.deepEqual(removals().length, 4);
    assert.equal(readFileSync(objects, 'utf8').split('\n').filter(line => line.includes(created)).length, 5);
    assert.ok(!again.some(line => line.includes('Removed what')) && !again.some(line => line.startsWith('err:Could not remove')));
    assert.equal(server.execs.filter(exec => exec.script.includes('rm --force')).length, 1);
  } finally { await server.close(); }
});

test('installing over the host already in the data directory takes a confirmed replace or that host\'s own key; anything else stops before the installer', async () => {
  const server = await sshServer();
  const data = join(server.dir, 'home', 'polyforge', 'data');
  // A station of the plan's project (pf-station-<hash of its data directory>), and another host.
  const there = `${createHash('sha256').update(data).digest('hex').slice(0, 24)}${'f'.repeat(40)}`;
  const other = 'b'.repeat(64);
  stations(server, [[there, 'https://office.example.com:8443'], [other, 'https://lab.example.com:9443']]);
  const { core, done } = installer();
  try {
    let id = await session(core, server);
    const fresh = { kind: 'new', key: 'k-0123456789' } as const;
    assert.deepEqual(await core.install(1, id, { name: '实验室', plan, key: fresh }),
      { ok: false, code: 'invalid', message: '这个数据目录里已有一台主机：在预检里选「重装」并勾选确认后才能安装，或者直接连接它。' });
    assert.equal(code(await core.install(1, id, { name: '实验室', plan, key: fresh, replace: other })), 'invalid');
    assert.equal(code(await core.install(1, id, { name: '实验室', plan, key: { kind: 'keep', container: other } })), 'invalid');
    assert.ok(!server.execs.some(exec => exec.script.includes('install-workstation.sh')));
    const replaced = await core.install(1, id, { name: '实验室', plan, key: fresh, replace: there });
    assert.equal(replaced.ok, true, JSON.stringify(replaced));
    if (replaced.ok) await done(replaced.run);
    id = await session(core, server);
    const kept = await core.install(1, id, { name: '实验室', plan, key: { kind: 'keep', container: there } });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    if (kept.ok) await done(kept.run);
    assert.equal(server.execs.filter(exec => exec.script.includes('install-workstation.sh')).length, 2);
  } finally { await server.close(); }
});

test('existing hosts: connect reads the key on the server and hands it to addHost or updateHost only', async () => {
  const server = await sshServer();
  const saved = [{ id: 'r-0123456789abcdef', name: '旧名', origin: 'https://saved.example.com' }];
  const { core, calls, events, done } = installer({ saved: () => saved });
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  const image = `sha256:${'1'.repeat(64)}`;
  const line = (id: string, origin: string, status: string, health: string | null) => [id, `pf-station-${id.slice(0, 24)}`, `/root/${id[0]}/.pf-station`, image,
    status, health, [{ Type: 'bind', Source: `/root/${id[0]}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: `/root/${id[0]}-ws`, Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`].map(field => JSON.stringify(field)).join('\t');
  writeFileSync(join(server.dir, 'ids'), `${ids.join('\n')}\n`);
  writeFileSync(join(server.dir, 'hosts'), `${line(ids[0], 'https://office.example.com:8443', 'running', 'healthy')}\n${line(ids[1], 'https://saved.example.com', 'exited', null)}\n`);
  writeFileSync(join(server.dir, 'images'), `${image}\n`);
  writeFileSync(join(server.dir, 'tags'), `${JSON.stringify(image)}\t${JSON.stringify(['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.21'])}\n`);
  writeFileSync(join(server.dir, 'station-key'), 'station key ✓');
  try {
    let id = await session(core, server);
    const listed = await core.hosts(1, id);
    assert.deepEqual(listed.ok && listed.hosts.map(host => [host.origin, host.state, host.compare, host.savedId]),
      [['https://office.example.com:8443', 'running', 'same', undefined], ['https://saved.example.com', 'stopped', 'same', 'r-0123456789abcdef']]);
    assert.deepEqual(await core.connectExisting(1, id, { container: ids[0], name: '办公室' }), { ok: true, id: 'r-00000000000000aa' });
    // Connected: the session ends in the main process (the window is hidden now).
    assert.equal(code(await core.hosts(1, id)), 'not-found');
    id = await session(core, server);
    assert.deepEqual(calls.add, [{ name: '办公室', origin: 'https://office.example.com:8443', key: 'station key ✓',
      install: { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '/root/a', workspaceDir: '/root/a-ws' }, ca }]);
    assert.deepEqual(await core.connectExisting(1, id, { container: ids[1], name: 'x' }), { ok: false, code: 'remote-failed', message: '已停止' });
    // Starting it: docker start, its health, then the saved host gets the key and opens.
    assert.deepEqual(await core.startExisting(1, id, { container: ids[1], name: 'x' }), { ok: false, code: 'remote-failed', message: '已停止' });
    assert.match(readFileSync(join(server.dir, 'docker.log'), 'utf8'), new RegExp(`^start ${ids[1]}\n`));
    writeFileSync(join(server.dir, 'hosts'), `${line(ids[1], 'https://saved.example.com', 'running', 'healthy')}\n`);
    assert.deepEqual(await core.startExisting(1, id, { container: ids[1], name: 'x' }), { ok: true, id: 'r-0123456789abcdef' });
    assert.equal(code(await core.hosts(1, id)), 'not-found');
    id = await session(core, server);
    assert.deepEqual(calls.update, [['r-0123456789abcdef', { key: 'station key ✓', ca }, { open: true }]]);
    assert.equal((await core.connectExisting(1, id, { container: 'c'.repeat(64), name: 'x' })).ok, false);
    assert.ok(!JSON.stringify(events).includes('station key'));
    // Resource limits: within the server's totals, docker update at once.
    assert.equal(code(await core.updateResources(1, id, { container: ids[1], cpus: 9, memoryMiB: 4096 })), 'invalid');
    assert.equal(code(await core.updateResources(1, id, { container: ids[1], cpus: 2 })), 'invalid');
    assert.deepEqual(await core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 4096 }), { ok: true });
    assert.match(readFileSync(join(server.dir, 'docker.log'), 'utf8'), new RegExp(`update --cpus 2 --memory 4096m --memory-swap 4096m ${ids[1]}\n$`));
    // Refused by Docker: its last line in the sentence, all of its lines (ANSI stripped) as the detail to copy.
    writeFileSync(join(server.dir, 'update-fail'), 'Error response from daemon: Cannot update container\n\u001b[31mfailed to write memory.max: device or resource busy\u001b[0m\n');
    assert.deepEqual(await core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 2048 }), {
      ok: false, code: 'remote-failed', message: '服务器上的命令执行失败。failed to write memory.max: device or resource busy',
      detail: 'Error response from daemon: Cannot update container\nfailed to write memory.max: device or resource busy',
    });
    rmSync(join(server.dir, 'update-fail'));
    // The connection drops mid-way: whether the limits changed is unknown, and the page says so.
    writeFileSync(join(server.dir, 'update-hang'), '');
    const lost = core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 2048 });
    // Dropped once docker update runs (before it, updateResources signs in again and reads the host: a drop there is
    // remote-failed, not this case).
    for (const began = Date.now(); !existsSync(join(server.dir, 'update-reached')); await new Promise(resolve => setTimeout(resolve, 20))) {
      assert.ok(Date.now() - began < 20_000, 'docker update never ran');
    }
    server.drop();
    assert.deepEqual(await lost, { ok: false, code: 'disconnected', message: '连接在修改途中断开，不确定新上限是否已生效。请稍后回到这里查看。' });
    rmSync(join(server.dir, 'update-hang'));
    // Upgrading with the kept key: the installer gets the key read from the container.
    const kept = await core.install(1, id, { name: '办公室', plan, key: { kind: 'keep', container: ids[1] } });
    assert.equal(kept.ok, true);
    if (kept.ok) assert.deepEqual(await done(kept.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), 'station key ✓');
    assert.equal(calls.add.at(-1)!.key, 'station key ✓');
    assert.ok(!JSON.stringify(events).includes('station key'));
  } finally { await server.close(); }
});

/** One station as the fake docker inspect reports it (the existing hosts' report line). */
function station(id: string, origin: string) {
  const image = `sha256:${'1'.repeat(64)}`;
  return [id, `pf-station-${id.slice(0, 24)}`, `/root/${id[0]}/.pf-station`, image, 'running', 'healthy',
    [{ Type: 'bind', Source: `/root/${id[0]}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: `/root/${id[0]}-ws`, Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`].map(field => JSON.stringify(field)).join('\t');
}
/** The server lists these stations (ids and origins). */
function stations(server: Server, list: [string, string][]) {
  const image = `sha256:${'1'.repeat(64)}`;
  writeFileSync(join(server.dir, 'ids'), `${list.map(([id]) => id).join('\n')}\n`);
  writeFileSync(join(server.dir, 'hosts'), `${list.map(([id, origin]) => station(id, origin)).join('\n')}\n`);
  writeFileSync(join(server.dir, 'images'), `${image}\n`);
  writeFileSync(join(server.dir, 'tags'), `${JSON.stringify(image)}\t${JSON.stringify(['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.21'])}\n`);
  writeFileSync(join(server.dir, 'station-key'), 'station key ✓');
}

// 连接已有主机 › 通过 SSH: the host's origin may not be reachable from this Mac. A loopback origin (the host published on
// the server's own loopback, behind SSH only) gets the tunnel command for this login; another origin asks the server
// whether the host answers there: a closed port (with 对外访问 as the way around it) or a host that does not answer.
test('connecting to a host this Mac cannot reach: a loopback origin gives the tunnel, elsewhere the server tells a closed port from no answer', async () => {
  const loopback = 'a'.repeat(64);
  const office = 'b'.repeat(64);
  const unreachable = async () => ({ ok: false as const, code: 'unreachable' as const, message: 'x' });
  const timeout = async () => ({ ok: false as const, code: 'timeout' as const, message: 'x' });
  const cases: [Record<string, string>, string, Partial<RemoteInstallDeps>, (target: { port: number }) => object][] = [
    [{}, loopback, { addHost: unreachable }, ({ port }) => ({ ok: false, code: 'unreachable',
      message: '主机只在服务器本机可达（http://127.0.0.1:30141）：在这台 Mac 上运行下面的命令打开 SSH 隧道（保持终端开着）后点「重试」；长期使用请在主机的 设置 › 对外访问 打开 Tailscale。',
      fix: `ssh -N -L 30141:127.0.0.1:30141 -p ${port} root@127.0.0.1` })],
    [{ FAKE_PROBE: '401' }, office, { addHost: unreachable }, () => ({ ok: false, code: 'unreachable',
      message: '主机已运行但连不上 https://office.example.com:8443：请放行端口 8443（云服务器含安全组）。也可以在主机的 设置 › 对外访问 打开 Tailscale，经 Tailscale 连接。',
      fix: 'ufw allow 8443/tcp\nfirewall-cmd --add-port=8443/tcp --permanent && firewall-cmd --reload' })],
    [{ FAKE_PROBE: '000' }, office, { addHost: timeout }, () => ({ ok: false, code: 'unreachable',
      message: '主机没有响应。可在服务器上查看容器日志后重试。', fix: `docker logs --tail 100 ${office}` })],
  ];
  for (const [env, container, deps, expected] of cases) {
    const server = await sshServer({ env });
    stations(server, [[loopback, 'http://127.0.0.1:30141'], [office, 'https://office.example.com:8443']]);
    const { core } = installer(deps);
    try {
      const id = await session(core, server);
      assert.deepEqual(await core.connectExisting(1, id, { container, name: '办公室' }), expected(server.target), container);
    } finally { await server.close(); }
  }
});

test('the tunnel to a loopback host: the same port on this Mac, the login\'s port only when not 22, an odd login quoted', () => {
  assert.equal(tunnelCommand({ host: 'office.example.com', port: 22, user: 'root' }, '127.0.0.1', 30141), 'ssh -N -L 30141:127.0.0.1:30141 root@office.example.com');
  assert.equal(tunnelCommand({ host: '[2001:db8::7]', port: 2222, user: 'root' }, '[::1]', 8443), 'ssh -N -L 8443:[::1]:8443 -p 2222 root@2001:db8::7');
  assert.equal(tunnelCommand({ host: 'srv', port: 22, user: 'o\'neil' }, 'localhost', 30141), `ssh -N -L 30141:localhost:30141 'o'\\''neil@srv'`);
});

// The host's key comes back over SSH only: it goes to addHost or updateHost and nowhere else — not in what the page
// gets back (success or any failure), not in an event, not in the console.
test('connecting to an existing host: its key is never in a result, an event or the console', async () => {
  const running = 'a'.repeat(64);
  const http = 'c'.repeat(64);
  const printed: string[] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  for (const name of ['error', 'warn', 'log', 'info'] as const) {
    console[name] = (...args: unknown[]) => { printed.push(args.map(arg => arg instanceof Error ? `${arg.message}\n${arg.stack}` : String(arg)).join(' ')); };
  }
  const results: unknown[] = [];
  const keys: string[] = [];
  try {
    for (const deps of [{}, { addHost: async () => ({ ok: false as const, code: 'unreachable' as const, message: 'x' }) },
      { addHost: async () => ({ ok: false as const, code: 'key-rejected' as const, message: '密钥不对' }) },
      { addHost: async () => { throw new Error('addHost blew up'); } }]) {
      const server = await sshServer({ env: { FAKE_PROBE: '401' } });
      stations(server, [[running, 'https://office.example.com:8443'], [http, 'http://127.0.0.1:30141']]);
      const { core, calls, events } = installer(deps as Partial<RemoteInstallDeps>);
      try {
        const id = await session(core, server);
        results.push(await core.hosts(1, id));
        results.push(await core.connectExisting(1, id, { container: running, name: '办公室' }).catch(error => (error as Error).message));
        const again = await session(core, server);
        results.push(await core.connectExisting(1, again, { container: http, name: '本地' }).catch(error => (error as Error).message));
        results.push(...events);
        keys.push(...calls.add.map(input => input.key));
      } finally { await server.close(); }
    }
  } finally { Object.assign(console, originals); }
  // The key did reach addHost, so its absence below is not for want of reading it.
  assert.ok(keys.length > 0 && keys.every(key => key === 'station key ✓'), JSON.stringify(keys));
  assert.ok(!JSON.stringify(results).includes('station key'), JSON.stringify(results));
  assert.ok(!printed.join('\n').includes('station key'), printed.join('\n'));
});

test('HTTPS: the host\'s internal CA is read from its own Caddy front and goes with it; HTTP reads none; none to read adds nothing', async () => {
  const caScripts = (server: Server) => server.execs.filter(exec => exec.script.includes('/data/caddy/pki/authorities/local/root.crt'));
  // An HTTPS install: the front of the project named after the data directory, after the installer, before the add.
  let server = await sshServer();
  let made = installer();
  try {
    const id = await session(made.core, server);
    const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    assert.deepEqual(await made.done(started.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(made.calls.add[0].ca, ca);
    const project = `pf-station-${createHash('sha256').update(`${server.dir}/home/polyforge/data`).digest('hex').slice(0, 24)}`;
    assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8'), `${project}\n`);
    assert.equal(caScripts(server).length, 1);
    // Read-only: docker exec … cat, never the key beside it.
    assert.ok(!caScripts(server)[0].script.includes('root.key'));
  } finally { await server.close(); }
  // HTTP (only on a loopback host since dev.31: another is refused before anything runs): no front, nothing read, nothing trusted.
  server = await sshServer({ env: { FAKE_ORIGIN: 'http://localhost:8080' } });
  made = installer();
  try {
    const id = await session(made.core, server);
    const runs = server.execs.length;
    assert.deepEqual(await made.core.install(1, id, { name: '办公室', plan: { ...plan, scheme: 'http', port: 8080 }, key: { kind: 'new', key: 'k-0123456789' } }),
      { ok: false, code: 'invalid', message: '远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。', field: 'address' });
    assert.equal(server.execs.length, runs);
    const started = await made.core.install(1, id, { name: '办公室', plan: { ...plan, scheme: 'http', host: 'localhost', port: 8080 }, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    assert.deepEqual(await made.done(started.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(made.calls.add[0].ca, undefined);
    assert.equal(caScripts(server).length, 0);
  } finally { await server.close(); }
  // An HTTPS install whose front has no CA to read (tried three times): installed, but not added; the page says why.
  for (const missing of [false, ipLeaf.pem] as const) {
    server = await sshServer({ ca: missing });
    made = installer();
    try {
      const id = await session(made.core, server);
      const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
      assert.ok(started.ok, JSON.stringify(started));
      assert.deepEqual(await made.done(started.run), { ok: false, code: 'remote-failed',
        message: '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。',
        fix: 'docker ps --filter label=com.docker.compose.service=caddy' });
      assert.deepEqual(made.calls.add, []);
      assert.equal(caScripts(server).length, 3);
    } finally { await server.close(); }
  }
  // Connecting to an existing HTTPS host: its own project's front; one without a front connects as before, without a CA.
  for (const front of [true, false]) {
    server = await sshServer({ ca: front ? caRoot.pem : false });
    made = installer();
    try {
      stations(server, [['a'.repeat(64), 'https://office.example.com:8443'], ['c'.repeat(64), 'http://lab.example.com:8080']]);
      let id = await session(made.core, server);
      assert.ok((await made.core.hosts(1, id)).ok);
      assert.deepEqual(await made.core.connectExisting(1, id, { container: 'a'.repeat(64), name: '办公室' }), { ok: true, id: 'r-00000000000000aa' });
      assert.equal(made.calls.add[0].ca, front ? ca : undefined);
      if (front) assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8'), `pf-station-${'a'.repeat(24)}\n`);
      id = await session(made.core, server);
      assert.ok((await made.core.hosts(1, id)).ok);
      const reads = caScripts(server).length;
      assert.deepEqual(await made.core.connectExisting(1, id, { container: 'c'.repeat(64), name: '实验室' }), { ok: true, id: 'r-00000000000000aa' });
      assert.equal(made.calls.add[1].ca, undefined);
      assert.equal(caScripts(server).length, reads);
    } finally { await server.close(); }
  }
});

test('fetchHostCa: a saved HTTPS host\'s CA read again over its saved SSH target, then trusted; refusals', async () => {
  const server = await sshServer();
  const office = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://office.example.com:8443' };
  const saved = [office, { id: 'r-00000000000000bb', name: '实验室', origin: 'http://lab.example.com:8080' }];
  const trusted: [string, string][] = [];
  const trustCa: RemoteInstallDeps['trustCa'] = async (id, pem) => { trusted.push([id, pem]); return { ok: true }; };
  const made = installer({ saved: () => saved, trustCa });
  try {
    stations(server, [['a'.repeat(64), office.origin]]);
    // A host installed over SSH has its target saved (an install here); a host added by hand has none.
    const id = await session(made.core, server);
    const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    await made.done(started.run);
    assert.deepEqual(await made.core.targets(), { [office.id]: server.target });
    // The front's CA changed (its data volume made anew): read again, trusted, its fingerprint said.
    writeFileSync(join(server.dir, 'caddy-root'), otherRoot.pem);
    assert.deepEqual(await made.core.fetchHostCa(1, office.id), { ok: true, fingerprint: hostCa(otherRoot.pem)!.fingerprint });
    assert.deepEqual(trusted, [[office.id, hostCa(otherRoot.pem)!.pem]]);
    assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8').trim().split('\n').at(-1), `pf-station-${'a'.repeat(24)}`);
    // Refused: not an id, an unknown host, one without a saved target, an HTTP host, a server without the front.
    assert.equal(code(await made.core.fetchHostCa(1, 'office')), 'invalid');
    assert.equal(code(await made.core.fetchHostCa(1, 'r-00000000000000cc')), 'not-found');
    assert.equal(code(await made.core.fetchHostCa(1, 'r-00000000000000bb')), 'not-found');
    const http = installer({ userData: made.userData, saved: () => [{ ...office, origin: 'http://office.example.com:8080' }], trustCa });
    assert.deepEqual(await http.core.fetchHostCa(1, office.id), { ok: false, code: 'invalid', message: '这台主机用 HTTP 访问，没有 HTTPS 证书。' });
    rmSync(join(server.dir, 'caddy-root'));
    assert.deepEqual(await made.core.fetchHostCa(1, office.id), { ok: false, code: 'remote-failed',
      message: '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。',
      fix: 'docker ps --filter label=com.docker.compose.service=caddy' });
    // The host is no longer on the server at its address.
    writeFileSync(join(server.dir, 'caddy-root'), caRoot.pem);
    stations(server, [['a'.repeat(64), 'https://elsewhere.example.com']]);
    assert.equal(code(await made.core.fetchHostCa(1, office.id)), 'remote-failed');
    assert.equal(trusted.length, 1);
    // Without the main process's trustCa: not offered.
    const old = installer({ userData: made.userData, saved: () => saved });
    assert.equal(code(await old.core.fetchHostCa(1, office.id)), 'not-found');
  } finally { await server.close(); }
});

/** `promise`'s value, or 'stuck' when it takes longer than `ms`. */
function within<T>(ms: number, promise: Promise<T>): Promise<T | 'stuck'> {
  return Promise.race([promise, new Promise<'stuck'>(resolve => setTimeout(resolve, ms, 'stuck').unref())]);
}

const started = (events: RemoteInstallEvent[], run: string) =>
  events.some(event => event.run === run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')));

test('a cancel, then the quit: each waits its own time, so the quit ends within its own wait, not the cancel\'s', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'stubborn' } });
  const { core, events, done } = installer();
  try {
    const id = await session(core, server);
    const run = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(run.ok, true);
    if (!run.ok) return;
    while (!started(events, run.run)) await new Promise(resolve => setTimeout(resolve, 20));
    // ⌘W (or 取消) first: the page's close waits up to 100 s for the Ctrl-C.
    void core.cancel(1, run.run);
    const began = Date.now();
    assert.equal(await within(8000, core.cancelAll(1000).then(() => 'ended')), 'ended');
    assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
    assert.equal(code(await done(run.run)), 'cancelled');
    assert.equal(core.running, false);
    assert.equal(server.execs.filter(exec => exec.script.startsWith('kill -INT')).length, 1);
  } finally { await server.close(); }
});

test('a page that goes away while a request still reads the server starts nothing: cancelled, no run', async () => {
  const server = await sshServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  // The second read is inside the request (found), after the key login.
  const { core, calls } = installer({ installerSource: async () => { if (++reads === 2) await gate; return source; } });
  try {
    const id = await session(core, server);
    const pending = core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    while (reads < 2) await new Promise(resolve => setTimeout(resolve, 20));
    core.closeOwner(1);
    release();
    assert.equal(code(await pending), 'cancelled');
    assert.equal(core.running, false);
    assert.ok(!server.execs.some(exec => exec.script.includes('install-workstation.sh')));
    assert.deepEqual(calls.add, []);
  } finally { await server.close(); }
});

/** Waits until `ready()` holds, polling every 20 ms; false after `ms`. */
async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (ready()) return true;
  return ready();
}

test('closing the dialog abandons its login: close(attempt) drops the connection at once, and no session is left', async () => {
  // A server that takes the TCP connection, reads and never says a word: the login would wait for its ready timeout.
  const sockets = new Set<Socket>();
  const silent = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {}).resume();
  });
  silent.listen(0, '127.0.0.1');
  await new Promise(resolve => silent.once('listening', resolve));
  const target = { host: '127.0.0.1', port: (silent.address() as AddressInfo).port, user: 'root' };
  const { core } = installer({ login: { readyTimeout: 20_000, keepaliveInterval: 0 } });
  try {
    const login = core.connect(1, { ...target, auth: { method: 'key' }, attempt: 'a'.repeat(32) });
    assert.ok(await until(() => sockets.size === 1));
    const began = Date.now();
    // Another page cannot abandon it; the page that started it can.
    await core.close(2, 'a'.repeat(32));
    assert.equal(await within(300, login), 'stuck');
    await core.close(1, 'a'.repeat(32));
    assert.equal(code(await within(2000, login) as object), 'cancelled');
    assert.ok(Date.now() - began < 2000, `${Date.now() - began} ms`);
    assert.ok(await until(() => sockets.size === 0), 'the server still has the connection');
    // A page that goes away abandons its logins too.
    const again = core.connect(1, { ...target, auth: { method: 'key' }, attempt: 'b'.repeat(32) });
    assert.ok(await until(() => sockets.size === 1));
    core.closeOwner(1);
    assert.equal(code(await within(2000, again) as object), 'cancelled');
    assert.ok(await until(() => sockets.size === 0));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => silent.close(resolve));
  }
});

test('closing the dialog during the precheck drops its SSH connection at once: cancelled, the session gone', async () => {
  // dockerd hangs: without the close the precheck would wait for reportWait.
  const server = await sshServer({ env: { FAKE_DOCKER_HANG: '1' } });
  const { core } = installer({ reportWait: 30_000 });
  try {
    const id = await session(core, server);
    const precheck = core.precheck(1, id, plan);
    assert.ok(await until(() => server.execs.length > 0 && server.open > 0));
    const began = Date.now();
    await core.close(1, id);
    assert.equal(code(await within(3000, precheck) as object), 'cancelled');
    assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
    assert.ok(await until(() => server.open === 0), 'the server still has the connection');
    assert.equal(code(await core.precheck(1, id, plan)), 'not-found');
  } finally { await server.close(); }
});

test('a report the server never finishes (a hung dockerd) ends as a timeout and frees the session', async () => {
  const server = await sshServer({ env: { FAKE_DOCKER_HANG: '1' } });
  const { core } = installer({ reportWait: 500 });
  try {
    const id = await session(core, server);
    const hosts = await within(8000, core.hosts(1, id));
    assert.equal(code(hosts as object), 'timeout');
    // Not busy any more: the next request runs (and meets the same hung Docker).
    assert.equal(code(await within(8000, core.precheck(1, id, plan)) as object), 'timeout');
  } finally { await server.close(); }
});

test('an install without the app\'s own installer source says so, not that the form is wrong', async () => {
  const server = await sshServer();
  const { core } = installer({ installerSource: async () => null });
  try {
    const id = await session(core, server);
    assert.deepEqual(await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } }),
      { ok: false, code: 'remote-failed', message: '读不到本应用自带的安装包信息，请重试；仍失败时重新安装 Mac 应用。' });
  } finally { await server.close(); }
});

// ---- Image upgrade jobs (IMGUPD2): one per host, owned by the main process, not by the page ----

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const office = { id: 'r-00000000000000ab', name: '办公室', origin: 'https://office.example.com:8443' };

/** A station container on the fake server, for `origin`, with the data directory `data`. */
function stationOn(server: Server, container: string, { origin = office.origin, data = '/srv/pf data', tag = 'polyforge-base:0.3.0-dev.20' } = {}) {
  const image = `sha256:${'1'.repeat(64)}`;
  const line = [container, `pf-station-${container.slice(0, 24)}`, `${data}/.pf-station`, image, 'running', 'healthy',
    [{ Type: 'bind', Source: `${data}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: '/srv/ws', Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`]
    .map(field => JSON.stringify(field)).join('\t');
  writeFileSync(join(server.dir, 'ids'), `${container}\n`);
  writeFileSync(join(server.dir, 'hosts'), `${line}\n`);
  writeFileSync(join(server.dir, 'images'), `${image}\n`);
  writeFileSync(join(server.dir, 'tags'), `${JSON.stringify(image)}\t${JSON.stringify([tag])}\n`);
  writeFileSync(join(server.dir, 'station-key'), 'station key ✓');
}

/** An installer whose saved hosts hold `office` with the server as its SSH target (trusted, the app key authorized). */
async function jobInstaller(server: Server, overrides: Partial<RemoteInstallDeps> = {}) {
  const notes: [string, ImageUpgradeJob | null][] = [];
  const waiters: (() => void)[] = [];
  const made = installer({
    saved: () => [office],
    notifyImageUpgrade: (host, job) => { notes.push([host, job]); for (const wake of waiters.splice(0)) wake(); },
    ...overrides,
  });
  await session(made.core, server);
  await new SshStore(made.userData).saveTarget(office.id, server.target);
  /** The host's job once it has ended. */
  const ended = async (host = office.id) => {
    for (;;) {
      const job = made.core.imageUpgradeJob(host);
      if (job?.result) return job;
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { ...made, notes, ended };
}

test('image upgrade job: the newest installer checked by sha256, --upgrade on the host\'s data directory, the key from its container; exit 0, 10 and failures', async () => {
  const container = 'a'.repeat(64);
  const latest = { ...source, version: 'v0.3.0-dev.27' };
  const cases: [Record<string, string>, (result: any) => void][] = [
    [{}, result => assert.deepEqual(result, { ok: true, version: '0.3.0-dev.27' })],
    // Exit 10: the host runs its previous image again; the installer's lines come along to copy.
    [{ FAKE_INSTALL: 'rollback' }, result => {
      assert.deepEqual([result.ok, result.code, result.message], [false, 'rolled-back', '新镜像没起来，已回到上一镜像，数据无损。']);
      assert.match(result.detail, /did not start \(health-timeout\); the host runs the previous image/);
      assert.ok(!result.detail.includes('station key'));
    }],
    [{ FAKE_INSTALL: 'rollback-quiet' }, result => assert.deepEqual([result.code, result.message], ['rolled-back', '新镜像没起来，已回到上一镜像，数据无损。'])],
    [{ FAKE_INSTALL: 'pull' }, result => {
      assert.deepEqual([result.code, result.message], ['install-failed',
        '镜像下载失败：检查服务器能否访问 dl.polyforge.silgrid.ai（代理设 https_proxy）；重试会续传。']);
      assert.match(result.detail, /downloading the host image failed \(http-403\)/);
    }],
    [{ FAKE_DOWNLOAD_FAIL: '1' }, result => {
      assert.deepEqual([result.code, result.message], ['install-failed',
        '服务器连不上下载站 dl.example.com，请检查代理和防火墙后重新检查（代理设 https_proxy）。']);
      assert.match(result.detail, /404/);
    }],
  ];
  for (const [env, check] of cases) {
    const server = await sshServer({ env });
    stationOn(server, container);
    const { core, events, notes, ended } = await jobInstaller(server, { latestInstallerSource: async () => latest });
    try {
      const started = await core.startImageUpgrade(office.id);
      assert.equal(started.ok, true, JSON.stringify(started));
      if (!started.ok) continue;
      assert.deepEqual([started.attached, started.job.host, started.job.phase], [false, office.id, 'connect']);
      const job = await ended();
      check(job.result);
      assert.equal(job.version, '0.3.0-dev.27');
      // The job's notices go to every page; the page events (RemoteInstallEvent) carry none of it.
      assert.deepEqual(events, []);
      assert.ok(!JSON.stringify(notes).includes('station key'));
      assert.equal(core.running, false);
      if (env.FAKE_DOWNLOAD_FAIL) continue;
      assert.deepEqual([...new Set(notes.map(([, note]) => note?.phase))], ['connect', 'download', 'install']);
      assert.ok(job.lines.some(line => line.includes('Downloading the host image')));
      const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
      // The installer's arguments: --upgrade on the data directory the host's mount names (quoted), the key on stdin
      // only after the install marker, the download checked against the envelope's sha256 first.
      assert.deepEqual(readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n'),
        ['--upgrade', '--data-dir', '/srv/pf data', '--key-stdin']);
      assert.deepEqual(run.stdin.map(chunk => [chunk.text, chunk.afterInstall]), [['station key ✓\n', true]]);
      assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), 'station key ✓');
      assert.ok(run.script.includes(`printf '%s  %s\\n' ${latest.sha256} "$dir/installer.tar.gz" | sha256sum -c --quiet`));
      // The outcome stays until dismissed.
      assert.deepEqual(core.imageUpgradeJob(office.id), job);
      assert.equal(core.dismissImageUpgrade(office.id), true);
      assert.equal(core.imageUpgradeJob(office.id), null);
      assert.deepEqual(notes.at(-1), [office.id, null]);
    } finally { await server.close(); }
  }
});

test('image upgrade job: forward only — a host already at or past the channel\'s newest is refused before anything runs', async () => {
  const container = 'a'.repeat(64);
  const latest = { ...source, version: 'v0.3.0-rc.4' };
  for (const tag of ['polyforge-base:0.3.0-rc.4', 'polyforge-base:0.3.0-rc.5.dev.1', 'polyforge-base:0.3.0']) {
    const server = await sshServer({});
    stationOn(server, container, { tag });
    const { core, ended } = await jobInstaller(server, { latestInstallerSource: async () => latest });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.deepEqual([job.result?.ok, job.result && !job.result.ok && job.result.message], [false,
        `更新频道最新的是 v0.3.0-rc.4，不比此主机的 v${tag.split(':')[1]} 新；等频道发布更新的版本再升级。`], tag);
      assert.ok(!server.execs.some(exec => exec.script.includes('install-workstation.sh')), tag);
    } finally { await server.close(); }
  }
});

test('image upgrade job: an HTTP host the installer moved to HTTPS is followed: the front\'s CA read over SSH, the saved host moved to the new address', async () => {
  const container = 'a'.repeat(64);
  const http = { ...office, origin: 'http://office.example.com:8080' };
  const moved = 'https://office.example.com:8080';
  const project = `pf-station-${'a'.repeat(24)}`;
  // Moved, with exit 0 and with exit 10 (the previous image again, still on HTTPS): the saved host follows.
  for (const install of ['move', 'move-rollback']) {
    const server = await sshServer({ env: { FAKE_INSTALL: install } });
    stationOn(server, container, { origin: http.origin });
    const { core, calls, notes, ended } = await jobInstaller(server, { saved: () => [http] });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok ? 'ok' : (job.result as { code: string }).code, install === 'move' ? 'ok' : 'rolled-back');
      assert.deepEqual(job.moved, { origin: moved });
      assert.deepEqual(calls.update, [[office.id, { origin: moved, ca }, { open: false }]]);
      assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8').trim(), project);
      // The page hears of the move before the outcome.
      const movedAt = notes.findIndex(([, note]) => note?.moved && !note.result);
      assert.ok(movedAt >= 0 && movedAt < notes.findIndex(([, note]) => note?.result), JSON.stringify(notes.map(([, note]) => note && [note.moved, note.result?.ok])));
    } finally { await server.close(); }
  }
  // Moved, but the front's CA cannot be read, or the main process refuses the new address: the job says why.
  for (const [options, overrides, error] of [
    [{ ca: false as const }, {}, '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。'],
    [{}, { updateHost: async () => ({ ok: false as const, code: 'unreachable' as const, message: '办公室 当前离线。' }) }, '办公室 当前离线。'],
  ] as const) {
    const server = await sshServer({ env: { FAKE_INSTALL: 'move' }, ...options });
    stationOn(server, container, { origin: http.origin });
    const { core, calls, ended } = await jobInstaller(server, { saved: () => [http], ...overrides });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok, true);
      assert.deepEqual(job.moved, { origin: moved, error });
      if (!('updateHost' in overrides)) assert.deepEqual(calls.update, []);
    } finally { await server.close(); }
  }
  // Not moved (a loopback HTTP install stays HTTP), and an HTTPS host: nothing followed.
  for (const saved of [http, office]) {
    const server = await sshServer();
    stationOn(server, container, { origin: saved.origin });
    const { core, calls, ended } = await jobInstaller(server, { saved: () => [saved] });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok, true);
      assert.equal(job.moved, undefined);
      assert.deepEqual(calls.update, []);
      assert.ok(!existsSync(join(server.dir, 'caddy-projects')));
    } finally { await server.close(); }
  }
});

test('a saved HTTP host the installer moved to HTTPS: the SSH login lists it as saved, and connecting moves it with its CA (no new host)', async () => {
  const server = await sshServer();
  const http = { id: 'r-00000000000000aa', name: '办公室', origin: 'http://office.example.com:8080' };
  const made = installer({ saved: () => [http] });
  try {
    stations(server, [['a'.repeat(64), 'https://office.example.com:8080'], ['c'.repeat(64), 'https://office.example.com:9443']]);
    const id = await session(made.core, server);
    const found = await made.core.hosts(1, id);
    assert.ok(found.ok);
    assert.deepEqual(found.hosts.map(host => [host.origin, host.savedId]), [
      ['https://office.example.com:8080', http.id], ['https://office.example.com:9443', undefined]]);
    assert.deepEqual(await made.core.connectExisting(1, id, { container: 'a'.repeat(64), name: '' }), { ok: true, id: http.id });
    assert.deepEqual(made.calls.add, []);
    assert.deepEqual(made.calls.update, [[http.id, { key: 'station key ✓', origin: 'https://office.example.com:8080', ca }, { open: true }]]);
    assert.deepEqual(await made.core.targets(), { [http.id]: server.target });
  } finally { await server.close(); }
});

test('image upgrade job: the page that started it closing or reloading leaves it running; a second start attaches; one installer run', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'hang' } });
  stationOn(server, 'a'.repeat(64));
  const { core, ended } = await jobInstaller(server);
  try {
    const first = await core.startImageUpgrade(office.id);
    assert.equal(first.ok && first.attached, false);
    // A second click before the run is up, and another once it runs: both attach.
    const early = await core.startImageUpgrade(office.id);
    assert.equal(early.ok && early.attached, true);
    for (let tries = 0; core.imageUpgradeJob(office.id)?.phase !== 'install'; tries++) {
      assert.ok(tries < 200, 'the run never reached the installer');
      await delay(50);
    }
    // Settings closed, the window reloaded: the page's sessions and runs end, the job does not.
    core.closeOwner(1);
    await delay(300);
    assert.equal(core.imageUpgradeJob(office.id)?.result, undefined);
    assert.equal(core.running, true);
    const again = await core.startImageUpgrade(office.id);
    assert.ok(again.ok && again.attached && again.job.phase === 'install');
    assert.equal(server.execs.filter(exec => exec.script.includes('install-workstation.sh')).length, 1);
    // A running job is not dismissed.
    assert.equal(core.dismissImageUpgrade(office.id), false);
    // The app quits: Ctrl-C, and the job ends as cancelled.
    await core.cancelAll(5000);
    assert.equal((await ended()).result?.ok, false);
  } finally { await server.close(); }
});

test('image upgrade job refusals: an unknown host, no SSH target, no installer on the channel, an unreadable channel, the host not on the server, a mismatched sha256', async () => {
  const server = await sshServer();
  writeFileSync(join(server.dir, 'ids'), '');
  let latest: () => Promise<typeof source | null> = async () => null;
  const { core, ended, userData } = await jobInstaller(server, { latestInstallerSource: () => latest() });
  const outcome = async () => {
    const started = await core.startImageUpgrade(office.id);
    assert.equal(started.ok, true, JSON.stringify(started));
    const job = await ended();
    assert.equal(core.dismissImageUpgrade(office.id), true);
    return job.result as { ok: boolean; code?: string; message?: string; detail?: string };
  };
  try {
    assert.equal(code(await core.startImageUpgrade('nope')), 'invalid');
    assert.equal(code(await core.startImageUpgrade('r-00000000000000cd')), 'not-found');
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '更新频道暂时没有可用的安装包，请稍后再检查。' });
    latest = async () => { throw new Error('signature'); };
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。' });
    latest = async () => source;
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '找不到这个主机，它可能已被移除。' });
    // The downloaded package does not match the envelope's sha256: the installer never runs.
    stationOn(server, 'c'.repeat(64), { data: '/srv/d' });
    latest = async () => ({ ...source, sha256: '0'.repeat(64) });
    const result = await outcome();
    assert.deepEqual([result.ok, result.code, result.message], [false, 'install-failed',
      '安装包校验不符，已停止，主机未改动。请稍后重试。']);
    assert.match(result.detail ?? '', /FAILED/);
    assert.ok(!existsSync(join(server.dir, 'installer-args')));
    // No SSH target saved for the host (added by hand).
    await new SshStore(userData).forgetTarget(office.id);
    assert.equal(code(await core.startImageUpgrade(office.id)), 'not-found');
  } finally { await server.close(); }
});

test('a shared AIHub\'s SSH login (polyforge#302): a session\'s target saved by AIHub address, then 「检查」 over it with the app key', async () => {
  const server = await sshServer();
  const asked: string[] = [];
  const latest = {
    version: '0.3.0-rc.1', arch: 'amd64' as const, imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}`,
    archive: { url: 'https://dl.example.com/channels/dev/aihub/amd64/polyforge-aihub-0.3.0-rc.1-amd64.tar.zst', file: 'polyforge-aihub-0.3.0-rc.1-amd64.tar.zst', sha256: 'c'.repeat(64), size: 1 },
    deploy: { url: 'https://dl.example.com/channels/dev/aihub/amd64/polyforge-aihub-deploy-0.3.0-rc.1.tar.gz', file: 'polyforge-aihub-deploy-0.3.0-rc.1.tar.gz', sha256: 'd'.repeat(64), size: 1 },
  };
  const made = installer({ aihubSource: async arch => { asked.push(arch); return latest; } });
  try {
    const hub = 'https://Hub.Example.com/';
    // Nothing saved: no login is tried.
    assert.equal(code(await made.core.checkAihubUpgrade(hub)), 'not-found');
    assert.equal(server.execs.length, 0);
    const id = await session(made.core, server);
    // Only the page that opened the session saves its target; an address that is not an AIHub's root is refused.
    assert.equal(code(await made.core.saveAihubTarget(2, id, hub)), 'not-found');
    assert.equal(code(await made.core.saveAihubTarget(1, id, 'https://hub.example.com/api')), 'invalid');
    assert.equal(code(await made.core.saveAihubTarget(1, 'nope', hub)), 'not-found');
    assert.deepEqual(await made.core.saveAihubTarget(1, id, hub), { ok: true, target: server.target });
    assert.deepEqual(await made.core.aihubTargets(), { 'https://hub.example.com': server.target });
    assert.deepEqual(await made.core.targets(), {}, 'a host\'s targets stay apart');
    const check = await made.core.checkAihubUpgrade('https://hub.example.com');
    assert.ok(check.ok && check.arch === 'amd64' && check.latest?.version === '0.3.0-rc.1', JSON.stringify(check));
    assert.deepEqual(asked, ['amd64']);
    assert.ok(server.execs.at(-1)!.script.includes('Config.Entrypoint'), 'the check script ran on the server');
    assert.equal(made.core.aihubUpgradeJob(hub), null);
    await made.core.forgetAihubTarget('https://hub.example.com:443');
    assert.deepEqual(await made.core.aihubTargets(), {});
    assert.equal(code(await made.core.startAihubUpgrade(hub, { kind: 'drill', version: '0.3.0-rc.1' })), 'not-found');
  } finally { await server.close(); }
});
