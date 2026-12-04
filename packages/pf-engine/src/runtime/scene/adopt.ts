// adopt.ts — Go: internal/polyforge/runtime/adopt.go (polyforge#286 dev.29 D1f): `pf submit <wi> --adopt-capsule
// <chain.bundle>` — an exported v0.2 capsule chain staged into <data-dir>/adopt/<wi>.git and grafted into the
// new work item's empty hub repo by its claim. Crash points adopt.published, adopt.carriers, adopt.retired.

import { go, type GoType, type api } from '@polyforge/pf-core/contract';
import type { PfError } from '@polyforge/pf-core/errors';
import type { runtime } from '../../seams/index.ts';
import type { JobCore, RuntimeCore } from '../state/index.ts';
import type { SceneHost } from './host.ts';

/** AdoptNotQueued: the work item is not queued, or this station holds a job or a queued claim of it. */
export const AdoptNotQueued = 'ADOPT_NOT_QUEUED';
/** AdoptLaneMismatch: the work item is bound to another lane than the chain's. */
export const AdoptLaneMismatch = 'ADOPT_LANE_MISMATCH';
/** AdoptLaneUnfit: the installed lane cannot continue the chain. */
export const AdoptLaneUnfit = 'ADOPT_LANE_UNFIT';
/** AdoptChainNotEmpty: the work item's hub chain holds history the staged chain does not continue. */
export const AdoptChainNotEmpty = 'ADOPT_CHAIN_NOT_EMPTY';

/** AdoptInfo (adopt.go:69) — the wire type is K0's seams runtime.AdoptInfo; this is its Go type descriptor. */
export type AdoptInfo = runtime.AdoptInfo;
export const AdoptInfo: GoType<AdoptInfo> = go.struct('runtime.AdoptInfo', () => [
  go.field('work_item_id', go.string),
  go.field('source_work_item', go.string),
  go.field('lane', go.string),
  go.field('bound_lane', go.string),
  go.field('head', go.string),
  go.field('current_step', go.string),
  go.field('workflow_status', go.string),
  go.field('steps_done', go.slice(go.string)),
  go.field('task_refs', go.slice(go.string)),
  go.field('wip_refs', go.slice(go.string)),
]);

/**
 * SweepAdoptResidue removes every dot entry under <dataDir>/adopt (a cut staging or lane read, a retired or
 * replaced store); a store (<wi>.git) is never touched. Rejects with the first failure after trying them all.
 */
export async function sweepAdoptResidue(dataDir: string): Promise<void> {
  throw new Error('unimplemented: sweepAdoptResidue');
}

/** AdoptRefusal builds the typed DAEMON-409 refusal of an adoption: extra.reason plus the extra facts. */
export function adoptRefusal(reason: string, detail: string, extra?: Record<string, unknown> | null): PfError {
  throw new Error('unimplemented: adoptRefusal');
}

/**
 * Runtime.StageAdopt registers bundle (an absolute path) as the chain the next claim of item grafts in. Rejects
 * DAEMON-400 (no importable chain), DAEMON-409 (AdoptLaneUnfit, AdoptLaneMismatch, AdoptNotQueued) or DAEMON-503
 * (the hub re-read failed); a refusal changes nothing. A store staged before for item is replaced.
 */
export async function stageAdopt(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, item: api.WorkItem, bundle: string): Promise<AdoptInfo> {
  throw new Error('unimplemented: stageAdopt');
}

/**
 * Runtime.adoptStaged is the claim's graft (claimScene, after the fresh clone); nothing when no chain is staged.
 * Rejects AdoptChainNotEmpty / AdoptLaneMismatch, a failed publish or a failed carrier push (the store is kept).
 */
export async function adoptStaged(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, j: JobCore): Promise<void> {
  throw new Error('unimplemented: adoptStaged');
}
