// profiles.ts — GET /profiles: the Host's Cell registry and its effective workspace index (polyforge#286 dev.29 E5).
// Go: internal/polyforge/daemon/profiles.go (profileInfo, cellMaxConcurrentJobs) and cells.go profilesRoute. The Cell
// layer's own GET /profiles is not ported (TS-SPLIT §9.1 R-2: every Cell is Hosted, the Host answers it).

import { indexOf, normalizeServer } from '../../../settings/src/index.ts';
import type { cli } from '../../../contract/index.ts';
import type { CellCore } from './core.ts';
import { connectionNotice, missingCredential, pendingChange } from './drain.ts';
import { degradedReason, heartbeatSnapshot, identityConflict } from './heartbeat.ts';
import type { CellRegistry } from './registry.ts';
import { cellPlan, executionDisabled } from './reload.ts';

/** Go profileInfo: a serving Cell's registry row. */
export function profileInfo(core: CellCore, profile: string, file: string): cli.ProfileInfo {
  let server = '';
  try {
    server = normalizeServer(core.server);
  } catch {
    server = '';
  }
  let state = 'serving';
  let reason = '';
  let why: string;
  if ((why = identityConflict(core)) !== '') {
    state = 'degraded';
    reason = 'identity mismatch: ' + why;
  } else if ((why = missingCredential(core)) !== '') {
    state = 'degraded';
    reason = why;
  } else if ((why = degradedReason(core)) !== '') {
    state = 'degraded';
    reason = 'AIHub unreachable or refusing: ' + why;
  } else if ((why = connectionNotice(core)) !== '') {
    reason = why;
  }
  const pending = pendingChange(core);
  return {
    profile,
    file,
    state,
    valid: true,
    reason,
    server,
    workspaces: cellPlan(core).workspaces(),
    data_dir: core.dataDir,
    machine_id: core.machineID,
    heartbeat: heartbeatSnapshot(core).last,
    execution_disabled: executionDisabled(core),
    cell_max_concurrent_jobs: core.cellMaxConcurrentJobs,
    max_concurrent: core.ports.queue.maxConcurrent(),
    running: core.ports.runningSlots(),
    pending: core.ports.queue.lenPending(),
    draining: pending !== '',
    pending_change: pending,
  };
}

/** Go profilesRoute's answer: every Cell, valid or not, and the index of the serving ones. */
export function profilesResponse(reg: CellRegistry): cli.ProfilesResponse {
  const resp: cli.ProfilesResponse = { dir: reg.configDir, profiles: [], index: [] };
  for (const e of reg.sorted()) {
    const info = reg.profileRow(e);
    resp.profiles!.push(info);
    if (!info.valid || e.cell === null) continue;
    // each row carries the projects its Cell maps there: one directory may be a workspace of several Cells
    resp.index!.push(...indexOf(e.profile, cellPlan(reg.coreOf(e.cell))));
  }
  return resp;
}
