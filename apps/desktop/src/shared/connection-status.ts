// The page's one connection state (polyforge#286 CONN-BAR, frozen in lanes/D29/CONN-BAR/interface.md): every link that
// talks to the host (the event stream, short requests, each session pane, each terminal, the Android app's shell, the
// system's network) reports only "down" or "up" here; the one bar at the top of the page (renderer/ConnectionBar.tsx)
// reads the union. No place draws its own network notice. Plain TS, no DOM: shared/ and renderer/ both report. The one
// link that does not report is the 调试 panel's own read (renderer/debug/DebugPanel.tsx): with the connection pool full it
// times out too, and the panel must not change what the page shows.

import { noteConnection } from './page-debug.ts';

export type ConnectionSource = 'stream' | 'request' | 'session' | 'terminal' | 'shell' | 'browser';

export interface ConnectionLink {
  /** This link lost the host (`detail`: the cause as it came, for diagnosis). Repeated: one outage. */
  down(detail?: string): void;
  /** The host answered this link again. */
  up(): void;
  /** The reporter is gone (unmounted, ended): as up, and its retry is dropped; it reports nothing any more. */
  dispose(): void;
}

export interface ConnectionSnapshot {
  /** Some link is down. */
  down: boolean;
  /** When this outage began (its first link down, on the store's clock); 0 while none is down. */
  since: number;
  /** The sources of the links down, each once. */
  sources: ConnectionSource[];
  /** Messages waiting to go (CONN-MSG's send queue). */
  pending: number;
  /** The first cause given by a link down, '' when none. */
  detail: string;
}

type Entry = { source: ConnectionSource; retry?: () => void; down: boolean; detail: string };

const up: ConnectionSnapshot = Object.freeze({ down: false, since: 0, sources: [], pending: 0, detail: '' }) as ConnectionSnapshot;

/** The store; the page has one (below), the unit tests their own with a clock of theirs. */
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

  /** Runs the retry of each link down at this moment, once; a retry that throws stops no other. */
  retry() {
    const due = [...this.entries].filter(entry => entry.down && entry.retry);
    for (const entry of due) {
      try {
        const result: unknown = entry.retry!();
        if (result instanceof Promise) result.catch(() => undefined);
      } catch { /* a retry keeps its link down when it fails */ }
    }
  }

  snapshot = (): ConnectionSnapshot => this.current;

  /**
   * How many times every link has come back up: a place whose read met the outage (and said nothing of it) reads again
   * when this moves on.
   */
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

// The page's store: a monotonic clock, so a changed wall clock does not shorten or lengthen the 3 s.
const page = new ConnectionStatus(() => performance.now());
// The 调试 panel's outage log (page-debug.ts): each change of what is down.
let lastDown = '';
page.subscribe(() => {
  const { down, sources } = page.snapshot();
  const now = down ? sources.join(' ') : '';
  if (now === lastDown) return;
  lastDown = now;
  noteConnection(down, sources);
});

/** One link per reporter (each session pane, each terminal has its own); `retry`: 「立即重试」 or the system back online. */
export const connectionLink = (source: ConnectionSource, retry?: () => void): ConnectionLink => page.link(source, retry);
/** Messages in the offline send queue (CONN-MSG), 0 = none. */
export const setPendingMessages = (count: number) => page.setPending(count);
/** The retry of each link down now, once (the bar's 「立即重试」, the window's online event). */
export const retryConnections = () => page.retry();
export const connectionSnapshot = (): ConnectionSnapshot => page.snapshot();
/** How many outages of the page have ended (ConnectionStatus.recovered); with subscribeConnection. */
export const connectionRecoveries = (): number => page.recovered();
export const subscribeConnection = (listener: () => void): (() => void) => page.subscribe(listener);
