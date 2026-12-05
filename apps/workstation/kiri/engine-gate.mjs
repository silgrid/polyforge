// The engine gate (polyforge#286 dev.31): Kiri's engine (`kiri daemon`) runs as root, everything else in the host
// container as the station user (enter-station.sh drops root before boot-station.sh, stage 0 again at every start). As
// root, before it drops root, enter-station.sh starts this gate in its own session when the container is privileged
// and PF_STATION_USER is set (0:0 included); nothing else starts it. It only runs the engine the station installed on
// the state volume (Settings › 开发环境, service/container-engine-install.ts), for the launcher, which supervises it
// (launcher/container-engine.mjs: the switch, restarts with backoff, the stop with every Bundle switch).
//
// One socket, <root>/run/polyforge/engine.sock, the station user's, 0600. Reachable by every process of that user:
// stage 1, the station, a terminal and a step agent alike (a step agent may run the installed engine through it; the
// engine's own socket is meant for them anyway). One connection is one run of the engine. The connection's one
// request, its first line, is {"run":"<version>"} with a version of three numbers (nothing else is read from it):
// the gate runs <state>/containers/bin/<version>/kiri as root — both it and kiri-init next to it regular files whose
// real path is that very path, no symbolic link anywhere below <state> — with fixed arguments (`daemon`) and a fixed
// environment (below), never a caller's argument, path or environment; one engine at a time. It answers JSON lines:
// {"started":<pid>}, then the engine's output as {"out":"…"}, then {"exit":{"code","signal"}} and the end; or one
// {"error":"<code>"} instead (request-invalid, engine-busy, engine-not-installed, engine-data-invalid,
// engine-start-failed). The engine stops when its connection ends: SIGTERM, then SIGKILL of its process group after
// stopMs (Kiri stops its containers within about 132 s on SIGTERM, contrib/wsl/kiri-linux/kiri-start). The gate's own
// SIGTERM stops the engine the same way and exits once it is gone.
//
// The engine's data stays on the state volume (an overlay root makes Kiri's mounts fail, ENGINE-EXP §2.1): HOME is
// <state>/containers/home (its blob store), /var/lib/kiri a symbolic link to <state>/containers/lib (its layers), both
// root's, 0700. Its socket is /run/kiri/docker.sock, group the station user's group (KIRI_SOCKET_GROUP), and
// /var/run/docker.sock leads to it when nothing else is there (the docker CLI's default, Testcontainers too).
//   node engine-gate.mjs --state DIR --owner UID:GID [--root DIR]     (--root: tests only; enter-station.sh never sets it)
import { spawn } from 'node:child_process';
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const stopMs = 140_000;
const requestBytes = 256;
const requestMs = 5000;
const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

/** The command line enter-station.sh passes: {state, uid, gid, root}; throws on anything else. */
export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = [argv[i], argv[i + 1]];
    if (!['--state', '--owner', '--root'].includes(key) || typeof value !== 'string' || key.slice(2) in options) {
      throw new Error('usage: engine-gate.mjs --state DIR --owner UID:GID [--root DIR]');
    }
    options[key.slice(2)] = value;
  }
  const owner = /^(0|[1-9]\d{0,9}):(0|[1-9]\d{0,9})$/.exec(options.owner ?? '');
  if (!options.state?.startsWith('/') || !owner || options.root !== undefined && !options.root.startsWith('/')) {
    throw new Error('usage: engine-gate.mjs --state DIR --owner UID:GID [--root DIR]');
  }
  return { state: options.state, uid: Number(owner[1]), gid: Number(owner[2]), root: options.root ?? '/' };
}

/** The gate's fixed places under `root` ('/' in an image). */
export function gatePaths(root, state) {
  const containers = join(state, 'containers');
  return { socket: join(root, 'run/polyforge/engine.sock'), engineSocket: join(root, 'run/kiri/docker.sock'),
    varLib: join(root, 'var/lib/kiri'), dockerSock: join(root, 'var/run/docker.sock'), group: join(root, 'etc/group'),
    containers, bin: join(containers, 'bin'), home: join(containers, 'home'), lib: join(containers, 'lib') };
}

/** The request's version, or undefined when the line is not exactly {"run":"<version>"}. */
export function requestedVersion(line) {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).join() !== 'run') return;
  return typeof request.run === 'string' && versionPattern.test(request.run) ? request.run : undefined;
}

const realOrNone = path => { try { return realpathSync(path); } catch { return; } };

/**
 * The installed engine of `version`: kiri and kiri-init, executable regular files whose real path is the path asked
 * for (the state directory's own real path below it); undefined otherwise.
 */
export function installedEngine(paths, version) {
  const state = realOrNone(join(paths.containers, '..'));
  if (!state) return;
  const dir = join(state, 'containers', 'bin', version);
  for (const name of ['kiri', 'kiri-init']) {
    const path = join(dir, name);
    let info;
    try { info = lstatSync(path); } catch { return; }
    if (!info.isFile() || !(info.mode & 0o100) || realOrNone(path) !== path) return;
  }
  return { dir, kiri: join(dir, 'kiri') };
}

/** A directory of the gate's own user (root), 0700, that is no symbolic link; false when something else is there. */
function ownDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') return false; }
  const info = lstatSync(path);
  if (!info.isDirectory()) return false;
  chownSync(path, process.getuid(), process.getgid());
  chmodSync(path, 0o700);
  return true;
}

/** `link` → `target`: made when absent, replaced when it is another symbolic link; false when a file or directory is there. */
function pointLink(link, target, { replace }) {
  mkdirSync(join(link, '..'), { recursive: true, mode: 0o755 });
  let info;
  try { info = lstatSync(link); } catch { info = undefined; }
  if (info && !info.isSymbolicLink()) return false;
  if (info && readlinkSync(link) === target) return true;
  if (info && !replace) return false;
  if (info) rmSync(link);
  symlinkSync(target, link);
  return true;
}

/** The name of group `gid` in <root>/etc/group (KIRI_SOCKET_GROUP takes a name), or undefined. */
export function groupName(file, gid) {
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const [name, , id] = line.split(':');
      if (name && id === String(gid)) return name;
    }
  } catch { /* no group file */ }
}

/** The data directories and links of a run: <state>/containers/{home,lib}, /var/lib/kiri, /run/kiri, /var/run/docker.sock. */
export function prepare(paths) {
  const containers = lstatSync(paths.containers, { throwIfNoEntry: false });
  if (!containers?.isDirectory()) return false;
  if (!ownDirectory(paths.home) || !ownDirectory(paths.lib)) return false;
  if (!pointLink(paths.varLib, paths.lib, { replace: true })) return false;
  mkdirSync(join(paths.engineSocket, '..'), { recursive: true, mode: 0o755 });
  // Only when nothing is there: a Docker socket someone mounted stays theirs.
  try { pointLink(paths.dockerSock, paths.engineSocket, { replace: false }); } catch { /* the engine runs without it */ }
  return true;
}

/** Kiri's environment: fixed, the container's proxy variables (never the caller's) and the station user's group. */
export function engineEnv(paths, dir, group, env = process.env) {
  return { PATH: `${dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, HOME: paths.home, LANG: 'C.UTF-8',
    KIRI_SOCKET: paths.engineSocket, ...(group && { KIRI_SOCKET_GROUP: group }),
    ...Object.fromEntries(proxyKeys.filter(key => env[key]).map(key => [key, env[key]])) };
}

const say = (socket, value) => { if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(value)}\n`); };
const note = code => process.stderr.write(`engine-gate ${code}\n`);

/** The gate: serves `paths.socket` for uid:gid; resolves to {server, close()} once it listens. */
export async function serveGate({ state, uid, gid, root }, { killAfterMs = stopMs } = {}) {
  const paths = gatePaths(root, state);
  let engine;

  function stop(run) {
    if (!run || run.exited || run.stopping) return;
    run.stopping = true;
    try { process.kill(run.child.pid, 'SIGTERM'); } catch { /* gone */ }
    run.kill = setTimeout(() => {
      try { process.kill(-run.child.pid, 'SIGKILL'); } catch { try { run.child.kill('SIGKILL'); } catch { /* gone */ } }
    }, killAfterMs);
  }

  function start(socket, version) {
    if (engine) return say(socket, { error: 'engine-busy' }), socket.end();
    const installed = installedEngine(paths, version);
    if (!installed) return say(socket, { error: 'engine-not-installed' }), socket.end();
    let ready;
    try { ready = prepare(paths); } catch { ready = false; }
    if (!ready) return say(socket, { error: 'engine-data-invalid' }), socket.end();
    const child = spawn(installed.kiri, ['daemon'], { cwd: paths.home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: engineEnv(paths, installed.dir, groupName(paths.group, gid)) });
    const run = engine = { child, socket, exited: false, stopping: false };
    child.once('error', () => {
      if (run.exited) return;
      run.exited = true;
      engine = undefined;
      note('engine-start-failed');
      say(socket, { error: 'engine-start-failed' });
      socket.end();
    });
    child.once('spawn', () => {
      note(`engine-started ${version}`);
      say(socket, { started: child.pid });
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => say(socket, { out: chunk.toString('utf8') }));
    });
    child.once('exit', (code, signal) => {
      run.exited = true;
      clearTimeout(run.kill);
      child.stdout.destroy();
      child.stderr.destroy();
      if (engine === run) engine = undefined;
      note(`engine-exited ${signal ?? code}`);
      say(socket, { exit: { code, signal } });
      socket.end();
      run.done?.();
    });
    // The launcher's end (a stop, its exit, its crash): the engine goes too.
    socket.once('end', () => stop(run));
    socket.once('close', () => stop(run));
  }

  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(requestMs, () => socket.destroy());
    let input = '';
    socket.on('data', function receive(chunk) {
      input += chunk.toString('utf8');
      const end = input.indexOf('\n');
      if (end < 0 && input.length < requestBytes) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      // Nothing after the request is read: the connection's end is all that counts.
      socket.resume();
      const version = end < 0 || end > requestBytes ? undefined : requestedVersion(input.slice(0, end));
      if (!version) {
        say(socket, { error: 'request-invalid' });
        return socket.end();
      }
      start(socket, version);
    });
    socket.once('end', () => { if (!input.includes('\n')) socket.end(); });
  });

  mkdirSync(join(paths.socket, '..'), { recursive: true, mode: 0o755 });
  rmSync(paths.socket, { force: true });
  const mask = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, () => { server.off('error', reject); resolve(); });
    });
  } finally { process.umask(mask); }
  chownSync(paths.socket, uid, gid);
  chmodSync(paths.socket, 0o600);
  note('listening');

  return {
    server, paths,
    /** Stops the engine (as a connection's end does) and the server; resolves once the engine is gone. */
    close() {
      server.close();
      const run = engine;
      if (!run) return Promise.resolve();
      const gone = new Promise(resolve => { run.done = resolve; });
      stop(run);
      return gone;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  const gate = await serveGate(options);
  const shutdown = () => void gate.close().finally(() => process.exit(0));
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
