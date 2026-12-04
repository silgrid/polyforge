// query.ts — the holder half of the cross-machine query face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/query.go. Every registered station Cell — runner included — long-polls the signed
// inbox and answers progress/artifact queries from its own local state. Nothing is stored; aihub relays the answer.
//
// Reach: no local entry point — the loop dials out on the Cell's signed machine face (its key stays in the
// station); a step or task agent cannot reach it.

import type { WatchCell, WatchDeps } from './deps.ts';

/**
 * Go queryLoop: long-polls the Cell's "queries" inbox (25 s) and answers each query, until signal aborts. A Cell
 * without a machine face returns at once. Never rejects; a failing inbox is retried every second (the first failure
 * of a streak is written to stderr).
 */
export async function queryLoop(cell: WatchCell, signal: AbortSignal, deps: Pick<WatchDeps, 'fns' | 'now'> = {}): Promise<void> {
  void cell, signal, deps;
  throw new Error('unimplemented: queryLoop');
}
