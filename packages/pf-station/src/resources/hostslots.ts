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

/** Go's string order (byte-wise over UTF-8, as sort.Strings and `<` on Go strings). */
function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Go hostSlots: the Host's ceiling over every Cell's execution slots. */
export class HostSlots {
  #max: number;
  /** the profile of the Cell that started work last (the round-robin cursor) */
  #last = '';
  readonly #cells: () => readonly SlotCell[];

  /** max is the Host ceiling; cells answers the serving Cells (Go h.servingDaemons). */
  constructor(max: number, cells: () => readonly SlotCell[]) {
    this.#max = max;
    this.#cells = cells;
  }
  /** Go Max */
  max(): number {
    return this.#max;
  }
  /** Go SetMax: running work is never stopped */
  setMax(n: number): void {
    this.#max = n;
  }
  /** Go take: d's next queue entry if the Host ceiling and the round-robin turn admit it (null = not now) */
  take(d: SlotCell): QEntry | null {
    const cells = this.#cells();
    // Go busyLocked: every Cell's running jobs and claims in flight; one-off tasks hold none (polyforge#74)
    let busy = 0;
    for (const c of cells) busy += c.q.busy();
    const startable: string[] = [];
    for (const c of cells) {
      // a Cell whose execution plane is closed keeps its queue but takes no turn: its turn would starve every other
      if (c.executionDisabled() === '' && c.q.startable() && !cellFull(c)) startable.push(c.profile());
    }
    startable.sort(byteCompare);
    if (busy >= this.#max || cellFull(d)) return null;
    const turn = nextTurn(startable, this.#last);
    if (turn !== '' && turn !== d.profile()) return null;
    const e = d.q.take();
    if (e !== null) this.#last = d.profile();
    return e;
  }
}

/** Go cellFullLocked: d's own ceiling (the Host's, lowered by cell_max_concurrent_jobs) is taken by its jobs. */
function cellFull(d: SlotCell): boolean {
  return d.q.busy() >= d.q.maxConcurrent();
}

/** Go nextTurn: the first startable profile after last (wrapping); startable is sorted; "" = nobody can start. */
export function nextTurn(startable: readonly string[], last: string): string {
  if (startable.length === 0) return '';
  for (const p of startable) if (byteCompare(p, last) > 0) return p;
  return startable[0]!;
}
