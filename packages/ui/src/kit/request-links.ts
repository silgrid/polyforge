// The page's short requests to its host — the transport's (pi-web.ts) and the pages' own (renderer/host-login.ts hostJson,
// file routes) — report through here: each reporter has its own `request` link, and an answer to any of them brings them
// all up, since the host answered. While one is down the host is asked something cheap at once on 「立即重试」, the
// system's network or the page coming back, and by itself on `probeMs` (the last repeating) from each probe's start, not
// its end: after a long outage a probe sent during it can sit in TCP's retransmit backoff well past the path's return,
// and only a fresh one notices that soon.
import { connectionLink } from './connection-status.ts';
import type { ConnectionLink } from './connection-status.ts';

/** Asks the host something cheap; resolves whether it answered (the probe's own request reports as any other). */
export type Probe = () => Promise<boolean>;

export const probeMs = [1_000, 2_000, 2_000];
/**
 * A probe's own time: long enough for a slow mobile link, and never longer than the gap to the next probe, so at most one is
 * in flight and probes never fill HTTP/1.1's six connections to the host while it is down.
 */
export const probeTimeoutMs = 2_000;

export type RequestReporter = {
  /** No answer from the host (`detail`: the cause as it came, for diagnosis). */
  down(detail: string): void;
  /** The reporter is gone (its transport closed): its link stops counting. */
  dispose(): void;
};

type Timers = { set(run: () => void, ms: number): unknown; clear(timer: unknown): void };

export class RequestLinks {
  private readonly reporters = new Set<{ link: ConnectionLink; probe: Probe; down: boolean }>();
  private readonly link: (retry: () => void) => ConnectionLink;
  private readonly timers: Timers;
  private timer: unknown;
  private tries = 0;

  constructor(link: (retry: () => void) => ConnectionLink, timers: Timers) {
    this.link = link;
    this.timers = timers;
  }

  reporter(probe: Probe): RequestReporter {
    const entry = { link: this.link(() => this.probeNow()), probe, down: false };
    this.reporters.add(entry);
    return {
      down: detail => {
        if (!this.reporters.has(entry)) return;
        entry.down = true;
        entry.link.down(detail);
        this.schedule();
      },
      dispose: () => {
        if (!this.reporters.delete(entry)) return;
        entry.link.dispose();
        if (!this.anyDown()) this.stop();
      },
    };
  }

  /** The host answered a request: every reporter's link is up. */
  answered() {
    for (const entry of this.reporters) {
      if (!entry.down) continue;
      entry.down = false;
      entry.link.up();
    }
    this.tries = 0;
    this.stop();
  }

  /** Asks the host now, while some reporter is down (the links' retry, the page coming back); the next one is scheduled. */
  probeNow() {
    this.stop();
    const entry = [...this.reporters].reverse().find(item => item.down);
    if (!entry) return;
    this.schedule();
    entry.probe().then(answered => answered, () => false).then(answered => { if (answered) this.answered(); });
  }

  private anyDown() {
    for (const entry of this.reporters) if (entry.down) return true;
    return false;
  }

  private schedule() {
    if (this.timer !== undefined || !this.anyDown()) return;
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      this.probeNow();
    }, probeMs[Math.min(this.tries++, probeMs.length - 1)]);
  }

  private stop() {
    if (this.timer === undefined) return;
    this.timers.clear(this.timer);
    this.timer = undefined;
  }
}

const page = new RequestLinks(retry => connectionLink('request', retry),
  { set: (run, ms) => setTimeout(run, ms), clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>) });

/** A reporter of the page's short requests; `probe` asks its host something cheap. */
export const requestReporter = (probe: Probe): RequestReporter => page.reporter(probe);
/** The host answered one of the page's short requests. */
export const requestAnswered = () => page.answered();
/** Asks the host now if some short request link is down (the page came back, the network changed). */
export const probeRequests = () => page.probeNow();
