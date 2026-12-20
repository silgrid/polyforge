// isolation.ts — the one isolation check every in-process pf run of this package's tests passes
// (the E3 incident: a test calling the kernel's run() in process reached the
// machine's real config.toml and station). Each in-process runner (the helpers kernel/test/helpers-isolation
// lists) swaps process.env for the run's env and calls assertIsolated(env) just before run(): a run whose
// home, config, data or socket could reach the machine fails instead of running.
//
// The rule, per variable, on its EFFECTIVE value (unset = the default the CLI or the XDG spec derives
// from $HOME):
//   HOME             set, inside the temp root;
//   XDG_CONFIG_HOME  inside the temp root (unset: $HOME/.config);
//   XDG_DATA_HOME    inside the temp root (unset: $HOME/.local/share);
//   POLYFORGE_DATA_DIR (when set) inside the temp root;
//   PF_DAEMON_SOCKET inside the temp root (unset: <data dir>/daemon.sock), or a dead path — one whose
//                    parent directory does not exist, so nothing can listen there (`deadSocketPath()`);
// none of them under the machine's home (os.userInfo().homedir: getpwuid, whatever $HOME says) or equal to
// the value the test process inherited; and process.env carries the same four values for the run (so
// os.homedir() inside the run answers the run's HOME, never the machine's).

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The four variables (and the data-dir override) the rule covers. */
export const ISOLATED = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'PF_DAEMON_SOCKET'] as const;

/** What the test process inherited (read once, before any runner swapped process.env). */
const inherited: Record<string, string | undefined> = Object.fromEntries(
  [...ISOLATED, 'POLYFORGE_DATA_DIR'].map((k) => [k, process.env[k]]),
);

/** A socket path whose unique parent directory does not exist and is never created. */
export function deadSocketPath(): string {
  return join(tmpdir(), `pf-test-dead-${process.pid}-${randomUUID()}`, 'polyforge.sock');
}

/** The temp root (realpath: /tmp may be a link). */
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

/** The machine's home by the password database (not $HOME); "" when unknown or "/". */
function machineHome(): string {
  try {
    const h = resolve(userInfo().homedir);
    return h === '/' ? '' : h;
  } catch {
    return '';
  }
}

const under = (p: string, root: string) => p === root || p.startsWith(root + '/');

/** The isolation defects of env (empty: isolated). `where` names the runner in each line. */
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

/** Throws when env (and process.env, for the run) can reach the machine; called by every in-process runner just before run(). */
export function assertIsolated(env: Readonly<Record<string, string | undefined>>, where: string): void {
  const d = isolationDefects(env, where);
  if (d.length > 0) throw new Error('in-process pf run is not isolated:\n  ' + d.join('\n  '));
}
