// Probes start on a fixed beat, not after the last one ends: one sent in an outage can sit in TCP's backoff.
import { connectionLink } from './connection-status.ts';
import type { ConnectionLink } from './connection-status.ts';

export type Probe = () => Promise<boolean>;

export const probeMs = [1_000, 2_000, 2_000];
/** Never longer than the gap to the next probe, so probes cannot fill HTTP/1.1's six connections. */
export const probeTimeoutMs = 2_000;

export type RequestReporter = {
  down(detail: string): void;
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

  answered() {
    for (const entry of this.reporters) {
      if (!entry.down) continue;
      entry.down = false;
      entry.link.up();
    }
    this.tries = 0;
    this.stop();
  }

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

export const requestReporter = (probe: Probe): RequestReporter => page.reporter(probe);
export const requestAnswered = () => page.answered();
export const probeRequests = () => page.probeNow();
