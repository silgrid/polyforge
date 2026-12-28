// Every in-process pf run of these tests passes this check, or a run could read the machine's real config and reach its
// host. It judges the effective value of each variable (unset = the default derived from $HOME): HOME, the config and
// data dirs must lie in the temp root, and the socket too unless its parent directory does not exist. None may lie under
// the machine's home by the password database, whatever $HOME says, or equal what the test process inherited, and
// process.env must carry the same values for the run, since os.homedir() reads it.

import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const ISOLATED = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'PF_DAEMON_SOCKET'] as const;

/** Read before any runner swapped process.env. */
const inherited: Record<string, string | undefined> = Object.fromEntries(
  [...ISOLATED, 'POLYFORGE_DATA_DIR'].map((k) => [k, process.env[k]]),
);

/** Its parent directory does not exist, so nothing can listen there. */
export function deadSocketPath(): string {
  return join(tmpdir(), `pfd-${randomBytes(4).toString('hex')}`, 's.sock');
}

/** With its real path: /tmp may be a link. */
function tempRoot(): string[] {
  const t = resolve(tmpdir());
  const roots = [t];
  try {
    roots.push(realpathSync(t));
  } catch {
    // an unreadable tmpdir: its resolved form only
  }
  return roots;
}

/** By the password database, not $HOME; "" when unknown or "/". */
function machineHome(): string {
  try {
    const h = resolve(userInfo().homedir);
    return h === '/' ? '' : h;
  } catch {
    return '';
  }
}

const under = (p: string, root: string) => p === root || p.startsWith(root + '/');

/** Empty: isolated. `where` names the runner in each line. */
export function isolationDefects(env: Readonly<Record<string, string | undefined>>, where: string): string[] {
  const out: string[] = [];
  const roots = tempRoot();
  const home = machineHome();
  const h = env.HOME ?? '';
  const eff: Record<string, string> = {
    HOME: h,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME ?? (h === '' ? '' : join(h, '.config')),
    XDG_DATA_HOME: env.XDG_DATA_HOME ?? (h === '' ? '' : join(h, '.local', 'share')),
  };
  const data = env.POLYFORGE_DATA_DIR ?? '';
  if (data !== '') eff.POLYFORGE_DATA_DIR = data;
  const sock = env.PF_DAEMON_SOCKET ?? (h === '' ? '' : join(data !== '' ? data : join(h, '.local', 'share', 'polyforge'), 'daemon.sock'));
  for (const [k, v] of Object.entries(eff)) {
    if (v === '' || !isAbsolute(v)) {
      out.push(`${where}: ${k} is ${v === '' ? 'unset (no HOME to derive it from)' : `relative (${v})`} — it must name a temp dir`);
      continue;
    }
    const p = resolve(v);
    if (!roots.some((r) => under(p, r))) out.push(`${where}: ${k}=${p} is outside the temp root ${roots[0]}`);
    if (home !== '' && under(p, home)) out.push(`${where}: ${k}=${p} is under the machine's home ${home}`);
    if (inherited[k] !== undefined && inherited[k] !== '' && resolve(inherited[k]!) === p) out.push(`${where}: ${k}=${p} is the value the test process inherited`);
  }
  if (sock === '' || !isAbsolute(sock)) {
    out.push(`${where}: PF_DAEMON_SOCKET resolves to ${sock === '' ? 'nothing' : `a relative path (${sock})`}`);
  } else {
    const p = resolve(sock);
    const dead = !existsSync(dirname(p));
    if (!dead && !roots.some((r) => under(p, r))) out.push(`${where}: PF_DAEMON_SOCKET=${p} is outside the temp root and its directory exists`);
    if (home !== '' && under(p, home)) out.push(`${where}: PF_DAEMON_SOCKET=${p} is under the machine's home ${home}`);
    if (inherited.PF_DAEMON_SOCKET && resolve(inherited.PF_DAEMON_SOCKET) === p) out.push(`${where}: PF_DAEMON_SOCKET=${p} is the value the test process inherited`);
  }
  for (const k of ISOLATED) {
    if ((process.env[k] ?? '') !== (env[k] ?? '')) out.push(`${where}: process.env.${k}=${process.env[k] ?? '(unset)'} differs from the run's ${env[k] ?? '(unset)'} — process.env is not swapped for the run`);
  }
  return out;
}

/** Every in-process runner calls this just before run(). */
export function assertIsolated(env: Readonly<Record<string, string | undefined>>, where: string): void {
  const d = isolationDefects(env, where);
  if (d.length > 0) throw new Error('in-process pf run is not isolated:\n  ' + d.join('\n  '));
}
