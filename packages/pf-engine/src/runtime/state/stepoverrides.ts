// stepoverrides.ts — the step-overlay write path and the daemon-local
// pending record pending-step-overrides.json (polyforge#286 dev.29 D1a;
// Go: internal/polyforge/runtime/stepoverrides.go).
//
// One per-work-item actor turn per change, three postures:
//
//   - a RUNNING job: the overlay file in its capsule is rewritten, the
//     capsule chain is committed and pushed at once (a failed push keeps
//     the local commit), and the change is tapped as an event marked
//     published or not;
//   - a PAUSED record: the same write into the kept scene, not published —
//     the resume's own publishes carry it;
//   - no job (the work item parked blocked): the change lands in the
//     daemon-local pending record, and the next claim's scene preparation
//     merges it into the fresh capsule's overlay, per aspect, the newer
//     time winning.
//
// gitops.CommitPush is a parameter (Go's pendingPublishFn seam,
// stepoverrides.go:640): this module never imports a git implementation.
// The actor turn is applyStepOverrideTurn; Runtime.ApplyStepOverride is
// D1d's `call` of it on the canonical id's mailbox.

import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, go, marshalIndent, type protocol } from '@polyforge/pf-core/contract';
import {
  Execution, ExecutionJSON, StepInProgress, DirWorkflows, StepOverride, parseRFC3339Nano, readStepOverrides, writeStepOverrides,
  type ParamOverride, type StepOverrides,
} from '@polyforge/pf-core/capsule';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { PfError } from '@polyforge/pf-core/errors';
import { contractErrorText, load as loadLane, type ContractError } from '@polyforge/pf-core/workflow';
import type { CommitPushResult, Opts as GitOpts } from '@polyforge/pf-engine/gitops';
import type { JobCore, RuntimeCore } from './core.ts';
import { StatePaused, StateRunning } from './core.ts';
import { canonicalID, jobOf } from './info.ts';
import { loadManualModels } from './manualmodels.ts';
import { isNotExist, nowStamp } from './state.ts';

/** gitops.CommitPush as the overlay path calls it (injected; Go's pendingPublishFn). */
export type CommitPushFn = (signal: AbortSignal | null, o: GitOpts, message: string) => Promise<CommitPushResult>;

// The overlay event kinds (one per actual change; a clear that found nothing records none).
export const EventOverrideSet = 'override_set';
export const EventOverrideClear = 'override_clear';
/** the dispatch-time composition's diagnostic: an overlay tier the catalog does not declare fell through */
export const EventStepTierFallback = 'step_tier_fallback';
/** the claim-time diagnostic: a queued tier named a step the claim's lane snapshot no longer declares */
export const EventStepTierDropped = 'step_tier_dropped';

// The postures a write lands in (protocol.OverrideView.Posture's words).
export const OverridePostureRunning = 'running';
export const OverridePosturePaused = 'paused';
export const OverridePostureBlocked = 'blocked';
export const OverridePostureQueued = 'queued';

/** api.StepParamsKey (common/api/types.go:159): the reserved attrs key of a QUEUED work item's step params. */
export const StepParamsKey = 'step_params';

/** protocol.PushTimeout (common/protocol/protocol.go:111): the bound on one capsule commit+push. */
export const PushTimeoutMs = 60_000;

/** The running posture's chain-push bound (Go's overridePushTimeout var; a test shrinks it). */
export const overrideSeams: { pushTimeoutMs: number } = { pushTimeoutMs: PushTimeoutMs };

/** One param's entry in the step_params attrs key: the queued write's value and its write time. */
export interface StepParamAttr {
  value: string;
  at: string;
}
export const StepParamAttr = go.struct<StepParamAttr>('runtime.StepParamAttr', () => [
  go.field('value', go.string),
  go.field('at', go.string),
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * StepParamsOfAttrs: the per-ticket step params an attrs map carries under
 * step_params — {"<step>": {"<param>": {"value": "<v>", "at": "<time>"}}}
 * — tolerating anything else: a non-object key or step entry, an entry
 * that is no object, a missing, null or non-string value, a value with a
 * newline, an empty step or param name are dropped. An entry without a
 * string time keeps "" (older than any timed capsule aspect). A key that
 * carries nothing usable answers null.
 */
export function stepParamsOfAttrs(attrs: Record<string, unknown> | null | undefined): Map<string, Map<string, StepParamAttr>> | null {
  if (!attrs || !Object.hasOwn(attrs, StepParamsKey)) return null;
  const obj = attrs[StepParamsKey];
  if (!isObject(obj)) return null;
  const out = new Map<string, Map<string, StepParamAttr>>();
  for (const [step, sv] of Object.entries(obj)) {
    if (step === '' || !isObject(sv)) continue;
    for (const [name, v] of Object.entries(sv)) {
      if (name === '' || !isObject(v)) continue;
      const value = v['value'];
      if (typeof value !== 'string') continue;
      const at = typeof v['at'] === 'string' ? v['at'] : '';
      if (value.includes('\n')) continue;
      let m = out.get(step);
      if (!m) out.set(step, (m = new Map()));
      m.set(name, { value, at });
    }
  }
  return out.size === 0 ? null : out;
}

/** One overlay write as the daemon's route validated it: exactly one action. */
export interface OverrideChange {
  step: string;
  operator: string;
  /** non-null = set the chain */
  models?: string[] | null;
  clearModels?: boolean;
  /** non-null = set the switch */
  skip?: boolean | null;
  /** non-null = set one declared step param */
  param?: protocol.OverrideParam | null;
  clearParam?: string;
  tier?: string;
  clearTier?: boolean;
  /** the sealed scene the route resolved for a work item held by no job (a clear reads its overlay) */
  sealedDir?: string;
}

/** What the actor turn did. */
export interface OverrideOutcome {
  /** running, paused or blocked */
  posture: string;
  /** false when a clear found nothing (the idempotent success: nothing written, no event) */
  changed: boolean;
  /** the chain commit reached the server */
  published: boolean;
  /** why a change is unpublished (and anything else the caller should surface) */
  note: string;
  entry: StepOverride | null;
}

function outcome(posture: string, more: Partial<OverrideOutcome> = {}): OverrideOutcome {
  return { posture, changed: false, published: false, note: '', entry: null, ...more };
}

/** restart.go:634 conflict: the DAEMON-409 refusal. */
function conflict(detail: string): PfError {
  return new PfError('DAEMON-409', detail);
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A key set on a plain object as an own property (a "__proto__" step id stays data). */
function setOwn<V>(o: Record<string, V>, k: string, v: V): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

/**
 * capsuleExecution (recover.go:511): the capsule's execution.json, the
 * zero value when absent or unreadable.
 */
async function capsuleExecution(capsuleDir: string): Promise<Execution> {
  try {
    return decode(Execution, await readFile(join(capsuleDir, ExecutionJSON), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/**
 * futureDispatchModelChange: the change is one of the model aspects a
 * step's NEXT dispatch takes (models/tier set or clear), which a live step
 * accepts without touching the dispatch in flight.
 */
export function futureDispatchModelChange(ch: OverrideChange): boolean {
  return (ch.models !== undefined && ch.models !== null) || !!ch.clearModels || !!ch.tier || !!ch.clearTier;
}

/** stepLive: the step's record shows a live dispatch (in_progress). */
export function stepLive(ex: Execution, step: string): boolean {
  const st = ex.steps && Object.hasOwn(ex.steps, step) ? ex.steps[step] : null;
  return !!st && st.status === StepInProgress;
}

function stepStatus(ex: Execution, step: string): string {
  return (ex.steps && Object.hasOwn(ex.steps, step) ? ex.steps[step]?.status : '') ?? '';
}

/**
 * The actor turn of Runtime.ApplyStepOverride for canonical id: the job's
 * posture when the daemon holds one, else the pending record. D1d runs it
 * on id's mailbox (`call`), so the write serializes with a claim or resume.
 */
export async function applyStepOverrideTurn(
  r: RuntimeCore,
  id: string,
  ch: OverrideChange,
  signal: AbortSignal | null,
  commitPush: CommitPushFn,
  now?: () => Date,
): Promise<OverrideOutcome> {
  const j = jobOf(r, id);
  if (!j) return applyOverrideBlocked(r, id, ch, now);
  return applyOverrideJob(r, signal, j, ch, commitPush, now);
}

/** The canonical id ApplyStepOverride queues its turn on. */
export function overrideTarget(r: RuntimeCore, wi: string): string {
  return canonicalID(r, wi) || wi;
}

/** applyOverrideJob: the change on a job the daemon holds, by its state. */
export async function applyOverrideJob(
  r: RuntimeCore,
  signal: AbortSignal | null,
  j: JobCore,
  ch: OverrideChange,
  commitPush: CommitPushFn,
  now?: () => Date,
): Promise<OverrideOutcome> {
  const st = j.state;
  switch (st) {
    case StateRunning: {
      const ex = await capsuleExecution(j.capsuleDir);
      if (stepLive(ex, ch.step) && !futureDispatchModelChange(ch)) {
        throw conflict(
          `step ${ch.step} has a live dispatch (its status is ${stepStatus(ex, ch.step)}): only a model chain or a tier is recorded for its next dispatch — the skip switch and a param need a step that has not started, or a parked work item`,
        );
      }
      return applyOverrideScene(r, signal, j, ch, OverridePostureRunning, commitPush, now);
    }
    case StatePaused: {
      const ex = await capsuleExecution(j.capsuleDir);
      if (ch.skip === true && (ex.current_step ?? '') === ch.step) {
        throw conflict(`step ${ch.step} has started (its status is ${stepStatus(ex, ch.step)}): the skip switch is for steps that never started`);
      }
      return applyOverrideScene(r, signal, j, ch, OverridePosturePaused, commitPush, now);
    }
    default:
      throw conflict(`work item is ${st} here; try again in a moment`);
  }
}

/**
 * applyOverrideScene: the change into the live or paused job's capsule; a
 * running job's chain is committed and pushed at once (bounded by
 * overrideSeams.pushTimeoutMs), a paused one's waits for the resume's
 * publishes. The event comes last and says whether it was published.
 */
export async function applyOverrideScene(
  r: RuntimeCore,
  signal: AbortSignal | null,
  j: JobCore,
  ch: OverrideChange,
  posture: string,
  commitPush: CommitPushFn,
  now?: () => Date,
): Promise<OverrideOutcome> {
  const { changed, entry } = await mutateOverlay(j.capsuleDir, ch, now);
  if (!changed) return outcome(posture, { entry });
  const out = outcome(posture, { changed: true, entry, published: true });
  if (posture === OverridePosturePaused) {
    out.published = false;
    out.note = "recorded in the kept scene, not published: it governs this machine's resume, whose own publishes carry it into the capsule chain";
    tapOverride(r, j.wi, ch, posture, false);
    return out;
  }
  const bound = AbortSignal.timeout(overrideSeams.pushTimeoutMs);
  const pctx = signal ? AbortSignal.any([signal, bound]) : bound;
  let res: CommitPushResult;
  try {
    res = await commitPush(pctx, j.git, 'step override: ' + ch.step);
  } catch (err) {
    res = { sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: err as Error };
  }
  if (res.err) {
    out.published = false;
    out.note = `the overlay is written and its commit stands locally, but the chain push failed: ${msg(res.err)} — the next publish retries it`;
  } else if (!res.pushed) {
    out.published = false;
    out.note = 'the overlay is written and committed; the push reported nothing sent';
  }
  tapOverride(r, j.wi, ch, posture, out.published);
  return out;
}

/** applyOverrideBlocked: the change into the daemon-local pending record (the sealed scene is read-only and abandoned by the re-claim). */
export async function applyOverrideBlocked(r: RuntimeCore, wi: string, ch: OverrideChange, now?: () => Date): Promise<OverrideOutcome> {
  const { changed, entry } = await mutatePending(r, wi, ch, now);
  if (!changed) return outcome(OverridePostureBlocked, { entry });
  tapOverride(r, wi, ch, OverridePostureBlocked, false);
  return outcome(OverridePostureBlocked, {
    changed: true,
    entry,
    note: 'recorded locally; it lands with the next claim of the work item here (pf resume), which carries it into the fresh capsule',
  });
}

/**
 * mutatePending: the pending record's read-modify-write of wi's entry for
 * the change's step, under pendingMu. A clear also reaches the chain or
 * param the sealed capsule carries (read before the lock).
 */
export async function mutatePending(r: RuntimeCore, wi: string, ch: OverrideChange, now?: () => Date): Promise<{ changed: boolean; entry: StepOverride | null }> {
  let sealed = false;
  if ((ch.clearModels || (ch.clearParam ?? '') !== '') && (ch.sealedDir ?? '') !== '') {
    let ov: StepOverrides;
    try {
      ov = await readStepOverrides(ch.sealedDir!);
    } catch (err) {
      throw conflict(`the sealed capsule's overlay record does not read: ${msg(err)}`);
    }
    const e = ov.steps && Object.hasOwn(ov.steps, ch.step) ? ov.steps[ch.step] : null;
    if (e) {
      if (ch.clearModels) {
        sealed = e.models !== undefined && e.models !== null;
      } else {
        const p = e.params && Object.hasOwn(e.params, ch.clearParam!) ? e.params[ch.clearParam!] : null;
        sealed = !!p && !p.cleared;
      }
    }
  }
  return r.pendingMu.run(async () => {
    const entries = await readPendingOverrides(r);
    const cur = entries.get(wi) ?? {};
    const res = applyAspectAt(cur, ch, true, sealed, now);
    if (!res.changed) return res;
    entries.set(wi, cur);
    await writePendingOverrides(r, entries);
    return res;
  });
}

/** applyAspect: applyAspectAt on a capsule's record (not the pending one). */
export function applyAspect(entries: Record<string, StepOverride | null>, ch: OverrideChange, sealed: boolean, now?: () => Date): { changed: boolean; entry: StepOverride } {
  return applyAspectAt(entries, ch, false, sealed, now);
}

function sameChain(a: readonly string[] | null | undefined, b: readonly string[]): boolean {
  const x = a ?? [];
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

/**
 * applyAspectAt: the change's one aspect applied to the step's entry,
 * answering whether anything changed and the entry after. Every change
 * records its operator and time — a clear too. A param keeps the same
 * history per name; a clear leaves its tombstone. pendingRecord: the
 * entries are the daemon-local pending record (a tier clear then keeps
 * the tombstone the claim's merge applies). sealed (the pending record
 * only): the sealed capsule below carries the cleared chain or param.
 */
export function applyAspectAt(
  entries: Record<string, StepOverride | null>,
  ch: OverrideChange,
  pendingRecord: boolean,
  sealed: boolean,
  now?: () => Date,
): { changed: boolean; entry: StepOverride } {
  let e = Object.hasOwn(entries, ch.step) ? entries[ch.step] : null;
  if (!e) {
    e = {};
    setOwn(entries, ch.step, e);
  }
  const at = nowStamp(now);
  if (ch.models !== undefined && ch.models !== null) {
    if (sameChain(e.models, ch.models)) return { changed: false, entry: e };
    e.models = ch.models.length === 0 ? null : [...ch.models];
    e.models_by = ch.operator;
    e.models_at = at;
    e.models_cleared = false;
  } else if (ch.clearModels) {
    if ((e.models === undefined || e.models === null) && (!sealed || e.models_cleared)) return { changed: false, entry: e };
    e.models = null;
    e.models_by = ch.operator;
    e.models_at = at;
    e.models_cleared = sealed;
  } else if (ch.tier) {
    if (e.tier === ch.tier && !e.tier_cleared) return { changed: false, entry: e };
    e.tier = ch.tier;
    e.tier_by = ch.operator;
    e.tier_at = at;
    e.tier_cleared = false;
  } else if (ch.clearTier) {
    if (!e.tier && (!sealed || e.tier_cleared)) return { changed: false, entry: e };
    e.tier = '';
    e.tier_by = ch.operator;
    e.tier_at = at;
    e.tier_cleared = pendingRecord;
  } else if (ch.skip !== undefined && ch.skip !== null) {
    if (e.skip !== undefined && e.skip !== null && e.skip === ch.skip) return { changed: false, entry: e };
    e.skip = ch.skip;
    e.skip_by = ch.operator;
    e.skip_at = at;
  } else if (ch.param) {
    const cur = e.params && Object.hasOwn(e.params, ch.param.name) ? e.params[ch.param.name] : null;
    if (cur && !cur.cleared && (cur.value ?? '') === ch.param.value) return { changed: false, entry: e };
    if (!e.params) e.params = {};
    setOwn(e.params, ch.param.name, { value: ch.param.value, by: ch.operator, at });
  } else if ((ch.clearParam ?? '') !== '') {
    const p = e.params && Object.hasOwn(e.params, ch.clearParam!) ? e.params[ch.clearParam!] : null;
    if ((!p && !sealed) || (p && p.cleared)) return { changed: false, entry: e };
    if (!e.params) e.params = {};
    setOwn<ParamOverride | null>(e.params, ch.clearParam!, { by: ch.operator, at, cleared: true });
  }
  return { changed: true, entry: e };
}

/**
 * mutateOverlay: the capsule's read-modify-write of exactly one aspect of
 * one step's entry; an unchanged clear writes nothing.
 */
export async function mutateOverlay(capDir: string, ch: OverrideChange, now?: () => Date): Promise<{ changed: boolean; entry: StepOverride | null }> {
  let ov: StepOverrides;
  try {
    ov = await readStepOverrides(capDir);
  } catch (err) {
    throw conflict(`the overlay record of this capsule does not read: ${msg(err)}`);
  }
  const steps = (ov.steps ??= {});
  const res = applyAspect(steps, ch, false, now);
  if (!res.changed) return res;
  try {
    await writeStepOverrides(capDir, ov);
  } catch (err) {
    throw new PfError('DAEMON-500', `writing the overlay record failed (nothing was applied): ${msg(err)}`);
  }
  return res;
}

/**
 * tapOverride: the change as one event — operator, step, the new value,
 * and whether it reached the capsule chain.
 */
export function tapOverride(r: RuntimeCore, wi: string, ch: OverrideChange, posture: string, published: boolean): void {
  let kind = EventOverrideSet;
  let aspect = '';
  let value = '';
  let param = '';
  if (ch.models !== undefined && ch.models !== null) {
    aspect = 'models';
    value = ch.models.join(',');
  } else if (ch.clearModels) {
    [kind, aspect, value] = [EventOverrideClear, 'models', 'cleared'];
  } else if (ch.tier) {
    [aspect, value] = ['tier', ch.tier];
  } else if (ch.clearTier) {
    [kind, aspect, value] = [EventOverrideClear, 'tier', 'cleared'];
  } else if (ch.skip !== undefined && ch.skip !== null) {
    [aspect, value] = ['skip', String(ch.skip)];
    if (!ch.skip) kind = EventOverrideClear;
  } else if (ch.param) {
    [aspect, param, value] = ['param', ch.param.name, ch.param.value];
  } else if ((ch.clearParam ?? '') !== '') {
    [kind, aspect, param, value] = [EventOverrideClear, 'param', ch.clearParam!, 'cleared'];
  }
  const body: Record<string, unknown> = {
    step: ch.step,
    aspect,
    value,
    operator: ch.operator,
    posture,
    published,
    models: ch.models ?? null,
    note: "the step overlay changed; it governs the step's next dispatch",
  };
  if (param !== '') body['param'] = param;
  if (ch.tier) body['tier'] = ch.tier;
  r.cfg.eventTap?.(wi, kind, body);
}

/** equalCandidates: two chains naming the same candidates in order (nil equals empty). */
export function equalCandidates(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  return sameChain(a, b ?? []);
}

// ---------------------------------------------------------------------------
// The daemon-local pending record: work item id → per-step overlay entries
// recorded while the work item was held by no job, consumed by the next
// claim's scene preparation.

/** pending-step-overrides.json's shape: map[wi]map[step]*capsule.StepOverride. */
export const pendingOverridesFile = go.map(go.map(go.ptr(StepOverride)));

/** The pending record in memory (a null inner map = a nil entry the file carried). */
export type PendingRecord = Map<string, Record<string, StepOverride | null> | null>;

/** Runtime.pendingOverridesPath: <dataDir>/pending-step-overrides.json. */
export function pendingOverridesPath(r: RuntimeCore): string {
  return join(r.cfg.dataDir ?? '', 'pending-step-overrides.json');
}

/**
 * Runtime.readPendingOverrides: the whole record (empty when none); a torn
 * file is a loud error, never silently overwritten. The caller holds
 * pendingMu.
 */
export async function readPendingOverrides(r: RuntimeCore): Promise<PendingRecord> {
  let raw: string;
  try {
    raw = await readFile(pendingOverridesPath(r), 'utf8');
  } catch (err) {
    if (isNotExist(err)) return new Map();
    throw err;
  }
  let m: Record<string, Record<string, StepOverride | null> | null> | null | undefined;
  let cause: unknown;
  try {
    m = decode(pendingOverridesFile, raw) as typeof m;
  } catch (err) {
    cause = err;
  }
  if (cause !== undefined || m === null || m === undefined) {
    const why = cause !== undefined ? msg(cause) : 'the record is not a JSON object';
    throw new Error(`the pending step-override record does not parse (not overwriting it; fix or remove the file, then retry): ${why}`, { cause });
  }
  return new Map(Object.entries(m));
}

/** Runtime.writePendingOverrides: the whole record atomically (0600); an empty record removes the file. */
export async function writePendingOverrides(r: RuntimeCore, m: PendingRecord): Promise<void> {
  if (m.size === 0) {
    try {
      await unlink(pendingOverridesPath(r));
    } catch (err) {
      if (!isNotExist(err)) throw err;
    }
    return;
  }
  await writeAsync(pendingOverridesPath(r), Buffer.from(marshalIndent(pendingOverridesFile, m, '', '  ')), 0o600);
}

/** Runtime.savePendingOverrides: records wi's pending overlay entries. */
export function savePendingOverrides(r: RuntimeCore, wi: string, entries: Record<string, StepOverride | null> | null): Promise<void> {
  return r.pendingMu.run(async () => {
    const m = await readPendingOverrides(r);
    m.set(wi, entries);
    await writePendingOverrides(r, m);
  });
}

/** Runtime.PendingStepOverrides: wi's pending entries (null when none or when the record does not read). */
export function pendingStepOverrides(r: RuntimeCore, wi: string): Promise<Record<string, StepOverride | null> | null> {
  const id = canonicalID(r, wi) || wi;
  return r.pendingMu.run(async () => {
    try {
      return (await readPendingOverrides(r)).get(id) ?? null;
    } catch {
      return null;
    }
  });
}

/** Runtime.ManualModels: the work item's frozen `pf submit --models` list, null when none. */
export function manualModels(r: RuntimeCore, wi: string): Promise<string[] | null> {
  return loadManualModels(r, wi);
}

/** Runtime.StepTiersCatalog: the Host's live [step_tiers] catalog, null when none is configured. */
export function stepTiersCatalog(r: RuntimeCore): Map<string, string[]> | null {
  return r.cfg.stepTiers ? r.cfg.stepTiers() : null;
}

function isEmptyRecord(e: Record<string, unknown> | null | undefined): boolean {
  return !e || Object.keys(e).length === 0;
}

/**
 * writePendingStepOverrides: the claim's consumption of the pending
 * record, intent before action — the fresh capsule's overlay gains the
 * pending entries (aspect merge by time), the capsule is published at
 * once, and only that publish's success deletes the record's key. A
 * failed publish (or a crash before it) keeps the record for the next
 * claim; a record that cannot be read or merged fails the claim loudly.
 */
export async function writePendingStepOverrides(r: RuntimeCore, j: JobCore, signal: AbortSignal | null, commitPush: CommitPushFn): Promise<void> {
  let all: PendingRecord;
  try {
    all = await r.pendingMu.run(() => readPendingOverrides(r));
  } catch (err) {
    throw new Error(`reading the recorded step overrides of ${j.wi}: ${msg(err)}`, { cause: err });
  }
  let entries = all.get(j.wi) ?? null;
  if (isEmptyRecord(entries)) return;
  const rv = revalidatePendingTiers(r, j, entries!);
  entries = rv.entries;
  if (rv.dropped) await persistPendingOverrides(r, j.wi, entries);
  let ov: StepOverrides;
  try {
    ov = await readStepOverrides(j.capsuleDir);
  } catch (err) {
    throw new Error(`merging the recorded step overrides into the fresh capsule: ${msg(err)}`, { cause: err });
  }
  const merged = mergePendingAspects(ov, entries);
  try {
    await writeStepOverrides(j.capsuleDir, merged);
  } catch (err) {
    throw new Error(`writing the fresh capsule's step overrides: ${msg(err)}`, { cause: err });
  }
  if (!(await publish(signal, j, commitPush, 'step override: the pending record merged at claim', (perr) =>
    `runtime: ${j.wi}: the claim's publish of the merged step overrides failed (the pending record stays for the next claim; the job's publishes carry the merge): ${perr}\n`))) {
    return;
  }
  await clearPendingOverrides(r, j.wi);
}

/**
 * The claim's publish bounded by protocol.PushTimeout: true when the push
 * landed; else one stderr line (Go prints a nil error as <nil>).
 */
export async function publish(
  signal: AbortSignal | null,
  j: JobCore,
  commitPush: CommitPushFn,
  message: string,
  line: (perr: string) => string,
): Promise<boolean> {
  const bound = AbortSignal.timeout(PushTimeoutMs);
  const pctx = signal ? AbortSignal.any([signal, bound]) : bound;
  let res: CommitPushResult;
  try {
    res = await commitPush(pctx, j.git, message);
  } catch (err) {
    res = { sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: err as Error };
  }
  if (res.err || !res.pushed) {
    process.stderr.write(line(res.err ? msg(res.err) : '<nil>'));
    return false;
  }
  return true;
}

/** fmt.Sprint of a []workflow.ContractError: `[e1 e2]`. */
export function sprintContractErrors(errs: readonly ContractError[]): string {
  return '[' + errs.map(contractErrorText).join(' ') + ']';
}

/**
 * revalidatePendingTiers: drops every pending tier whose step the claim's
 * fresh lane snapshot does not declare (or every pending tier when the
 * snapshot does not read) and taps one step_tier_dropped event naming the
 * work item, the lane, the steps and their tiers. Models, skip and params
 * are never touched.
 */
export function revalidatePendingTiers(
  r: RuntimeCore,
  j: JobCore,
  entries: Record<string, StepOverride | null>,
): { entries: Record<string, StepOverride | null>; dropped: boolean } {
  const hasTier = Object.values(entries).some((e) => !!e && (!!e.tier || !!e.tier_cleared));
  if (!hasTier) return { entries, dropped: false };
  const { lane, errors } = loadLane(join(j.capsuleDir, DirWorkflows, j.bundleName));
  const byID = new Set(lane ? lane.steps.map((s) => s.id) : []);
  const droppedSteps: Array<{ step: string; tier: string }> = [];
  for (const [step, e] of Object.entries(entries)) {
    if (!e || (!e.tier && !e.tier_cleared)) continue;
    if (lane && byID.has(step)) continue;
    droppedSteps.push({ step, tier: e.tier ?? '' });
    e.tier = '';
    e.tier_by = '';
    e.tier_at = '';
    e.tier_cleared = false;
  }
  if (droppedSteps.length === 0) return { entries, dropped: false };
  droppedSteps.sort((a, b) => (a.step < b.step ? -1 : a.step > b.step ? 1 : 0));
  r.cfg.eventTap?.(j.wi, EventStepTierDropped, {
    work_item: j.wi,
    lane: j.bundleName,
    reason: lane ? 'step_missing' : 'lane_unreadable',
    steps: droppedSteps,
    lane_errors: sprintContractErrors(errors),
    note: 'a queued capability tier was not merged: the claim-time lane snapshot does not declare its step; set the tier again on a step of the lane the ticket now runs',
  });
  return { entries, dropped: true };
}

/**
 * persistPendingOverrides: rewrites wi's pending entry (deleting it when
 * nothing is left); a failure is one stderr line, left for the next
 * claim's judgment.
 */
export function persistPendingOverrides(r: RuntimeCore, wi: string, entries: Record<string, StepOverride | null>): Promise<void> {
  return r.pendingMu.run(async () => {
    let m: PendingRecord;
    try {
      m = await readPendingOverrides(r);
    } catch (err) {
      process.stderr.write(`runtime: ${wi}: re-reading the pending overlay record to drop an invalid tier failed (it is re-judged at the next claim): ${msg(err)}\n`);
      return;
    }
    if (Object.keys(entries).length === 0) m.delete(wi);
    else m.set(wi, entries);
    try {
      await writePendingOverrides(r, m);
    } catch (err) {
      process.stderr.write(`runtime: ${wi}: persisting the pending overlay record without an invalid tier failed (it is re-judged at the next claim): ${msg(err)}\n`);
    }
  });
}

/** Which aspects of a step's merged overlay entry the pending record supplied. */
export interface PendingAspects {
  models: boolean;
  tier: boolean;
  skip: boolean;
  /** some param of the step */
  params: boolean;
}

/**
 * mergePendingAspects: the pending entries merged over the capsule's
 * overlay record (ov itself, in place), per aspect by time — a pending
 * aspect applies unless it is earlier than the capsule's same aspect.
 */
export function mergePendingAspects(ov: StepOverrides, pending: Record<string, StepOverride | null> | null): StepOverrides {
  return mergePendingMarked(ov, pending).ov;
}

/**
 * MergedStepOverrides: the overlay the work item's next claim here would
 * carry — a copy of ov with the pending entries merged by the claim's own
 * rule — and per step which aspects came from pending (only steps with an
 * applied aspect are keyed).
 */
export function mergedStepOverrides(
  ov: StepOverrides,
  pending: Record<string, StepOverride | null> | null,
): { ov: StepOverrides; applied: Map<string, PendingAspects> } {
  const steps: Record<string, StepOverride | null> = {};
  for (const [id, e] of Object.entries(ov.steps ?? {})) {
    if (!e) continue;
    const c: StepOverride = { ...e };
    if (e.params) {
      const params: Record<string, ParamOverride | null> = {};
      for (const [name, p] of Object.entries(e.params)) if (p) setOwn(params, name, { ...p });
      c.params = params;
    }
    setOwn(steps, id, c);
  }
  return mergePendingMarked({ steps }, pending);
}

/** mergePendingMarked: mergePendingAspects answering, per step, which aspects pending supplied. */
export function mergePendingMarked(
  ov: StepOverrides,
  pending: Record<string, StepOverride | null> | null,
): { ov: StepOverrides; applied: Map<string, PendingAspects> } {
  const applied = new Map<string, PendingAspects>();
  const steps = (ov.steps ??= {});
  for (const [id, p] of Object.entries(pending ?? {})) {
    if (!p) continue;
    let e = Object.hasOwn(steps, id) ? steps[id] : null;
    if (!e) {
      e = {};
      setOwn(steps, id, e);
    }
    const a: PendingAspects = { models: false, tier: false, skip: false, params: false };
    if (((p.models !== undefined && p.models !== null) || p.models_cleared) && pendingAspectApplies(p.models_at ?? '', e.models_at ?? '')) {
      e.models = p.models_cleared ? null : p.models!.length === 0 ? null : [...p.models!];
      e.models_by = p.models_by;
      e.models_at = p.models_at;
      a.models = true;
    }
    if ((p.tier || p.tier_cleared) && pendingAspectApplies(p.tier_at ?? '', e.tier_at ?? '')) {
      e.tier = p.tier_cleared ? '' : p.tier;
      e.tier_by = p.tier_by;
      e.tier_at = p.tier_at;
      a.tier = true;
    }
    if (p.skip !== undefined && p.skip !== null && pendingAspectApplies(p.skip_at ?? '', e.skip_at ?? '')) {
      e.skip = p.skip;
      e.skip_by = p.skip_by;
      e.skip_at = p.skip_at;
      a.skip = true;
    }
    for (const [name, pp] of Object.entries(p.params ?? {})) {
      if (!pp) continue;
      const cur = e.params && Object.hasOwn(e.params, name) ? e.params[name] : null;
      if (!pendingAspectApplies(pp.at ?? '', cur?.at ?? '')) continue;
      if (!e.params) e.params = {};
      setOwn(e.params, name, { ...pp });
      a.params = true;
    }
    if (a.models || a.tier || a.skip || a.params) applied.set(id, a);
  }
  return { ov, applied };
}

/**
 * pendingAspectApplies: one aspect's recorded times compared parsed (RFC
 * 3339): the pending aspect applies unless it is earlier than the
 * capsule's. A capsule time that does not parse counts as older; a pending
 * one that does not parse as older than any timed capsule aspect.
 */
export function pendingAspectApplies(pendingAt: string, capsuleAt: string): boolean {
  const c = parseRFC3339Nano(capsuleAt);
  if (c === null) return true;
  const p = parseRFC3339Nano(pendingAt);
  if (p === null) return false;
  return !(p < c);
}

/**
 * clearPendingOverrides: drops wi's pending entries (a terminal close, or
 * the claim whose publish carried them). A record that does not read is
 * left alone; a failed write is one stderr line.
 */
export function clearPendingOverrides(r: RuntimeCore, wi: string): Promise<void> {
  return r.pendingMu.run(async () => {
    let m: PendingRecord;
    try {
      m = await readPendingOverrides(r);
    } catch {
      return;
    }
    if (!m.has(wi)) return;
    m.delete(wi);
    try {
      await writePendingOverrides(r, m);
    } catch (err) {
      process.stderr.write(`runtime: ${wi}: pending step-override record cleanup failed: ${msg(err)}\n`);
    }
  });
}
