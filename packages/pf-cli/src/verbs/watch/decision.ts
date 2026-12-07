// decision.ts — what `pf watch --once` keeps of the watcher's decision
// table (polyforge#286 dev.29 C6; Go: internal/polyforge/watcher/
// decision.go). The table itself (eventRules, Classify, StatusDecision,
// ReleaseDecision, TaskDecision, Kinds) served only the daemon's decision
// feed, which dev.29 deletes (cut-list D1; TS-SPLIT §9.1 C-1): kept are the
// status classes the snapshot's state label reads and safeID.

/**
 * statusRules' class per status (decision.go:84-95): the driver's
 * execution.json workflow_status (completed, failed_gate, blocked) and the
 * aihub status a manual close reports (done, failed, canceled, paused,
 * parked).
 */
export const statusClass: ReadonlyMap<string, string> = new Map([
  ['completed', 'completed'],
  ['failed_gate', 'failed'],
  ['blocked', 'blocked'],
  ['done', 'completed'],
  ['parked', 'blocked'],
  ['failed', 'failed'],
  ['canceled', 'canceled'],
  ['paused', 'paused'],
]);

/** safeID keeps only [A-Za-z0-9._:#-] (any other character is "_"), at most 80, so an id or slug can never smuggle text. */
export function safeID(s: string): string {
  let b = '';
  for (const ch of s) {
    b += /^[A-Za-z0-9._\-:#]$/.test(ch) ? ch : '_';
    if (b.length >= 80) break;
  }
  return b;
}
