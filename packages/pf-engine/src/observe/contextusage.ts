// contextusage.ts — Go: internal/polyforge/observe/contextusage.go (polyforge#286 dev.29 D3d): the running step
// session's context usage — the tokens the current dispatch's conversation fills, counted from the session
// transcript its harness writes the way the chat header counts an interactive session (sessionjsonl
// ContextReader), with the model id and the transcript timestamp the count was taken from.
//
// Each dispatch owns one ContextSource, built at step_started from the fact's immutable values and published with
// the dispatch state, so a new step reads its own session and a dispatch's end drops the reading. It is read on
// demand by the status and watch faces; reads of one source run one at a time (Go: the source's own lock) and fold
// only the bytes the harness appended since the previous read. It carries only tokens/window/percent, the model id
// and as_of — no transcript content, no credential.

import type { protocol } from '@polyforge/pf-core/contract';
import * as harness from '@polyforge/pf-core/harness';
import { contextUsage, newContextReader, type ContextReader } from '../sessionjsonl/index.ts';
import type { StepStarted } from '../supervise/index.ts';
import type { LocateLive } from './monitor.ts';

/** Go: contextSource — one dispatch's context-usage reader. */
export class ContextSource {
  readonly #capsuleDir: string;
  readonly #spawnAt: Date | undefined;
  readonly #harness: string;
  readonly #session: string;
  readonly #locate: LocateLive | null;
  /** the located live transcript ("" until found) */
  #path = '';
  readonly #reader: ContextReader;
  #tail: Promise<unknown> = Promise.resolve();

  /**
   * Go: newContextSource — a resumed pi dispatch appends to the capsule transcript the fact names; every other
   * dispatch's live transcript is located on demand.
   */
  constructor(capsuleDir: string, f: StepStarted, locate: LocateLive | null) {
    const h = (f.harness === '' ? harness.Pi : f.harness) === harness.Claude ? harness.Claude : harness.Pi; // Go harness.Of
    this.#capsuleDir = capsuleDir;
    this.#spawnAt = f.startedAt;
    this.#harness = f.harness;
    this.#session = f.harnessSession ?? '';
    this.#locate = locate;
    this.#reader = newContextReader(h);
    if (f.resumed && h !== harness.Claude) this.#path = f.transcriptPath ?? '';
  }

  /**
   * Go: read — the dispatch's context usage; null when nothing is known. windows are the context windows the harness
   * reported per model (Snapshot.contextWindows): the session model's window, when reported, is carried with the
   * percent of it the tokens fill.
   */
  read(windows: ReadonlyMap<string, number> | null): Promise<protocol.ContextUsage | null> {
    const run = this.#tail.then(() => this.#read(windows));
    this.#tail = run.catch(() => {});
    return run;
  }

  async #read(windows: ReadonlyMap<string, number> | null): Promise<protocol.ContextUsage | null> {
    if (this.#path === '' && this.#locate !== null) {
      this.#path = await this.#locate(this.#capsuleDir, this.#spawnAt, this.#harness, this.#session).catch(() => '');
    }
    if (this.#path === '') return null;
    // the wire shape is sessionjsonl's one mapping (polyforge#230), shared with the task lane's running-task context
    return contextUsage(await this.#reader.read(this.#path), windows);
  }
}
