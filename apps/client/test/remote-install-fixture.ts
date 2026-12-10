// The fake SSH host of the remote-install tests (main/remote-install.ts) against ssh2's own Server on 127.0.0.1. Each
// exec runs the real script in /bin/sh (its own process group, as sshd starts it), with stand-ins for docker, curl,
// systemctl, id, uname and the installer, and the server's paths (/root/.ssh, /etc/docker, /etc/os-release, …) moved
// into a temporary directory. Imported by each remote-install-*.test.ts, which node runs in a process of its own.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// @ts-expect-error -- ssh2 ships no type declarations.
import ssh2 from 'ssh2';
import type { ImageUpgradeJob, RemoteInstallEvent } from '../src/shared/client-app-bridge.ts';
import { RemoteInstaller } from '../src/main/remote-install.ts';
import type { RemoteInstallDeps } from '../src/main/remote-install.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { newEd25519Key, SshStore } from '../src/main/ssh-identity.ts';
import { hostCa } from '../src/main/host-trust.ts';
import { root as caRoot } from './host-trust-certs.ts';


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
export const code = (result: object) => (result as { code?: string }).code;
export const hostKey = () => newEd25519Key('host');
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

export async function sshServer(options: ServerOptions = {}) {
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

export type Server = Awaited<ReturnType<typeof sshServer>>;

test.after(() => {
  for (const child of children) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
});

export const source = {
  url: 'https://dl.example.com/channels/dev/installer/installer.tar.gz', version: 'v0.3.0-dev.21',
  sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'), size: statSync(tarball).size,
};
export const plan = { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '~/polyforge/data', workspaceDir: '~/polyforge/workspace' } as const;
/** The servers' internal CA as hostCa saves it. */
export const ca = hostCa(caRoot.pem)!.pem;

export function installer(overrides: Partial<RemoteInstallDeps> = {}) {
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
export async function session(core: RemoteInstaller, server: Server, owner = 1) {
  const identity = await core.identity();
  mkdirSync(join(server.authorized, '..'), { recursive: true });
  writeFileSync(server.authorized, `${identity.publicKey}\n`);
  const result = await core.connect(owner, { ...server.target, auth: { method: 'key' }, trust: fingerprint(server.blob) });
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { session: string }).session;
}

/** One station as the fake docker inspect reports it (the existing hosts' report line). */
function station(id: string, origin: string) {
  const image = `sha256:${'1'.repeat(64)}`;
  return [id, `pf-station-${id.slice(0, 24)}`, `/root/${id[0]}/.pf-station`, image, 'running', 'healthy',
    [{ Type: 'bind', Source: `/root/${id[0]}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: `/root/${id[0]}-ws`, Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`].map(field => JSON.stringify(field)).join('\t');
}
/** The server lists these stations (ids and origins). */
export function stations(server: Server, list: [string, string][]) {
  const image = `sha256:${'1'.repeat(64)}`;
  writeFileSync(join(server.dir, 'ids'), `${list.map(([id]) => id).join('\n')}\n`);
  writeFileSync(join(server.dir, 'hosts'), `${list.map(([id, origin]) => station(id, origin)).join('\n')}\n`);
  writeFileSync(join(server.dir, 'images'), `${image}\n`);
  writeFileSync(join(server.dir, 'tags'), `${JSON.stringify(image)}\t${JSON.stringify(['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.21'])}\n`);
  writeFileSync(join(server.dir, 'station-key'), 'station key ✓');
}

/** `promise`'s value, or 'stuck' when it takes longer than `ms`. */
export function within<T>(ms: number, promise: Promise<T>): Promise<T | 'stuck'> {
  return Promise.race([promise, new Promise<'stuck'>(resolve => setTimeout(resolve, ms, 'stuck').unref())]);
}

export const started = (events: RemoteInstallEvent[], run: string) =>
  events.some(event => event.run === run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')));

/** Waits until `ready()` holds, polling every 20 ms; false after `ms`. */
export async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (ready()) return true;
  return ready();
}


export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export const office = { id: 'r-00000000000000ab', name: '办公室', origin: 'https://office.example.com:8443' };

/** A station container on the fake server, for `origin`, with the data directory `data`. */
export function stationOn(server: Server, container: string, { origin = office.origin, data = '/srv/pf data', tag = 'polyforge-base:0.3.0-dev.20' } = {}) {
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
export async function jobInstaller(server: Server, overrides: Partial<RemoteInstallDeps> = {}) {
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
