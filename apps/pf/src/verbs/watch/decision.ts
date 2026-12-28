/** Keys: the driver's workflow_status words (completed, failed_gate, blocked) and the AIHub statuses a manual close reports. */
export const statusClass: ReadonlyMap<string, string> = new Map([
  ['completed', 'done'],
  ['failed_gate', 'failed'],
  ['blocked', 'parked'],
  ['done', 'done'],
  ['parked', 'parked'],
  ['failed', 'failed'],
  ['canceled', 'canceled'],
  ['paused', 'paused'],
]);

/** Any character outside the safe set becomes "_" and the result stops at 80, so an id or slug can never smuggle text. */
export function safeID(s: string): string {
  let b = '';
  for (const ch of s) {
    b += /^[A-Za-z0-9._\-:#]$/.test(ch) ? ch : '_';
    if (b.length >= 80) break;
  }
  return b;
}
