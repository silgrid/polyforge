// feedback — the Host's resend of `pf feedback` reports the intake did not take yet (<data-dir>/feedback/outbox).
// One timer per station, not a Cell schedule: the outbox belongs to the Host, and a per-Cell schedule would send once
// per Cell. A look is a directory read; the network is used only when a report is due. Each report's wait between
// tries is kept in its own file, so a restart neither forgets nor hurries it.

import * as fb from '@polyforge/pf-core/feedback';

export const ResendLookMs = 60_000;

export interface ResenderDeps {
  dataDir: string;
  fetch: fb.Fetch;
  now(): Date;
  log(line: string): void;
}

export class FeedbackResender {
  readonly #d: ResenderDeps;
  readonly #root: string;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running: Promise<void> | null = null;

  constructor(deps: ResenderDeps) {
    this.#d = deps;
    this.#root = fb.feedbackRoot(deps.dataDir);
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.look(), ResendLookMs);
    this.#timer.unref();
    void this.look();
  }

  /** One look: the due reports tried once each (a look still running is awaited, not doubled). */
  look(): Promise<void> {
    if (this.#running !== null) return this.#running;
    if (!fb.outboxHasMail(this.#root)) return Promise.resolve();
    this.#running = (async () => {
      try {
        for (const r of await fb.flush(this.#root, { fetch: this.#d.fetch, now: this.#d.now })) {
          if (r.outcome.kind === 'sent') this.#d.log(`station: feedback ${r.id} sent (${r.outcome.accepted.work_item_slug})`);
          else if (r.outcome.kind === 'rejected') this.#d.log(`station: feedback ${r.id} refused by the intake: ${r.outcome.error}`);
        }
      } catch (err) {
        this.#d.log(`station: feedback resend: ${(err as Error).message}`);
      } finally {
        this.#running = null;
      }
    })();
    return this.#running;
  }

  /** Stops the timer; a try under way is not waited for: every file move is atomic, so cutting it short loses nothing. */
  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}
