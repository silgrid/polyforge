// schedule-template.ts — the `{{…}}` placeholders of a schedule's action values and idempotency key. A placeholder is
// a dotted path into the run's context: `check.<path>` (the check's stdout JSON), `params.<name>`, `project`,
// `schedule`, `fire` (the fire slot, RFC 3339) and `filed` (the id the run's previous `file` action created). Nothing
// is evaluated: a path either resolves to a scalar or the render fails, so a malformed check answer never turns into
// a half-written ticket.

const placeholderRe = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g;

/** placeholders: every path the text names, in order. */
export function placeholders(text: string): string[] {
  return [...text.matchAll(placeholderRe)].map((m) => m[1]!);
}

/** A stray `{{` or `}}` that is no placeholder: the text a loader refuses. */
export function strayBraces(text: string): boolean {
  const rest = text.replace(placeholderRe, '');
  return rest.includes('{{') || rest.includes('}}');
}

function lookup(ctx: unknown, path: string): unknown {
  let cur: unknown = ctx;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!/^[0-9]+$/.test(seg)) return undefined;
      cur = cur[Number(seg)];
      continue;
    }
    if (!Object.hasOwn(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** render: text with every placeholder replaced by its scalar; a path that does not resolve to one throws. */
export function render(text: string, ctx: Readonly<Record<string, unknown>>): string {
  return text.replace(placeholderRe, (_m, path: string) => {
    const v = lookup(ctx, path);
    if (typeof v === 'string') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'boolean') return String(v);
    throw new Error(`placeholder {{${path}}} ${v === undefined || v === null ? 'resolves to nothing' : 'is not a string, number or boolean'}`);
  });
}
