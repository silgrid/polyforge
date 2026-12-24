export type SlotKind = 'job' | 'task' | 'heavy';
export interface GuardBus { publish(topic: string, kind: string, data: unknown): unknown }

type Waiter = {
  key: string;
  grant(): void;
  cancel(): void;
};

const jobHub = (key: string) => key.split('/', 1)[0]!;

class Pool {
  busy = new Set<string>();
  queue = new Map<string, Waiter>();
}

/** One command in the gate, as `pf ops status` lists it; `since` is when it got here, for a held one when it started. */
export interface GateRow { who: string; command: string; exclusive: boolean; since: string; wi?: string }

/**
 * Shared holders run together, an exclusive one runs alone. One queue in arrival order: a shared command that comes
 * after a waiting exclusive one stays behind it. A paused host still grants, or the steps it drains could not end.
 */
export class Gate {
  readonly #held = new Map<string, GateRow>();
  readonly #queue = new Map<string, Waiter & { row: GateRow }>();

  acquire(key: string, use: Omit<GateRow, 'since'>, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.#held.has(key) || this.#queue.has(key)) throw new Error('Already queued');
      const cancel = () => {
        signal?.removeEventListener('abort', cancel);
        this.#queue.delete(key);
        reject(signal?.aborted ? signal.reason : new Error('Released while queued'));
        // An exclusive command that leaves the queue lets those behind it go.
        this.#drain();
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.#queue.set(key, { key, cancel, row: { ...use, since: new Date().toISOString() }, grant() {
        signal?.removeEventListener('abort', cancel);
        resolve();
      } });
      this.#drain();
    });
  }

  release(key: string): void {
    this.#queue.get(key)?.cancel();
    if (this.#held.delete(key)) this.#drain();
  }

  snapshot(): { held: GateRow[]; waiting: GateRow[] } {
    return { held: [...this.#held.values()], waiting: [...this.#queue.values()].map(({ row }) => row) };
  }

  #drain(): void {
    for (const { key, row, grant } of this.#queue.values()) {
      if (row.exclusive ? this.#held.size : [...this.#held.values()].some(held => held.exclusive)) return;
      this.#queue.delete(key);
      this.#held.set(key, { ...row, since: new Date().toISOString() });
      grant();
    }
  }
}

/** One instance shared by all the host's hub connections. */
export class Slots {
  #paused = false;
  #lastHub = '';
  readonly #hubLimits = new Map<string, number>();
  readonly #limits: Record<SlotKind, number>;
  readonly #bus?: GuardBus;
  /** Taken before a heavy slot and given back after it: a holder of a heavy slot never waits here. */
  readonly gate = new Gate();
  readonly #pools = { job: new Pool(), task: new Pool(), heavy: new Pool() };

  constructor(limits: Record<SlotKind, number>, bus?: GuardBus) {
    this.#limits = { ...limits };
    this.#bus = bus;
  }

  max(kind: SlotKind) { return this.#limits[kind]; }

  setMax(kind: SlotKind, limit: number) {
    this.#limits[kind] = limit;
    this.#drain(kind);
  }

  hubMax(hub: string) {
    const host = this.max('job');
    return Math.min(host, this.#hubLimits.get(hub) ?? host);
  }

  setHubMax(hub: string, limit: number) {
    if (limit > 0) this.#hubLimits.set(hub, limit);
    else this.#hubLimits.delete(hub);
    this.#drain('job');
  }

  waitingJobs(hub: string) {
    const prefix = `${hub}/`;
    return [...this.#pools.job.queue.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  }

  #full(hub: string) {
    let running = 0;
    for (const key of this.#pools.job.busy) if (jobHub(key) === hub) running++;
    return running >= this.hubMax(hub);
  }

  #nextJob() {
    const first = new Map<string, Waiter>();
    for (const waiter of this.#pools.job.queue.values()) {
      const hub = jobHub(waiter.key);
      if (!first.has(hub)) first.set(hub, waiter);
    }
    const runnable = [...first.keys()].filter(hub => !this.#full(hub)).sort();
    const next = runnable.find(hub => hub > this.#lastHub) ?? runnable[0];
    return next === undefined ? undefined : first.get(next);
  }

  tryAcquire(kind: SlotKind, key: string): boolean {
    const { busy, queue } = this.#pools[kind];
    if (busy.has(key)) return true;
    if (this.#paused || busy.size >= this.max(kind)) return false;
    if (kind === 'job') {
      const hub = jobHub(key);
      // Queued jobs can only remain with host capacity free if their hubs are full.
      if (this.#full(hub)) return false;
      this.#lastHub = hub;
    } else if (queue.size) return false;
    busy.add(key);
    this.#bus?.publish('host', 'slots.changed', { paused: false, kind, running: busy.size });
    return true;
  }

  acquire(kind: SlotKind, key: string, signal?: AbortSignal): Promise<void> {
    const pool = this.#pools[kind];
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (pool.busy.has(key)) return resolve();
      if (pool.queue.has(key)) throw new Error('Already queued');
      const cancel = () => {
        pool.queue.delete(key);
        reject(signal?.reason ?? new Error('Released while queued'));
        signal?.removeEventListener('abort', cancel);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      pool.queue.set(key, { key, cancel, grant() {
        signal?.removeEventListener('abort', cancel);
        resolve();
      } });
      this.#drain(kind);
    });
  }

  release(kind: SlotKind, key: string): void {
    const pool = this.#pools[kind];
    pool.queue.get(key)?.cancel();
    if (pool.busy.delete(key)) this.#drain(kind);
  }

  snapshot() {
    const { job, task, heavy } = this.#pools;
    return { paused: this.#paused, job: job.busy.size, task: task.busy.size, heavy: heavy.busy.size };
  }

  pause(): { running: number } {
    this.#paused = true;
    const running = Object.values(this.#pools).reduce((n, pool) => n + pool.busy.size, 0);
    this.#bus?.publish('host', 'slots.changed', { paused: true, running });
    return { running };
  }

  resume(): void {
    this.#paused = false;
    for (const kind of Object.keys(this.#pools) as SlotKind[]) this.#drain(kind);
  }

  #drain(kind: SlotKind): void {
    const { busy, queue } = this.#pools[kind];
    while (!this.#paused && busy.size < this.#limits[kind] && queue.size) {
      const waiter = kind === 'job' ? this.#nextJob() : queue.values().next().value;
      if (!waiter) break;
      if (kind === 'job') this.#lastHub = jobHub(waiter.key);
      queue.delete(waiter.key);
      busy.add(waiter.key);
      waiter.grant();
    }
    this.#bus?.publish('host', 'slots.changed', { paused: this.#paused, kind, running: busy.size });
  }
}
