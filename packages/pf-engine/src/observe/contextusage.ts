// contextusage.ts — Go: internal/polyforge/observe/contextusage.go (polyforge#286 dev.29 D3d): the running step
// session's context usage — the tokens the current dispatch's conversation fills, counted from the session
// transcript its harness writes the way the chat header counts an interactive session (sessionjsonl
// ContextReader), with the model id and the transcript timestamp the count was taken from.
//
// Each dispatch owns one ContextSource, built at step_started from the fact's immutable values and published with
// the dispatch state, so a new step reads its own session and a dispatch's end drops the reading. It is read on
// demand by the status and watch faces; reads of one source run one at a time and fold only the bytes the harness
// appended since the previous read. It carries only tokens/window/percent, the model id and as_of — no transcript
// content, no credential.

import type { protocol } from '@polyforge/pf-core/contract';
import type { StepStarted } from '../supervise/index.ts';
import type { LocateLive } from './monitor.ts';

/** Go: contextSource — one dispatch's context-usage reader. */
export class ContextSource {
  /** Go: newContextSource — a resumed pi dispatch appends to the capsule transcript the fact names; every other dispatch's live transcript is located on demand. */
  constructor(capsuleDir: string, f: StepStarted, locate: LocateLive | null) {
    void capsuleDir, f, locate;
    throw new Error('unimplemented: ContextSource');
  }

  /**
   * Go: read — the dispatch's context usage; null when nothing is known. windows are the context windows the harness
   * reported per model (Snapshot.contextWindows): the session model's window, when reported, is carried with the
   * percent of it the tokens fill.
   */
  read(windows: ReadonlyMap<string, number> | null): Promise<protocol.ContextUsage | null> {
    void windows;
    throw new Error('unimplemented: ContextSource.read');
  }
}
