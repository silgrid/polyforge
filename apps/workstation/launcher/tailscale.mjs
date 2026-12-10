// Remote access (polyforge#286 D25): tailscaled in userspace networking, the fourth supervised component, ported from
// the dev.25 runtime.mjs. The station's installer puts the binaries in <state>/tailscale/bin/<version>/ and names the
// one to run in <state>/tailscale/current (the version as text). Stage 1 alone writes remote.json ({enabled,
// hostname?}, never a secret), and writes current only to fall back from a failed update. The station reads
// Tailscale's own state through `tailscale --socket=<state>/tailscale/tailscaled.sock`. Since the two-stage launcher
// (M), tailscaled stops with every Bundle switch and the release that runs next starts it again (owner Q4).
import { execFile } from 'node:child_process';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { diagnostic, readJson, readyMs } from './common.mjs';
import { child } from './components.mjs';

export const tsVersionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
export const tsHostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const tsReadyMs = readyMs(20_000);
export const tsStopMs = 10_000;
export const tsProbeMs = 5_000;
export const tsLogLimit = 10 * 1024 * 1024;
// The BackendStates of a daemon that loaded its state: an updated version must reach one within tsReadyMs.
export const tsSettled = new Set(['Running', 'NeedsLogin', 'NeedsMachineAuth', 'Stopped']);
// A crash or a socket that never answered is retried with backoff; a missing binary needs the installer.
export const tsRetryable = new Set(['tailscale-start-failed', 'tailscale-not-ready']);
// tailscaled and its CLI get only these variables (a proxy, a CA bundle), never the station's password.
export const tsEnvKeys = ['PATH', 'TZ', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy',
  'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

export function tailscalePaths(location) {
  const root = location.tailscale;
  return { root, bin: join(root, 'bin'), current: join(root, 'current'), state: join(root, 'state'),
    socket: join(root, 'tailscaled.sock'), log: join(root, 'tailscaled.log'), remote: join(root, 'remote.json') };
}

// remote.json: {enabled, hostname?}. Absent or invalid, remote access is off.
export function readRemote(location) {
  let remote;
  try { remote = readJson(tailscalePaths(location).remote); } catch { remote = null; }
  if (remote === undefined) return { enabled: false };
  if (typeof remote?.enabled !== 'boolean' ||
      remote.hostname !== undefined && !(typeof remote.hostname === 'string' && tsHostnamePattern.test(remote.hostname))) {
    diagnostic('tailscale-remote-invalid');
    return { enabled: false };
  }
  return { enabled: remote.enabled, ...(remote.hostname && { hostname: remote.hostname }) };
}

// An installed version (current's when none is given): bin/<version>/tailscaled and tailscale, executable files.
export function tailscaleRelease(location, version) {
  const paths = tailscalePaths(location);
  if (version === undefined) {
    try { version = readFileSync(paths.current, 'utf8').trim(); } catch { return; }
  }
  if (!tsVersionPattern.test(version)) return;
  const dir = join(paths.bin, version);
  for (const name of ['tailscaled', 'tailscale']) {
    let info;
    try { info = lstatSync(join(dir, name)); } catch { return; }
    if (!info.isFile() || !(info.mode & 0o100)) return;
  }
  return { version, daemon: join(dir, 'tailscaled'), cli: join(dir, 'tailscale') };
}

export function tailscaleEnv(paths) {
  const env = Object.fromEntries(tsEnvKeys.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  // Without TS_LOGS_DIR, tailscaled's log policy creates /var/lib/tailscale (as root) or a directory under HOME.
  return { ...env, HOME: paths.state, TS_LOGS_DIR: paths.state };
}

export async function tailscaleDirs(paths) {
  for (const dir of [paths.root, paths.state]) {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await chmod(dir, 0o700);
  }
}

// Appends a child's output to path, renaming it to path.1 once it passes limit: tailscaled runs for weeks.
export function rotatingLog(path, limit) {
  let fd;
  let size = 0;
  let closed = false;
  const reopen = () => {
    fd = openSync(path, 'a', 0o600);
    size = fstatSync(fd).size;
  };
  reopen();
  return {
    write(chunk) {
      if (closed) return;
      try {
        if (fd !== undefined && size > 0 && size + chunk.length > limit) {
          closeSync(fd);
          fd = undefined;
          renameSync(path, `${path}.1`);
        }
        if (fd === undefined) reopen();
        writeSync(fd, chunk);
        size += chunk.length;
      } catch { /* A full disk loses log lines, never the process. */ }
    },
    close() {
      closed = true;
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}

// Starts tailscaled from release. Its output, and a line of ours at each start and exit, goes to tailscaled.log.
export async function spawnTailscaled(location, release) {
  const paths = tailscalePaths(location);
  await tailscaleDirs(paths);
  const log = rotatingLog(paths.log, tsLogLimit);
  const note = text => log.write(Buffer.from(`${new Date().toISOString()} launcher: tailscaled ${release.version} ${text}\n`));
  note('starting');
  const task = child(release.daemon, ['--tun=userspace-networking', `--statedir=${paths.state}`, `--socket=${paths.socket}`,
    '--port=0', '--no-logs-no-support'], { cwd: paths.root, env: tailscaleEnv(paths) }, ['ignore', 'pipe', 'pipe']);
  task.proc.stdout?.on('data', log.write);
  task.proc.stderr?.on('data', log.write);
  task.proc.once('error', () => { note('did not start'); log.close(); });
  task.proc.once('close', (code, signal) => { note(`exited (${signal ?? code})`); log.close(); });
  return task;
}

// The daemon's BackendState through its own CLI, else undefined.
export function backendState(location, release) {
  const paths = tailscalePaths(location);
  return new Promise(resolve => execFile(release.cli, [`--socket=${paths.socket}`, 'status', '--json', '--peers=false'],
    { env: tailscaleEnv(paths), timeout: tsProbeMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, stdout) => {
      let state;
      try { state = error ? undefined : JSON.parse(stdout).BackendState; } catch { /* Not an answer. */ }
      resolve(typeof state === 'string' ? state : undefined);
    }));
}
