// runkit.ts — the Go driver tests' fake spawner for the interaction lane's whole-Run ports (polyforge#286 dev.29
// D2d; Go: internal/polyforge/driver/driver_test.go:30-170 fakeEntry/fakeRun/fakeSpawner, relay_test.go:41-75 the
// run's message face). A script entry answers one dispatch: a hand-off result, an error, or a hold until the
// signal or a Terminate; a held run takes owner messages like the production run (its delivery watch is D2b's).

import type { driver } from '../../src/seams/index.ts';
import { DispositionStarted, type Delivery } from '../../../session/src/index.ts';
import { messageText, type Message } from '../../../session/src/spawn/index.ts';
import { newDeliveryWatch, type DeliveryWatch } from '../../src/driver/prompt/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import type { Handoff } from '../../src/stepcall/index.ts';

/** Go: fakeEntry. */
export interface FakeEntry {
  /** the dispatch's result (a hand-off); absent = the wait answers err */
  res?: Partial<driver.StepResult> | null;
  err?: Error;
  /** block wait until the signal aborts or terminate */
  hold?: boolean;
  cancelErr?: Error;
  spawnErr?: Error;
  act?: () => void | Promise<void>;
  /** the harness's word at a message's acceptance ('' = started) */
  disposition?: string;
  /** sendMessage refuses with it */
  refuse?: Error;
}

/** Go: handoffOf(status, reason). */
export function handoffOf(status: string, reason = ''): Handoff {
  return { status, reason };
}

/** Go: done(output) — a `done` hand-off. */
export function done(): FakeEntry {
  return { res: { handoff: handoffOf('done') } };
}

/** Go: gateFAIL — a `fail` hand-off. */
export function gateFAIL(): FakeEntry {
  return { res: { handoff: handoffOf('fail', 'tests red') } };
}

/** Go: piUserMessage — the pi user message_start record that carries a delivered message's text. */
export function piUserMessage(m: Message): string {
  return JSON.stringify({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: messageText(m) }] } });
}

/** Go: fakeRun. */
export class FakeRun implements driver.StepRun {
  readonly sp: driver.StepSpawn;
  readonly e: FakeEntry;
  term = false;
  readonly sent: Message[] = [];
  readonly watch: DeliveryWatch;
  readonly #rel = Promise.withResolvers<void>();

  constructor(sp: driver.StepSpawn, e: FakeEntry) {
    this.sp = sp;
    this.e = e;
    this.watch = newDeliveryWatch(sp.harness ?? '');
  }

  async wait(signal: AbortSignal): Promise<driver.StepResult> {
    if (this.e.hold) {
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await Promise.race([aborted, this.#rel.promise]);
      if (signal.aborted && !this.term) throw this.e.cancelErr ?? signal.reason;
    }
    if (this.e.act) await this.e.act();
    if (!this.e.res) throw this.e.err ?? new Error('fake run: no result');
    const r = this.e.res;
    return {
      wiID: r.wiID || (this.sp.wiID ?? ''),
      stepID: r.stepID || (this.sp.stepID ?? ''),
      spawnN: r.spawnN || (this.sp.spawnN ?? 0),
      outcome: r.outcome ?? ('' as driver.StepResult['outcome']),
      output: r.output ?? null,
      blocker: r.blocker ?? null,
      intent: r.intent ?? null,
      submittedAt: r.submittedAt ?? null,
      handoff: r.handoff ?? null,
      handoffCall: r.handoffCall ?? 0,
    };
  }

  /** Go: close(run.rel) — a held wait goes on to its result. */
  release(): void {
    this.#rel.resolve();
  }

  terminated(): boolean {
    return this.term;
  }

  async terminate(_boundMs: number): Promise<void> {
    this.term = true;
    this.#rel.resolve();
  }

  async sendMessage(_signal: AbortSignal, m: Message): Promise<Delivery> {
    if (this.e.refuse) throw this.e.refuse;
    this.sent.push(m);
    const commandID = `pf-msg-${String(this.sp.spawnN ?? 0)}-${this.sent.length}`;
    const disposition = this.e.disposition || DispositionStarted;
    if (disposition === DispositionStarted) this.watch.feed(piUserMessage(m));
    return { commandID, disposition };
  }

  /**
   * Proofs set behind the watch's back (Go writes `run.watch.markers[key] = true` without a notify): confirmed()
   * answers them, nothing wakes the loop.
   */
  readonly silent = new Set<string>();

  deliveryWatch(): DeliveryWatch {
    if (this.silent.size === 0) return this.watch;
    const w = this.watch;
    const silent = this.silent;
    return {
      harness: w.harness,
      notify: w.notify,
      feed: (line: string) => w.feed(line),
      turnStarted: () => w.turnStarted(),
      confirmed: (key: string, commandID: string) => (silent.has(key) ? 'user_message' : w.confirmed(key, commandID)),
    } as unknown as DeliveryWatch;
  }

  carriedMessages(): capsule.AskLine[] | null {
    return this.sp.ownerMessages ?? null;
  }
}

/** Go: fakeSpawner. */
export class FakeSpawner implements driver.StepSpawner {
  readonly spawns: driver.StepSpawn[] = [];
  readonly runs: FakeRun[] = [];
  script: FakeEntry[];

  constructor(script: FakeEntry[] = []) {
    this.script = script;
  }

  async spawnStep(_signal: AbortSignal, sp: driver.StepSpawn): Promise<driver.StepRun> {
    const e = this.script.shift();
    if (!e) throw new Error(`fake spawner: script exhausted (step "${sp.stepID ?? ''}", spawn ${String(sp.spawnN ?? 0)})`);
    this.spawns.push(sp);
    if (e.spawnErr) throw e.spawnErr;
    const run = new FakeRun(sp, e);
    this.runs.push(run);
    return run;
  }

  /** Go: dispatched — "<step>@<n>(resume=<bool>)" per spawn. */
  dispatched(): string[] {
    return this.spawns.map((sp) => `${sp.stepID ?? ''}@${String(sp.spawnN ?? 0)}(resume=${String(sp.resume ?? false)})`);
  }

  spawnAt(i: number): driver.StepSpawn {
    return this.spawns[i]!;
  }
}
