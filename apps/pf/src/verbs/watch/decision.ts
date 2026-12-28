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

export function safeID(s: string): string {
  let b = '';
  for (const ch of s) {
    b += /^[A-Za-z0-9._\-:#]$/.test(ch) ? ch : '_';
    if (b.length >= 80) break;
  }
  return b;
}
