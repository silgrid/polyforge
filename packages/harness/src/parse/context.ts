// context.ts — Go: internal/polyforge/task/context.go (polyforge#286 dev.29 HX1, F12; cut-list M1).
//
// A one-shot task writes no transcript, so its context fill is counted from the records its stdout carries, through
// the same fold the step lane reads a session transcript with (Go sessionjsonl.ContextReader, D3a's port): a pi
// `message_end` is wrapped into the transcript's `message` entry, a claude `assistant` / `system` record is
// transcript-shaped already and only lacks a timestamp; both take the receive time. Everything else (turn markers,
// tool events, pi's in-flight message_update) is not part of the conversation's fill.
//
// The fold itself is the caller's (E8 passes D3a's ContextReader): this module owns the stream → transcript-entry
// mapping only, so it does not depend on the step ledger package.

/** The fold a ContextTracker feeds (Go *sessionjsonl.ContextReader: Feed, Context). */
export interface ContextFold<C> {
  /** Folds one transcript-shaped line and answers the context so far. */
  feed(line: string): C;
  /** The context so far. */
  context(): C;
}

/** The sessionjsonl harness name the fold is built for: "claude" for claude, "pi" for anything else (Go newContextTracker). */
export function contextFoldHarness(harness: string): 'claude' | 'pi' {
  void harness;
  throw new Error('unimplemented: contextFoldHarness');
}

/**
 * The transcript-shaped line one stdout line stands for, stamped with now() where it carries no timestamp; null when
 * the line is not a record the fold consumes.
 */
export function contextEntry(harness: string, line: string, now: () => Date): string | null {
  void harness;
  void line;
  void now;
  throw new Error('unimplemented: contextEntry');
}

/** Go contextTracker: folds one task attempt's stdout records into its context. One runner owns one tracker. */
export class ContextTracker<C> {
  constructor(harness: string, fold: ContextFold<C>, now?: () => Date) {
    void harness;
    void fold;
    void now;
    throw new Error('unimplemented: ContextTracker');
  }

  /** Go feed: folds one stdout line; the context the folded records show, or null when the line was not consumed. */
  feed(line: string): { context: C } | null {
    void line;
    throw new Error('unimplemented: ContextTracker.feed');
  }

  /** Go usage (without the window mapping, which is the fold's Context.Usage): the context so far. */
  context(): C {
    throw new Error('unimplemented: ContextTracker.context');
  }
}

/** Go newContextTracker; `now` defaults to the wall clock. */
export function newContextTracker<C>(harness: string, fold: ContextFold<C>, now?: () => Date): ContextTracker<C> {
  void harness;
  void fold;
  void now;
  throw new Error('unimplemented: newContextTracker');
}
