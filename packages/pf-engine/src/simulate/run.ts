// Go: internal/polyforge/simulate/run.go — one scenario's run (polyforge#286 dev.29 D2e): the lane staged into a
// temporary capsule, the real driver (newDriver + run) over the stub step agent below, and the timeline its events
// and the stub's hand-offs make.

import { go, type GoType } from '@polyforge/pf-core/contract';
import type { Lane } from '@polyforge/pf-core/workflow';
import type { Expect, Scenario } from './scenario.ts';

// The bounds of one run (Options' zero values).
export const DefaultMaxDispatches = 200;
export const DefaultTimeoutMs = 30_000;

/** Options bound a run. */
export interface Options {
  /** caps the step dispatches (0 = DefaultMaxDispatches) */
  maxDispatches?: number;
  /** caps the wall time (0 = DefaultTimeoutMs) */
  timeoutMs?: number;
}

/** Event is one timeline entry (JSON keys as Go's tags). */
export interface Event {
  seq: number;
  kind: string;
  step: string;
  round?: number;
  resume?: boolean | null;
  status?: string;
  summary?: string;
  per_owner?: boolean;
  target?: string;
  count?: number | null;
  max?: number | null;
  class?: string;
  who?: string;
  why?: string;
  answer?: string;
  action?: string;
  reason?: string;
}

/** Result is one scenario's run (`pf workflows simulate`'s scenario entry). */
export interface Result {
  name: string;
  file: string;
  auto: string;
  ok: boolean;
  error: string;
  final: string;
  steps: string[];
  asks: number;
  rewinds: number;
  timeline: Event[];
  expect: Expect | null;
  mismatches: string[];
}

export const ExpectT: GoType<Expect> = go.struct<Expect>('simulate.Expect', () => [
  go.field('steps', go.slice(go.string), 'omitempty'),
  go.field('final', go.string, 'omitempty'),
  go.field('asks', go.ptr(go.int), 'omitempty'),
  go.field('rewinds', go.ptr(go.int), 'omitempty'),
]);

export const EventT: GoType<Event> = go.struct<Event>('simulate.Event', () => [
  go.field('seq', go.int),
  go.field('kind', go.string),
  go.field('step', go.string),
  go.field('round', go.int, 'omitempty'),
  go.field('resume', go.ptr(go.bool), 'omitempty'),
  go.field('status', go.string, 'omitempty'),
  go.field('summary', go.string, 'omitempty'),
  go.field('per_owner', go.bool, 'omitempty'),
  go.field('target', go.string, 'omitempty'),
  go.field('count', go.ptr(go.int), 'omitempty'),
  go.field('max', go.ptr(go.int), 'omitempty'),
  go.field('class', go.string, 'omitempty'),
  go.field('who', go.string, 'omitempty'),
  go.field('why', go.string, 'omitempty'),
  go.field('answer', go.string, 'omitempty'),
  go.field('action', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
]);

export const ResultT: GoType<Result> = go.struct<Result>('simulate.Result', () => [
  go.field('name', go.string),
  go.field('file', go.string),
  go.field('auto', go.string),
  go.field('ok', go.bool),
  go.field('error', go.string),
  go.field('final', go.string),
  go.field('steps', go.slice(go.string)),
  go.field('asks', go.int),
  go.field('rewinds', go.int),
  go.field('timeline', go.slice(EventT)),
  go.field('expect', go.ptr(ExpectT)),
  go.field('mismatches', go.slice(go.string)),
]);

/** Go: Run — runs the scenario sc on the loaded lane: validates it, then stages the lane into a temporary directory removed when it returns. */
export async function run(signal: AbortSignal, lane: Lane, sc: Scenario, opt: Options = {}): Promise<Result> {
  void signal;
  void lane;
  void sc;
  void opt;
  throw new Error('unimplemented: run');
}
