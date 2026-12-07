// The page's short requests to its host — the transport's (pi-web.ts) and the pages' own (renderer/host-login.ts hostJson,
// file routes) — report through here: each reporter has its own `request` link, and an answer to any of them brings them
// all up, since the host answered. While one is down the host is asked something cheap at once on 「立即重试」, the
// system's network or the page coming back, and by itself after `probeMs` (the last repeating).
import { connectionLink } from './connection-status.ts';
import type { ConnectionLink } from './connection-status.ts';

/** Asks the host something cheap; resolves whether it answered (the probe's own request reports as any other). */
export type Probe = () => Promise<boolean>;

export const probeMs = [2_000, 4_000, 8_000, 15_000];
/** A probe's own time: long enough for a slow mobile link, short enough to try again soon. */
export const probeTimeoutMs = 5_000;

export type RequestReporter = {
  /** No answer from the host (`detail`: the cause as it came, for diagnosis). */
  down(detail: string): void;
  /** The reporter is gone (its transport closed): its link no longer counts. */
  dispose(): void;
};

type Timers = { set(run: () => void, ms: number): unknown; clear(timer: unknown): void };

export class RequestLinks {
  private readonly reporters = new Set<{ link: ConnectionLink; probe: Probe; down: boolean }>();
  private readonly link: (retry: () => void) => ConnectionLink;
  private readonly timers: Timers;
  private timer: unknown;
  private tries = 0;
  private probing = false;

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

  /** Asks the host now, while some reporter is down (the links' retry, the page coming back). */
  probeNow() {
    this.stop();
    const entry = [...this.reporters].reverse().find(item => item.down);
    if (!entry || this.probing) return;
    this.probing = true;
    entry.probe().then(answered => answered, () => false).then(answered => {
      this.probing = false;
      if (answered) this.answered();
      else this.schedule();
    });
  }

  private anyDown() {
    for (const entry of this.reporters) if (entry.down) return true;
    return false;
  }

  private schedule() {
    if (this.timer !== undefined || this.probing || !this.anyDown()) return;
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
