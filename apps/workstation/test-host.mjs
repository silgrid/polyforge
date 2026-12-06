// test-host.mjs: what the station-side tests share so that they never read the machine they run on (polyforge#299):
// a polyforge host container runs them as well as a bare machine, and its own station's environment, image files and
// engine door must not reach the code under test. node: built-ins only (tools/test-station.sh).
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Variables that describe the machine's own host and would steer the code under test: the station's settings
 * (PF_STATION_*: owner, origin, state, workspace, …), pf's daemon socket and config and data directories, the sandbox
 * flag. A test hands its children `hostFreeEnv(process.env)` plus what it sets itself, never process.env as it is.
 */
export function hostFreeEnv(env) {
  const kept = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('PF_STATION_') || ['PF_DAEMON_SOCKET', 'XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'IS_SANDBOX'].includes(name)) continue;
    kept[name] = value;
  }
  return kept;
}

/**
 * A case that runs in private network or mount namespaces (`unshare -n` / `-m`) runs as root — a host container's
 * default, and what tools/netns-run.sh needs anyway. There is no user namespace (owner 12-06): its root maps only uid 0,
 * so a checkout under a directory owned by another user could not be read. Called first in such a case: run as any
 * other user it fails at once and says so, never skips.
 */
export function needRoot(what) {
  if (process.getuid?.() !== 0) throw new Error(`needs to run as root (需要以 root 运行): ${what} uses unshare -n/-m`);
}

/** A polyforge host's own image and engine door, which a station or launcher under test reads at fixed paths. */
const hostDirs = ['/opt/polyforge', '/run/polyforge'];

/**
 * argv (a Node program: process.execPath first) as it runs here, or — on a machine that is a polyforge host — wrapped
 * to run as root in a private mount namespace where /opt/polyforge (the image's bootstrap/base.json, channel.json)
 * and /run/polyforge (the real engine gate) are empty tmpfs. A Node under one of them is bound to `scratch`/node
 * first and run from there.
 */
export function withoutHostImage(argv, scratch) {
  const covered = hostDirs.filter(dir => existsSync(dir));
  if (covered.length === 0) return argv;
  needRoot('a process under test on a polyforge host');
  const [node, ...rest] = argv;
  const real = realpathSync(node);
  const bound = covered.some(dir => real.startsWith(`${dir}/`)) ? join(scratch, 'node') : '';
  if (bound) writeFileSync(bound, '');
  const script = [bound && `mount --bind "${real}" "${bound}"`, ...covered.map(dir => `mount -t tmpfs -o mode=755 host-free "${dir}"`),
    'exec "$@"'].filter(Boolean).join(' && ');
  return ['unshare', '--mount', 'sh', '-c', script, 'host-free', bound || node, ...rest];
}
