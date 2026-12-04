// defaults.ts — Go: internal/polyforge/supervise/defaults.go (polyforge#286 dev.29 D3c).
//
// The global supervision bounds (daemon config / flags, v2-converge 2.4). The
// only per-step override is workflow.yaml budget.wall_minutes (an estimate:
// T = max(3 x wall_minutes, StepTimeout)); X and Y are global (polyforge#147
// deleted silence_minutes/tool_minutes). Durations are milliseconds; every
// Duration constant below keeps its Go name and holds milliseconds.

import { DefaultModelErrorGrace } from './rules.ts';
import { defaultSilence, type Granularity } from './translator.ts';

/**
 * The global supervision bounds. An absent or non-positive field takes the
 * documented default in fillDefaults (Go: Defaults.Fill).
 */
export interface Defaults {
  /** X. 0 = by the harness's declared output granularity (defaultSilence); non-zero applies to every harness. */
  silenceMs?: number;
  /** Y (default 30m, the #83 lesson). */
  toolMs?: number;
  /** T, cumulative per step (default 90m, the #117 lesson). */
  stepTimeoutMs?: number;
  /** N: the driver between steps (not waiting on a human) for longer than this is stalled (default 10m). */
  driverStallMs?: number;
  /** Rule 1's grace after an error-ended turn (default 1m). */
  modelErrorGraceMs?: number;
  /** How long a step process that asked the owner is kept resident for the reply (default DefaultAskWarmWindow). */
  askWarmWindowMs?: number;
  /** The Cell's automatic-reply switch for a low-star question card (polyforge#239); null/absent = unset (on). */
  askAutoReplyEnabled?: boolean | null;
  /** How long a low-star card may wait before the daemon answers it (default 30m; non-positive = the default). */
  askAutoReplyTimeoutMs?: number;
  /** The slow-model judgement's single-call bounds (polyforge#51; 0 = the documented defaults). */
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

/** Defaults after fillDefaults: every key present; silenceMs may stay 0 and askAutoReplyEnabled null. */
export type FilledDefaults = Required<Defaults>;

/** The documented warm window of a step awaiting the owner: ~15 minutes (owner ruling Q9). ms. */
export const DefaultAskWarmWindow = 15 * 60_000;

/** The documented wait after which a low-star question card is answered (polyforge#239). ms. */
export const DefaultAskAutoReplyTimeout = 30 * 60_000;

/** Rule 4's single-call latency bounds (polyforge#51), the [daemon] keys' documented defaults. ms. */
export const DefaultSlowModelMedianLatency = 60_000;
export const DefaultSlowModelP90Latency = 180_000;

/**
 * The least number of COMPLETED model calls the median/p90 of rule 4 is
 * judged on: below it the expiry is step_timeout_long_task.
 */
export const MinSlowModelCalls = 5;

/**
 * Go: Defaults.Fill — the defaults with every zero field replaced (silenceMs
 * stays 0: it is resolved per harness by silenceFor; askAutoReplyEnabled stays
 * as given).
 */
export function fillDefaults(d: Defaults): FilledDefaults {
  const pos = (v: number | undefined, def: number): number => (v !== undefined && v > 0 ? v : def);
  return {
    silenceMs: d.silenceMs ?? 0,
    toolMs: pos(d.toolMs, 30 * 60_000),
    stepTimeoutMs: pos(d.stepTimeoutMs, 90 * 60_000),
    driverStallMs: pos(d.driverStallMs, 10 * 60_000),
    modelErrorGraceMs: pos(d.modelErrorGraceMs, DefaultModelErrorGrace),
    askWarmWindowMs: pos(d.askWarmWindowMs, DefaultAskWarmWindow),
    askAutoReplyEnabled: d.askAutoReplyEnabled ?? null,
    askAutoReplyTimeoutMs: pos(d.askAutoReplyTimeoutMs, DefaultAskAutoReplyTimeout),
    slowModelMedianLatencyMs: pos(d.slowModelMedianLatencyMs, DefaultSlowModelMedianLatency),
    slowModelP90LatencyMs: pos(d.slowModelP90LatencyMs, DefaultSlowModelP90Latency),
  };
}

/** Go: Defaults.SilenceFor — X for a harness granularity, in ms. */
export function silenceFor(d: Defaults, g: Granularity): number {
  if (d.silenceMs !== undefined && d.silenceMs > 0) return d.silenceMs;
  return defaultSilence(g);
}
