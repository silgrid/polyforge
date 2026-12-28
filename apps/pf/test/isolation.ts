// Every in-process pf run must pass this check, or it could read the machine's real config and reach its host.

import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const ISOLATED = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'PF_DAEMON_SOCKET'] as const;

const inherited: Record<string, string | undefined> = Object.fromEntries(
  [...ISOLATED, 'POLYFORGE_DATA_DIR'].map((k) => [k, process.env[k]]),
);

export function deadSocketPath(): string {
  return join(tmpdir(), `pfd-${randomBytes(4).toString('hex')}`, 's.sock');
}

function tempRoot(): string[] {
  const t = resolve(tmpdir());
  const roots = [t];
  try {
    roots.push(realpathSync(t));
  } catch {}
  return roots;
}

function machineHome(): string {
  try {
    const h = resolve(userInfo().homedir);
    return h === '/' ? '' : h;
  } catch {
    return '';
  }
}

const under = (p: string, root: string) => p === root || p.startsWith(root + '/');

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

export function assertIsolated(env: Readonly<Record<string, string | undefined>>, where: string): void {
  const d = isolationDefects(env, where);
  if (d.length > 0) throw new Error('in-process pf run is not isolated:\n  ' + d.join('\n  '));
}
