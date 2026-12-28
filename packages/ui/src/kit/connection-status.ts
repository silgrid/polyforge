import { noteConnection } from './page-debug.ts';

export type ConnectionSource = 'stream' | 'request' | 'session' | 'terminal' | 'shell' | 'browser';

export interface ConnectionLink {
  down(detail?: string): void;
  up(): void;
  dispose(): void;
}

export interface ConnectionSnapshot {
  down: boolean;
  since: number;
  sources: ConnectionSource[];
  pending: number;
  detail: string;
}

type Entry = { source: ConnectionSource; retry?: () => void; down: boolean; detail: string };

const up: ConnectionSnapshot = Object.freeze({ down: false, since: 0, sources: [], pending: 0, detail: '' }) as ConnectionSnapshot;

export class ConnectionStatus {
  private readonly entries = new Set<Entry>();
  private readonly listeners = new Set<() => void>();
  private since = 0;
  private pending = 0;
  private recoveries = 0;
  private current: ConnectionSnapshot = up;
  private readonly clock: () => number;

  constructor(clock: () => number) { this.clock = clock; }

  link(source: ConnectionSource, retry?: () => void): ConnectionLink {
    const entry: Entry = { source, retry, down: false, detail: '' };
    this.entries.add(entry);
    const live = () => this.entries.has(entry);
    return {
      down: (detail = '') => {
        if (!live() || (entry.down && entry.detail === detail)) return;
        entry.down = true;
        entry.detail = detail;
        this.changed();
      },
      up: () => {
        if (!live() || !entry.down) return;
        entry.down = false;
        entry.detail = '';
        this.changed();
      },
      dispose: () => {
        if (!this.entries.delete(entry)) return;
        if (entry.down) this.changed();
      },
    };
  }

  setPending(count: number) {
    const next = Math.max(0, Math.trunc(count) || 0);
    if (next === this.pending) return;
    this.pending = next;
    this.changed();
  }

  retry() {
    const due = [...this.entries].filter(entry => entry.down && entry.retry);
    for (const entry of due) {
      try {
        const result: unknown = entry.retry!();
        if (result instanceof Promise) result.catch(() => undefined);
      } catch {}
    }
  }

  snapshot = (): ConnectionSnapshot => this.current;

  recovered = (): number => this.recoveries;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private changed() {
    const downs = [...this.entries].filter(entry => entry.down);
    if (!downs.length) this.since = 0;
    else if (!this.since) this.since = this.clock();
    const sources = [...new Set(downs.map(entry => entry.source))];
    const detail = downs.find(entry => entry.detail)?.detail ?? '';
    const before = this.current;
    if (before.down && !downs.length) this.recoveries++;
    if (before.down === downs.length > 0 && before.since === this.since && before.pending === this.pending &&
      before.detail === detail && before.sources.join(' ') === sources.join(' ')) return;
    this.current = { down: downs.length > 0, since: this.since, sources, pending: this.pending, detail };
    for (const listener of [...this.listeners]) listener();
  }
}

const page = new ConnectionStatus(() => performance.now());
let lastDown = '';
page.subscribe(() => {
  const { down, sources } = page.snapshot();
  const now = down ? sources.join(' ') : '';
  if (now === lastDown) return;
  lastDown = now;
  noteConnection(down, sources);
});

export const connectionLink = (source: ConnectionSource, retry?: () => void): ConnectionLink => page.link(source, retry);
export const setPendingMessages = (count: number) => page.setPending(count);
export const retryConnections = () => page.retry();
export const connectionSnapshot = (): ConnectionSnapshot => page.snapshot();
export const connectionRecoveries = (): number => page.recovered();
export const subscribeConnection = (listener: () => void): (() => void) => page.subscribe(listener);
