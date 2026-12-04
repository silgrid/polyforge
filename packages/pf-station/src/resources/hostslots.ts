// hostslots.ts — the two-level concurrency of a Host (polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/hostslots.go. Every Cell keeps its own queue and its own ceiling (the Host ceiling,
// lowered by the Cell's optional cell_max_concurrent_jobs); the Host ceiling bounds the SUM over all Cells. A Cell's
// dispatch takes its next entry through take: the Host counts every Cell's busy slots (running jobs — a paused job
// holds none — plus claims in flight) and, when more than one Cell could start something, admits them round-robin in
// profile order. No weights, no preemption; an empty Cell holds no slot; a lowered limit kills nothing. One-off tasks
// take no execution slot here (polyforge#74): the task bound (Go hostSlots.tasks) is the Host's own (E6/E8).
//
// Reach: station code only; no route serves it.

import type { JobQueue, QEntry } from './modes.ts';

/** The face of one serving Cell the Host gate reads (Go: the *Daemon fields hostslots.go reads). */
export interface SlotCell {
  /** Go d.profile() */
  profile(): string;
  /** Go d.executionDisabled(): the closed plane's reason, "" = open */
  executionDisabled(): string;
  /** Go d.q */
  readonly q: JobQueue;
}

/** Go hostSlots: the Host's ceiling over every Cell's execution slots. */
export class HostSlots {
  /** max is the Host ceiling; cells answers the serving Cells (Go h.servingDaemons). */
  constructor(max: number, cells: () => readonly SlotCell[]) {
    void max, cells;
  }
  /** Go Max */
  max(): number {
    throw new Error('unimplemented: HostSlots.max');
  }
  /** Go SetMax: running work is never stopped */
  setMax(n: number): void {
    void n;
    throw new Error('unimplemented: HostSlots.setMax');
  }
  /** Go take: d's next queue entry if the Host ceiling and the round-robin turn admit it (null = not now) */
  take(d: SlotCell): QEntry | null {
    void d;
    throw new Error('unimplemented: HostSlots.take');
  }
}

/** Go nextTurn: the first startable profile after last (wrapping); startable is sorted; "" = nobody can start. */
export function nextTurn(startable: readonly string[], last: string): string {
  void startable, last;
  throw new Error('unimplemented: nextTurn');
}
