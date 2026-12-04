// reload.ts — a Cell's config reload (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/reload.go and
// routes.go configReloadRoute/configCheckRoute. A reload re-reads the Cell's file, runs the shared validator and
// applies each key by its class (pf-core config keys): live keys at once, the mapping and memory policy at the next
// claim, restart-only keys recorded pending, server/api_key by the connection rules (drain.ts). A failure applies
// nothing and answers a typed PfError. M5 (cut-list): single process — the writer (CLI, workstation service) asks for
// the reload right after its write; the classes and the outcome shape (`outcomes[].status`, which the workstation
// service reads) are unchanged.

import type { Config, Plan } from '@polyforge/pf-core/config';
import type { cli } from '@polyforge/pf-core/contract';
import type { CellCore } from './core.ts';

/** Go execDisabledNoWorkspace. */
export const ExecDisabledNoWorkspace =
  'no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload';
/** Go execDisabledNoModelSource. */
export const ExecDisabledNoModelSource =
  'no model-credential source declared — set [model] source ("shared-default" or an absolute directory) in this Cell\'s file and restart the Host';

/** Go d.plan(): the live mapping. */
export function cellPlan(core: CellCore): Plan {
  void core;
  throw new Error('unimplemented: cellPlan');
}

/** Go reloadConfig: re-read and apply the Cell's file (serialized on core.applyLock); PfError on refusal. */
export async function reloadConfig(core: CellCore): Promise<cli.ConfigReloadResponse> {
  void core;
  throw new Error('unimplemented: reloadConfig');
}

/** Go checkMappingProposal: POST /config/check's half — validate a proposed mapping; refuse a stranding removal. */
export function checkMappingProposal(core: CellCore, entries: readonly { workspace: string; projects: string[] | null }[]): void {
  void core, entries;
  throw new Error('unimplemented: checkMappingProposal');
}

/** Go checkMappingRemoval: refuses (PfError DAEMON-409) a change that strands held work; null when it may apply. */
export function checkMappingRemoval(core: CellCore, proposed: Plan): Error | null {
  void core, proposed;
  throw new Error('unimplemented: checkMappingRemoval');
}

/** Go heldWork: every job record, queued submit and running task the Cell holds (sorted). */
export function heldWork(core: CellCore): string[] {
  void core;
  throw new Error('unimplemented: heldWork');
}

/** Go executionDisabled ("" = open). */
export function executionDisabled(core: CellCore): string {
  void core;
  throw new Error('unimplemented: executionDisabled');
}

/** Go setExecDisabled: moves the reason from → to; answers whether it was at from. */
export function setExecDisabled(core: CellCore, from: string, to: string): boolean {
  void core, from, to;
  throw new Error('unimplemented: setExecDisabled');
}

/** Go configValueChanged: one key's file value differs from a baseline. */
export function configValueChanged(next: Config, baseline: Config, key: string): boolean {
  void next, baseline, key;
  throw new Error('unimplemented: configValueChanged');
}

/** Go reloadStatusSnapshot (GET /status). */
export function reloadStatusSnapshot(core: CellCore): cli.ReloadStatus {
  void core;
  throw new Error('unimplemented: reloadStatusSnapshot');
}
