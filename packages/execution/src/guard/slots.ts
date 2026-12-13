export type SlotKind = 'job' | 'task' | 'heavy';
export interface GuardBus { publish(topic: string, kind: string, data: unknown): unknown }

type Waiter = {
  key: string;
  grant(): void;
  cancel(): void;
};

class Pool {
  busy = new Set<string>();
  queue = new Map<string, Waiter>();
}

/** One instance shared by all the host's hub connections. */
export class Slots {
  #paused = false;
  readonly #limits: Record<SlotKind, number>;
  readonly #bus?: GuardBus;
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

  tryAcquire(kind: SlotKind, key: string): boolean {
    const { busy, queue } = this.#pools[kind];
    if (busy.has(key)) return true;
    if (this.#paused || queue.size || busy.size >= this.max(kind)) return false;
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
    for (const waiter of queue.values()) {
      if (this.#paused || busy.size >= this.#limits[kind]) break;
      queue.delete(waiter.key);
      busy.add(waiter.key);
      waiter.grant();
    }
    this.#bus?.publish('host', 'slots.changed', { paused: this.#paused, kind, running: busy.size });
  }
}
