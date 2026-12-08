// The data migration's test bench (migrations.test.ts): the source machine is this machine, reached through a fake
// ssh that runs the remote command locally in a sandbox HOME, under switches the test flips (down, deny, cut, stall,
// throttle, a password); a fake docker whose containers share this file system; a real ssh-keygen. The route runs on
// a plain HTTP server with the station's login check left out, as the other route tests do.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { HttpError, json } from '../http.ts';
import { createMigrations } from '../migrations.ts';
import type { MigrationsOptions } from '../migrations.ts';
import type { Session } from '../store.ts';

export type Body = Record<string, any>;
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A tar member header (ustar, mode 0644). */
function header(name: string, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
  block.fill(' ', 148, 156);
  block.write('0', 156);
  block.write('ustar\0', 257);
  block.write('00', 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** An export package: manifest.json first, then `size` random bytes, gzipped; its .sha256 beside it unless `sidecar: false`. */
export function writePackage(dir: string, { size = 512 * 1024, name = 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz', sidecar = true as boolean | string, format = 'pf-v02-export/1', test = undefined as unknown } = {}) {
  mkdirSync(dir, { recursive: true });
  const manifest = Buffer.from(JSON.stringify({ format, exportId: 'e1', createdAt: '2026-12-04T01:02:03Z',
    source: { environment: 'v0.2-workstation', workspace: '/workspace/demo' }, totals: { entries: 1, bytes: size }, entries: [{ path: 'files/a', size }],
    ...(test !== undefined && { test }) }));
  const payload = randomBytes(size);
  const pad = (n: number) => Buffer.alloc((512 - n % 512) % 512);
  const bytes = gzipSync(Buffer.concat([header('manifest.json', manifest.length), manifest, pad(manifest.length),
    header('files/a', size), payload, pad(size), Buffer.alloc(1024)]), { level: 1 });
  const path = join(dir, name);
  // The .sha256 first, then the package by rename: a reader never sees a half-written package.
  if (sidecar) writeFileSync(`${path}.sha256`, `${typeof sidecar === 'string' ? sidecar : sha(bytes)}  ${name}\n`);
  writeFileSync(`${path}.tmp`, bytes);
  renameSync(`${path}.tmp`, path);
  return { path, bytes, digest: sha(bytes), name };
}

const fakeSsh = (ctl: string) => `#!/bin/sh
# fake ssh: the remote command runs here, in the sandbox HOME, unless a switch in the control directory says otherwise.
CTL='${ctl}'
key=
while [ $# -gt 0 ]; do
  case "$1" in
    -i) key=$2; shift 2;;
    -F|-o|-p|-l) shift 2;;
    --) shift; break;;
    -*) shift;;
    *) break;;
  esac
done
host=$1; shift
cmd="$*"
printf '%s\\n' "$cmd" >> "$CTL/log"
[ -e "$CTL/down" ] && { echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; }
[ -e "$CTL/hostkey" ] && { echo "Host key verification failed." >&2; exit 255; }
if [ -n "$SSH_ASKPASS" ]; then
  pw=$("$SSH_ASKPASS")
  [ "$pw" = "$(cat "$CTL/password" 2>/dev/null)" ] || { echo "Permission denied, please try again." >&2; exit 255; }
else
  pub=$(cut -d' ' -f2 "$key.pub" 2>/dev/null)
  if [ -z "$pub" ] || ! grep -qF "$pub" "$CTL/home/.ssh/authorized_keys" 2>/dev/null; then echo "user@$host: Permission denied (publickey)." >&2; exit 255; fi
fi
# docker-off-path: the login's PATH has no docker, as sshd's PATH lacks the ~/.local/bin a v0.3 host's container engine
# puts docker in. A directory of this machine's holding one gives way to a copy of it without docker, built once
# (renamed into place whole, so a concurrent login never sees half of it): it may be /usr/bin, with sh in it.
if [ -e "$CTL/docker-off-path" ]; then
  p=; IFS=:
  for d in $PATH; do
    if [ -x "$d/docker" ]; then
      m="$CTL/off-path$(printf %s "$d" | tr / _)"
      if [ ! -d "$m" ]; then t="$m.$$"; mkdir "$t" && ln -s "$d"/* "$t"/ && rm -f "$t/docker" && mv -T "$t" "$m" 2>/dev/null || rm -rf "$t"; fi
      d=$m
    fi
    p=$p\${p:+:}$d
  done
  unset IFS; PATH=$p
fi
export HOME="$CTL/home" PATH="$CTL/bin:$PATH" CTL
unset PI_CODING_AGENT_DIR
case "$cmd" in
  *"tail -c"*) if [ -e "$CTL/throttle" ]; then sh -c "$cmd" | "$CTL/bin/throttle" --tie; exit $?; fi;;
esac
exec sh -c "$cmd"
`;

// Copies stdin to stdout 64 KiB at a time, sleeping between chunks; `cut` ends it like a dropped link, `stall` stops output.
// With --tie (the fake ssh's stream) it ends with its parent, as a stream ends with its ssh; without (docker cp) it does not.
const throttle = (ctl: string) => `#!/usr/bin/perl
my $ctl = '${ctl}';
my $parent = getppid();
my $tie = grep { $_ eq '--tie' } @ARGV;
open(my $t, '<', "$ctl/throttle"); my $ms = <$t> + 0; close($t);
$| = 1;
while (read(STDIN, my $b, 65536)) {
  if (-e "$ctl/cut") { print STDERR "client_loop: send disconnect: Connection reset\\n"; exit 255; }
  while (-e "$ctl/stall") { exit 255 if $tie && getppid() != $parent; select(undef, undef, undef, 0.05); }
  exit 255 if $tie && getppid() != $parent;
  print $b; select(undef, undef, undef, $ms / 1000);
}
`;

const fakeDocker = (ctl: string) => `#!/bin/sh
# fake docker: containers are directories of switches under $CTL/containers; their files are this machine's.
CTL='${ctl}'
printf '%s\\n' "$*" >> "$CTL/docker.log"
[ -e "$CTL/docker-denied" ] && { echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1; }
running() { [ "$(cat "$CTL/containers/$1/running" 2>/dev/null || echo true)" = true ]; }
case "$1" in
  ps) cat "$CTL/ps.txt" 2>/dev/null; true;;
  info) cat "$CTL/secopt" 2>/dev/null || echo '["name=seccomp,profile=builtin"]';;
  inspect)
    shift; fmt=; [ "$1" = -f ] && { fmt=$2; shift 2; }; id=$1
    [ -d "$CTL/containers/$id" ] || { echo "Error: No such object: $id" >&2; exit 1; }
    case "$fmt" in
      *State.Running*) running "$id" && echo true || echo false;;
      *.Mounts*) cat "$CTL/containers/$id/mounts" 2>/dev/null;;
      *Config.Env*) cat "$CTL/containers/$id/env" 2>/dev/null;;
      *) echo "$id";;
    esac;;
  exec) shift; [ "$1" = -i ] && shift; c=$1; shift; [ -d "$CTL/containers/$c" ] || { echo "Error: No such container: $c" >&2; exit 1; }
    running "$c" || { echo "Error response from daemon: container $c is not running" >&2; exit 1; }
    exec "$@";;
  cp) src=$2; dst=$3; path=\${src#*:}
    [ -e "$path" ] || { echo "Error: Could not find the file $path in container" >&2; exit 1; }
    if [ "$dst" = - ]; then exec tar -cf - -C "$(dirname "$path")" "$(basename "$path")"; fi
    if [ -e "$CTL/slowcp" ]; then case "$dst" in */) dst="$dst$(basename "$path")";; esac; exec "$CTL/bin/throttle" < "$path" > "$dst" 2>/dev/null; fi
    exec cp -- "$path" "$dst";;
esac
`;

const fakeId = (ctl: string) => `#!/bin/sh
[ "$1" = -u ] && [ -e '${ctl}/uid' ] && { cat '${ctl}/uid'; exit 0; }
exec /usr/bin/id "$@"
`;

export type Setup = Awaited<ReturnType<typeof setup>>;

export async function setup(t: TestContext, overrides: Partial<MigrationsOptions> & { harness?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-migx-')));
  const work = join(root, 'work');
  const ws = join(work, 'alpha');
  const state = join(root, 'state');
  const ctl = join(root, 'ctl');
  const home = join(ctl, 'home');
  const bin = join(ctl, 'bin');
  for (const dir of [ws, state, join(home, '.ssh'), bin, join(ctl, 'containers')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (name: string, body: string) => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  write('ssh', fakeSsh(ctl));
  write('throttle', throttle(ctl));
  write('docker', fakeDocker(ctl));
  write('id', fakeId(ctl));
  // No passwordless sudo for the bench's logins: this machine's own (a CI runner's, as root) would answer for them.
  write('sudo', '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n');
  // find with /workspace, /root and /home as directories of the bench, so a package search never reads this machine's
  // own (the container's and the machine's search roots, as given); every call is logged to $CTL/find.log.
  const realFind = execFileSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).trim();
  write('find', `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CTL/find.log"\nfor a; do shift; case "$a" in /workspace|/root|/home) set -- "$@" "$CTL/fs$a";; *) set -- "$@" "$a";; esac; done\nexec ${realFind} "$@"\n`);
  const hostKey = join(ctl, 'hostkey_ed25519');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', hostKey]);
  const hostPub = readFileSync(`${hostKey}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  write('ssh-keyscan', `#!/bin/sh\n[ -e '${ctl}/down' ] && exit 1\nfor a; do h=$a; done\necho "$h ${hostPub}"\n`);
  writeFileSync(join(ctl, 'password'), 'right horse');
  const flag = (name: string, on = true, body = '') => on ? writeFileSync(join(ctl, name), body) : rm(join(ctl, name), { force: true });
  const sessions: { session: Session; prompts: string[] }[] = [];
  const options: MigrationsOptions = {
    state,
    station: { host: '0.0.0.0', port: 30141, origin: new URL('http://127.0.0.1:4615') },
    workspaces: { registered: () => [{ path: ws, name: 'alpha' }], disabledAt: () => false, scope: { pairs: async () => [] } },
    store: {
      create(harness, cwd) {
        const session: Session = { id: `s${sessions.length + 1}`, harness, cwd, createdAt: Date.now(), inFlight: false };
        sessions.push({ session, prompts: [] });
        return session;
      },
      update(session, patch) { Object.assign(session, patch); },
    },
    available: async harness => overrides.harness !== false && harness === 'pi',
    initialOptions: () => undefined,
    prompt: (session, text) => { sessions.find(row => row.session === session)!.prompts.push(text); },
    tools: { ssh: join(bin, 'ssh'), sshKeygen: 'ssh-keygen', sshKeyscan: join(bin, 'ssh-keyscan') },
    hostName: 'newhost',
    bootId: () => 'boot-b',
    selfContainer: () => undefined,
    timings: { backoff: [50, 100, 200], watchdog: 1500, tick: 50, pumpIdle: 400, keySweep: 3600_000 },
    ...overrides,
  };
  let migrations = createMigrations(options);
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://station.test');
    void migrations.handle(req, res, url, { token: 't', verify: () => {}, origin: new URL('http://station.test') })
      .then(done => { if (!done) json(res, 404, { error: 'Not found.' }); })
      .catch(error => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
        else json(res, 500, { error: String(error) });
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // Transfers stop before their files go.
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await migrations.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() as Body : { bytes: Buffer.from(await response.arrayBuffer()) } as Body };
  };
  const ok = async (method: string, path: string, body?: unknown) => {
    const answer = await call(method, path, body);
    assert.equal(answer.status, 200, `${method} ${path}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  /** Polls the job until `done` holds (at most `ms`). */
  const until = async (id: string, done: (job: Body) => boolean, ms = 20_000) => {
    let job: Body = {};
    for (const end = Date.now() + ms; Date.now() < end;) {
      job = (await ok('GET', `/api/migrations/${id}`)).job;
      if (done(job)) return job;
      await delay(25);
    }
    assert.fail(`job ${id} never reached the expected state: ${JSON.stringify(job)}`);
  };
  const sshSource = (extra: Body = {}) => ({ kind: 'ssh', host: 'oldbox', port: 22, user: 'root', label: 'oldbox', ...extra });
  /** A logged-in ssh job (one-time password), ready to pick a package. */
  const ready = async (extra: Body = {}) => {
    const { job } = await ok('POST', '/api/migrations', { workspace: ws, source: sshSource(extra) });
    return (await ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'right horse', confirmHostKey: true })).job;
  };
  const authorized = () => existsSync(join(home, '.ssh', 'authorized_keys')) ? readFileSync(join(home, '.ssh', 'authorized_keys'), 'utf8') : '';
  const log = () => existsSync(join(ctl, 'log')) ? readFileSync(join(ctl, 'log'), 'utf8') : '';
  /** A container of the fake docker: `running`, its mounts and environment lines as docker inspect prints them. */
  const container = (id: string, { running = true, mounts = '', env = '' } = {}) => {
    const dir = join(ctl, 'containers', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'running'), running ? 'true' : 'false');
    writeFileSync(join(dir, 'mounts'), mounts);
    writeFileSync(join(dir, 'env'), env);
  };
  /** Restarts the service on the same state (the old instance closed first, as a station restart does). */
  const restart = async (more: Partial<MigrationsOptions> = {}, between?: () => void) => {
    await migrations.close();
    between?.();
    migrations = createMigrations({ ...options, ...more });
  };
  const stateOf = (id: string) => JSON.parse(readFileSync(join(state, 'migrations', id, 'job.json'), 'utf8'));
  const part = (id: string) => join(ws, 'v02-import', `.part-${id}`);
  const size = (path: string) => { try { return statSync(path).size; } catch { return -1; } };
  return { root, work, ws, state, ctl, home, bin, options, sessions, call, ok, until, ready, sshSource, authorized, log, container, flag,
    restart, stateOf, part, size, get migrations() { return migrations; } };
}
