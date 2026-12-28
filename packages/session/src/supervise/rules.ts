// Pure: a snapshot, a clock reading and the bounds in, at most one verdict out. When several rules fire at once the
// lowest-numbered one wins. Durations are milliseconds; the evidence texts print them in Go's time.Duration form (1m30s),
// so every failure record reads the same.

import { diagnosticString } from '@polyforge/kernel';
import { elapsed } from '../record-time.ts';
import {
  CauseEndedWithoutResult,
  CauseHarnessSilent,
  CauseModelError,
  CauseModelHung,
  CauseStepTimeoutLongTask,
  CauseStepTimeoutSlowModel,
  CauseToolHung,
  type Cause,
  type StepDead,
  type Thresholds,
} from './contract.ts';
import { DefaultSlowModelMedianLatency, DefaultSlowModelP90Latency, MinSlowModelCalls } from './defaults.ts';
import { clockStart, stalestTool, type Snapshot } from './tracker.ts';

/** Rule 1's grace after an ended turn (error or ok) with no hand-off, ms. */
export const DefaultModelErrorGrace = 60_000;

const MS = 1_000_000n; // ns per ms
const SECOND = 1_000_000_000n;
const MAX_NS = (1n << 63n) - 1n;
const MIN_NS = -(1n << 63n);

/** In int64 nanoseconds, saturating. */
function nsOf(ms: number): bigint {
  if (!Number.isFinite(ms)) return ms > 0 ? MAX_NS : MIN_NS;
  const ns = BigInt(Math.round(ms * 1e6));
  return ns > MAX_NS ? MAX_NS : ns < MIN_NS ? MIN_NS : ns;
}

/** Halfway values round away from zero; overflow saturates. */
function roundNs(d: bigint, m: bigint): bigint {
  if (m <= 0n) return d;
  let r = d % m;
  if (d < 0n) {
    r = -r;
    if (r + r < m) return d + r;
    const d1 = d - m + r;
    return d1 < d && d1 >= MIN_NS ? d1 : MIN_NS;
  }
  if (r + r < m) return d - r;
  const d1 = d + m - r;
  return d1 > d && d1 <= MAX_NS ? d1 : MAX_NS;
}

function dur(ms: number, round: bigint = 1n): string {
  return elapsed(roundNs(nsOf(ms), round));
}

/** Infinity with `t` undefined, so it is past every bound. */
function since(now: Date, t: Date | undefined): number {
  return t === undefined ? Number.POSITIVE_INFINITY : now.getTime() - t.getTime();
}

function th0(v: number | undefined): number {
  return v ?? 0;
}

type Dead = (c: Cause, evidence: string) => StepDead;

function deadFor(s: Snapshot): Dead {
  return (cause, evidence) => ({ kind: 'step_dead', step: s.step, spawnN: s.spawnN, cause, evidence });
}

/**
 * null: healthy, or not judgeable (not begun, or the process already exited: the driver owns exits). graceMs <= 0 takes
 * DefaultModelErrorGrace.
 */
export function judge(s: Snapshot, now: Date, graceMs: number): StepDead | null {
  if (!s.begun || s.exit !== null) return null;
  if (graceMs <= 0) graceMs = DefaultModelErrorGrace;
  const th = s.thresholds;
  const dead = deadFor(s);
  const age = now.getTime() - s.startedAt.getTime();

  const v0 = judgeRule0(s, dead, age);
  if (v0 !== null) return v0;
  // 1: model_error — the turn ended on an error and no result followed.
  if (s.turnError && since(now, s.turnErrAt) >= graceMs) {
    const v = dead(
      CauseModelError,
      `turn ended with an error ${dur(since(now, s.turnErrAt), SECOND)} ago and no \`pf step handoff\` followed within the ${dur(graceMs, SECOND)} grace: ${s.turnErrText}`,
    );
    v.turnError = s.turnErrText;
    return v;
  }
  // 1b: ended_without_result — the turn ended normally and no result file
  // followed within the grace: the agent stopped without delivering.
  if (s.turnEnded && !s.turnError && s.turnEndedAt !== undefined && since(now, s.turnEndedAt) >= graceMs) {
    return dead(
      CauseEndedWithoutResult,
      `turn ended normally ${dur(since(now, s.turnEndedAt), SECOND)} ago and no \`pf step handoff\` followed within the ${dur(graceMs, SECOND)} grace`,
    );
  }
  const v23 = judgeRules23(s, now, dead);
  if (v23 !== null) return v23;
  // 4: step_timeout — CUMULATIVE step runtime over T.
  const stepTimeout = th0(th.stepTimeoutMs);
  if (stepTimeout > 0) {
    const prior = th0(th.priorRuntimeMs);
    const total = prior + age;
    if (total >= stepTimeout) {
      const lat = s.modelCallLatenciesMs;
      const cause = slowModelOwnsTimeout(age, lat, th) ? CauseStepTimeoutSlowModel : CauseStepTimeoutLongTask;
      const { median, p90 } = slowLatencyThresholds(th);
      return dead(
        cause,
        `step ran ${dur(total, SECOND)} cumulatively (${dur(prior, SECOND)} before this dispatch + ${dur(age, SECOND)} now), bound ${dur(stepTimeout, SECOND)}; this dispatch ran ${percentOf(age, stepTimeout)}% of the bound and completed ${lat.length} model calls (median ${dur(medianDuration(lat), MS)}, p90 ${dur(p90Duration(lat), MS)}); the slow-model cause needs at least 50% of the bound and, from at least ${MinSlowModelCalls} completed calls, a median over ${dur(median)} or a p90 over ${dur(p90)}`,
      );
    }
  }
  return null;
}

/** The task lane's rules: 0, 2 and 3 only. Rules 1, 1b and 4 are for a step. */
export function judgeTask(s: Snapshot, now: Date): StepDead | null {
  if (!s.begun || s.exit !== null) return null;
  const dead = deadFor(s);
  const v0 = judgeRule0(s, dead, now.getTime() - s.startedAt.getTime());
  if (v0 !== null) return v0;
  return judgeRules23(s, now, dead);
}

function judgeRule0(s: Snapshot, dead: Dead, age: number): StepDead | null {
  const silence = th0(s.thresholds.silenceMs);
  // 0: harness_silent — nothing but silence (or UI noise) since dispatch.
  if (silence > 0 && s.workSignals === 0 && age >= silence) {
    return dead(
      CauseHarnessSilent,
      `no work-class signal within ${dur(silence, SECOND)} of dispatch (${s.noiseCount} non-work records seen: UI chatter and echoes never count as work)`,
    );
  }
  return null;
}

function judgeRules23(s: Snapshot, now: Date, dead: Dead): StepDead | null {
  const silence = th0(s.thresholds.silenceMs);
  const toolBound = th0(s.thresholds.toolMs);
  // 2: model_hung — waiting for the model, no output for X.
  if (silence > 0 && s.waiting) {
    let from = s.waitingSince;
    if (s.lastOutput !== undefined && (from === undefined || s.lastOutput.getTime() > from.getTime())) from = s.lastOutput;
    const quiet = since(now, from);
    if (quiet >= silence) {
      return dead(CauseModelHung, `waiting for the model for ${dur(quiet, SECOND)} with no output (bound ${dur(silence, SECOND)})`);
    }
  }
  // 3: tool_hung — one tool running longer than Y; a sub-agent call (one
  // reporting inner activity) silent for longer than Y since its newest inner
  // record, however long it ran in total.
  const tool = stalestTool(s);
  if (toolBound > 0 && tool !== null) {
    const run = now.getTime() - clockStart(tool).getTime();
    if (run >= toolBound) {
      if (tool.lastActive === undefined) {
        return dead(
          CauseToolHung,
          `tool ${diagnosticString(tool.name)} still running after ${dur(run, SECOND)} (bound ${dur(toolBound, SECOND)}); args: ${tool.args}`,
        );
      }
      return dead(
        CauseToolHung,
        `sub-agent call ${diagnosticString(tool.name)} silent for ${dur(run, SECOND)} since its last inner activity, running ${dur(now.getTime() - tool.since.getTime(), SECOND)} in total (bound ${dur(toolBound, SECOND)}); args: ${tool.args}`,
      );
    }
  }
  return null;
}

/**
 * The dispatch running when the cumulative T runs out is the slow-model cause only when it ran at least half of T itself
 * and its completed model calls were individually slow: at least MinSlowModelCalls of them, with the median or the p90
 * over its bound. Every other expiry is step_timeout_long_task.
 */
export function slowModelOwnsTimeout(ageMs: number, latenciesMs: readonly number[], th: Thresholds): boolean {
  if (ageMs <= 0 || 2 * ageMs < th0(th.stepTimeoutMs)) return false;
  if (latenciesMs.length < MinSlowModelCalls) return false;
  const { median, p90 } = slowLatencyThresholds(th);
  return medianDuration(latenciesMs) > median || p90Duration(latenciesMs) > p90;
}

export function slowLatencyThresholds(th: Thresholds): { median: number; p90: number } {
  let median = th0(th.slowModelMedianLatencyMs);
  let p90 = th0(th.slowModelP90LatencyMs);
  if (median <= 0) median = DefaultSlowModelMedianLatency;
  if (p90 <= 0) p90 = DefaultSlowModelP90Latency;
  return { median, p90 };
}

/** 0 for none. */
export function medianDuration(l: readonly number[]): number {
  if (l.length === 0) return 0;
  const s = [...l].sort((a, b) => a - b);
  const n = s.length;
  if (n % 2 === 1) return s[(n - 1) / 2]!;
  return (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

/** Nearest rank; 0 for none. */
export function p90Duration(l: readonly number[]): number {
  if (l.length === 0) return 0;
  const s = [...l].sort((a, b) => a - b);
  const idx = Math.floor((s.length * 9 + 9) / 10) - 1; // ceil(0.9·n) - 1, in ints
  return s[idx]!;
}

export function percentOf(partMs: number, wholeMs: number): number {
  if (wholeMs <= 0) return 0;
  return Math.trunc((partMs / wholeMs) * 100);
}
