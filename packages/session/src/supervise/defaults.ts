// The global supervision bounds, in milliseconds. The only per-step override is workflow.yaml budget.wall_minutes:
// T = max(3 x wall_minutes, StepTimeout).

import { DefaultModelErrorGrace } from './rules.ts';
import type { Granularity } from '../parse/index.ts';
import { defaultSilence } from './translator.ts';

/** An absent or non-positive field takes the documented default (fillDefaults). */
export interface Defaults {
  /** X. 0 = by the harness's declared output granularity (defaultSilence); non-zero applies to every harness. */
  silenceMs?: number;
  /** Y (default 30m). */
  toolMs?: number;
  /** T, cumulative per step (default 90m). */
  stepTimeoutMs?: number;
  /** N: the driver between steps for longer than this is stalled (default 10m). */
  driverStallMs?: number;
  /** Rule 1's grace after an error-ended turn (default 1m). */
  modelErrorGraceMs?: number;
  /** The slow-model judgement's single-call bounds (0 = the documented defaults). */
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

/** Defaults after fillDefaults: every key present; silenceMs may stay 0. */
export type FilledDefaults = Required<Defaults>;

/** Rule 4's single-call latency bounds. */
export const DefaultSlowModelMedianLatency = 60_000;
export const DefaultSlowModelP90Latency = 180_000;

/** Completed model calls: below this many the expiry is step_timeout_long_task. */
export const MinSlowModelCalls = 5;

/** silenceMs stays 0: silenceFor resolves it per harness. */
export function fillDefaults(d: Defaults): FilledDefaults {
  const pos = (v: number | undefined, def: number): number => (v !== undefined && v > 0 ? v : def);
  return {
    silenceMs: d.silenceMs ?? 0,
    toolMs: pos(d.toolMs, 30 * 60_000),
    stepTimeoutMs: pos(d.stepTimeoutMs, 90 * 60_000),
    driverStallMs: pos(d.driverStallMs, 10 * 60_000),
    modelErrorGraceMs: pos(d.modelErrorGraceMs, DefaultModelErrorGrace),
    slowModelMedianLatencyMs: pos(d.slowModelMedianLatencyMs, DefaultSlowModelMedianLatency),
    slowModelP90LatencyMs: pos(d.slowModelP90LatencyMs, DefaultSlowModelP90Latency),
  };
}

export function silenceFor(d: Defaults, g: Granularity): number {
  if (d.silenceMs !== undefined && d.silenceMs > 0) return d.silenceMs;
  return defaultSilence(g);
}
