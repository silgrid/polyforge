// info.ts — the per-job READ face (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/info.go): the local status projection, the
// observe attachment and the shutdown's live-job enumeration. Purely
// additive: the state machine and every writer stay untouched. Go's
// Runtime.Persist is state.ts's persist (one name in TS), Runtime.Info is
// jobInfo (job.info is info).

import type { protocol } from '@polyforge/pf-core/contract';
import { Plan, missingTaskModelsError, summarizeLane as settingsLane, taskModels as wsTaskModels, type WorkspaceConfig } from '@polyforge/pf-core/config';
import type { Opts as GitOpts } from '@polyforge/pf-engine/gitops';
import { StatePaused, type AgentHandle, type JobCore, type JobState, type RuntimeCore } from './core.ts';

/** protocol.FinishWrapped / FinishFailed / FinishBlocked: the terminal close verdicts (common/protocol/protocol.go:93). */
const FinishWrapped = 'wrapped';
const FinishFailed = 'failed';
const FinishBlocked = 'blocked';

/**
 * isTerminalStopReason (restart.go:628): a persisted stop_reason is a
 * TERMINAL close verdict (wrapped|failed|blocked), as opposed to the
 * retained operator pause's own "paused" reason or an unset one. Here
 * because info needs it; D1e's restart imports it from this module.
 */
export function isTerminalStopReason(reason: string): boolean {
  return reason === FinishWrapped || reason === FinishFailed || reason === FinishBlocked;
}

/** A point-in-time snapshot of one locally managed job (Go's JobInfo). */
export interface JobInfo {
  workItem: string;
  project: string;
  /** "<project>#<seq>"; "" on a pre-slug record */
  slug: string;
  sessionFingerprint: string;
  state: JobState;
  stopReason: string;
  capsuleDir: string;
  git: GitOpts;
  /** the SECRET — in-process consumers only, never a log surface */
  sessionID: string;
  spawnN: number;
  transcript: string;
  bundleName: string;
  /** the live supervised handle; null when the job holds none */
  agent: AgentHandle | null;
  agentPID: number;
  agentStartedAt: string;
  origin: protocol.Origin | null;
  /** the live driver's step waits on the owner; never set without a live agent */
  awaitingOwner: boolean;
  /** a SETTLED operator pause still standing (PAUSED, clean_pause, no terminal close, no park) */
  pauseSettled: boolean;
}

/** job.info. */
export function info(j: JobCore): JobInfo {
  return {
    workItem: j.wi,
    project: j.project,
    slug: j.slug,
    sessionFingerprint: j.sessionFingerprint,
    state: j.state,
    stopReason: j.stopReason,
    capsuleDir: j.capsuleDir,
    git: { ...j.git },
    sessionID: j.sessionID,
    spawnN: j.spawnN,
    transcript: j.transcript,
    bundleName: j.bundleName,
    agent: j.agent,
    agentPID: j.agentPID,
    agentStartedAt: j.agentStartedAt,
    origin: j.origin,
    awaitingOwner: j.ownerWait && j.agent !== null,
    pauseSettled: j.state === StatePaused && j.pauseSettled && j.cleanPause && !isTerminalStopReason(j.stopReason) && j.closePark === null,
  };
}

/** Runtime.jobOf: wi's job by its canonical key. */
export function jobOf(r: RuntimeCore, wi: string): JobCore | null {
  return r.jobs.get(wi) ?? null;
}

/**
 * Runtime.Resolve (runtime.go:675): a live job key (canonical by
 * construction) or a registered alias to the canonical work-item id; ""
 * when the form is unknown here. Here with the read face; D1d imports it.
 */
export function resolve(r: RuntimeCore, id: string): string {
  if (id === '') return '';
  if (r.jobs.has(id)) return id;
  return r.aliases.get(id) ?? '';
}

/** Runtime.CanonicalID (runtime.go:688): resolve, else the spelling itself. */
export function canonicalID(r: RuntimeCore, wi: string): string {
  return resolve(r, wi) || wi;
}

/** Runtime.resolveJob: the job behind any id form — the canonical key first, then the alias table. */
export function resolveJob(r: RuntimeCore, wi: string): JobCore | null {
  const j = jobOf(r, wi);
  if (j) return j;
  const canonical = r.aliases.get(wi) ?? '';
  return canonical === '' ? null : jobOf(r, canonical);
}

/** Runtime.Info: one job's snapshot; null when the work item has no locally managed job. */
export function jobInfo(r: RuntimeCore, wi: string): JobInfo | null {
  const j = resolveJob(r, wi);
  return j ? info(j) : null;
}

/** Runtime.List: a snapshot of every locally managed job. */
export function list(r: RuntimeCore): JobInfo[] {
  return [...r.jobs.values()].map(info);
}

/**
 * Runtime.plan (runtime.go:704): the live mapping when the daemon bound
 * one, else the startup mapping (never null). Here with the read face; D1d
 * imports it.
 */
export function plan(r: RuntimeCore): Plan {
  if (r.cfg.live) return r.cfg.live.getMapping();
  return r.cfg.mapping ?? Plan.empty();
}

/**
 * Runtime.TaskModels: the one-shot task lane's candidate list of project,
 * read LIVE from its workspace yaml (loadWorkspace = Runtime.LoadWorkspace,
 * D1d) and the Host's live [step_tiers] catalog; a yaml the loader refuses
 * throws its typed error, no declared level the named refusal.
 */
export async function taskModels(
  r: RuntimeCore,
  project: string,
  loadWorkspace: (project: string) => Promise<WorkspaceConfig | null>,
): Promise<{ list: string[]; from: string }> {
  const wcfg = await loadWorkspace(project);
  const { list, from } = wsTaskModels(wcfg, project, r.cfg.stepTiers ? r.cfg.stepTiers() : null);
  if (list === null) throw missingTaskModelsError(project);
  return { list, from };
}

/** Runtime.SummarizeLane: the [summarize] table's models (null = off), language and per-WI spacing, from the live snapshot. */
export function summarizeLane(r: RuntimeCore): { models: string[] | null; language: string; intervalSec: number } {
  // a nil *liveconfig.State answers the absent table's lane
  return r.cfg.live ? r.cfg.live.getSummarize() : settingsLane(null);
}
