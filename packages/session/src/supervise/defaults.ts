import { DefaultModelErrorGrace } from './rules.ts';
import type { Granularity } from '../parse/index.ts';
import { defaultSilence } from './translator.ts';

export interface Defaults {
  silenceMs?: number;
  toolMs?: number;
  stepTimeoutMs?: number;
  driverStallMs?: number;
  modelErrorGraceMs?: number;
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

export type FilledDefaults = Required<Defaults>;

export const DefaultSlowModelMedianLatency = 60_000;
export const DefaultSlowModelP90Latency = 180_000;

export const MinSlowModelCalls = 5;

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
