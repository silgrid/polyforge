// engine-state.ts — the station while its engine does not run (polyforge#286 dev.29; dev.28's recoverability). dev.28
// ran its pages beside a daemon that could be down, and Settings then fixed the configuration that kept it down. Here
// the engine is in the station's process: a start it refuses leaves the pages up (the launcher serves them degraded,
// launcher/README.md), the station tries the engine again after 30 s, doubling to 5 min — and 1 s after a configuration
// write while it is down — and the pf calls the pages make answer from the Host and Cell files where they can (the
// Cell registry) and with one clear sentence where they cannot. The page wording names no 「Cell」: an AIHub is what a
// page calls one.

import { HostSet, indexOf } from '@polyforge/pf-core/config';
import { cli as wire, marshal } from '@polyforge/pf-core/contract';

/** The first retry after a refused start, its doubling cap, and the retry right after a configuration write. */
export const engineRetryFirstMs = 30_000;
export const engineRetryCapMs = 300_000;
export const engineRetrySoonMs = 1000;

/** The delay before the engine's next start after FAILURES refused starts in a row: 30 s, doubling, 5 min at most. */
export function engineRetryMs(failures: number): number {
  return Math.min(engineRetryFirstMs * 2 ** Math.max(0, failures - 1), engineRetryCapMs);
}

/** How every engine sentence below begins: a registry row's closed execution plane says it is the engine's (settings-service.ts). */
export const engineTextPrefix = '执行引擎';

/** How the station's own reason begins while the default system packages are missing (system-packages.ts components). */
export const componentsMissingPrefix = '组件未装好';

/** The sentence a page shows for an engine that does not run, its reason (pf's own text) with each Cell an AIHub. */
export function engineDownText(reason: string | undefined): string {
  if (reason === undefined || reason === 'starting') return `${engineTextPrefix}正在启动，请稍后再试。`;
  // Not a configuration the owner fixes: the station installs them and starts the engine once they are there.
  if (reason.startsWith(componentsMissingPrefix)) return `${engineTextPrefix}未运行：${reason}装好后会自动启动。`;
  const why = reason.replace(/\bCells?\b/g, 'AIHub').replace(/\s+/g, ' ').trim().replace(/[。.]$/, '');
  return `${engineTextPrefix}未运行：${why}。修正配置后会自动恢复。`;
}

/**
 * The Cell registry (GET /profiles, cli.ProfilesResponse) as the Host and Cell files say it while no engine runs: every
 * valid Cell `degraded` (its file readable and writable, its execution closed: `execution_disabled` is DOWN), every
 * invalid one `invalid` with its reason, no running or pending work, and the workspace index of their mappings. Read
 * where pf reads them (the environment's config directory; the caller sets it, pf-core withEnv).
 */
export function localRegistry(down: string): string {
  const set = HostSet.load('');
  const profiles: wire.ProfileInfo[] = [{
    profile: 'default', file: set.hostPath, state: 'degraded', valid: true, server: set.host.server, workspaces: set.host.mapping.workspaces(),
    execution_disabled: down, running: 0, pending: 0, pending_change: '',
  }];
  const index = indexOf('default', set.host.mapping);
  for (const cell of set.cells) {
    const valid = cell.invalid === '' && cell.cfg !== null;
    profiles.push({
      profile: cell.profile, file: cell.path, state: valid ? 'degraded' : 'invalid', valid, ...(valid ? {} : { reason: cell.invalid }),
      ...(cell.cfg ? { server: cell.cfg.server } : {}), workspaces: cell.cfg?.mapping.workspaces() ?? [],
      ...(valid ? { execution_disabled: down } : {}), running: 0, pending: 0, pending_change: '',
    });
    if (valid) index.push(...indexOf(cell.profile, cell.cfg!.mapping));
  }
  return marshal(wire.ProfilesResponse, { dir: set.dir, profiles, index });
}
