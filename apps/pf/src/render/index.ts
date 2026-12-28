// Rendering helpers several verbs share: --json emits the server's body as is; the human form is a per-verb renderer,
// falling back to pretty-printed JSON; errors are the kernel's (run.ts renderError).

export * from './output.ts';
export { finishAs, finishOrRaw, itemList } from './management.ts';
import { trimSpace, type api } from '@polyforge/contract/host';
import type { Writer } from '../kernel/flag.ts';
import type { RawJSON } from '@polyforge/execution';

/** Aligned columns, a dash rule under the header, no trailing whitespace; a wide character counts as two columns. */
export function printTable(w: Writer, headers: readonly string[], rows: readonly (readonly string[])[]): void {
  const widths = headers.map(columns);
  for (const row of rows) {
    row.forEach((cell, i) => {
      if (i < widths.length) widths[i] = Math.max(widths[i]!, columns(cell));
    });
  }
  let b = headers.map((h, i) => (i === headers.length - 1 ? h : pad(h, widths[i]!))).join('  ') + '\n';
  b += headers.map((_h, i) => '-'.repeat(widths[i]!)).join('  ') + '\n';
  for (const row of rows) {
    const cells = row.map((cell, i) => (i === widths.length - 1 ? cell : pad(cell, widths[i] ?? 0)));
    b += cells.join('  ').replace(/ +$/, '') + '\n';
  }
  w.write(b);
}
export function padRunes(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - [...text].length));
}

const wide = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/gu;
/** Terminal columns: a CJK character takes two. */
const columns = (s: string): number => [...s].length + (s.match(wide)?.length ?? 0);

/** Pads to a display width. */
export function pad(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - columns(s)));
}
/** At most max characters, the last one "…" when cut. */
export function truncate(s: string, max: number): string {
  const r = [...s];
  if (r.length <= max) return s;
  if (max <= 1) return r.slice(0, max).join('');
  return r.slice(0, max - 1).join('') + '…';
}
/** One run note on a line. */
export function noteLine(n: api.RunNote): string {
  return `${n.id}  ${n.kind}  ${n.state}  ${n.title}\n`;
}
/** What a deploy of an environment ended with; of names its kind or its project. */
export function deployText(d: { env: string; of?: string; commit?: string; result?: string; detail?: string; evidence?: string; log?: string; log_tail?: string }): string {
  let b = `env ${d.env} (${d.of ?? ''}) at ${(d.commit ?? '').slice(0, 12)}: ${d.result ?? ''}${d.detail ? ': ' + d.detail : ''}\n`;
  if (d.evidence) b += `evidence ${d.evidence}\n`;
  if (d.log !== undefined) b += `log: ${d.log}\n`;
  if (d.log_tail) b += `--- output (tail, redacted)\n${d.log_tail}${d.log_tail.endsWith('\n') ? '' : '\n'}`;
  return b;
}
export function nullable(v: string | null | undefined): string {
  return v === null || v === undefined ? '-' : v;
}
export function orDash(s: string): string {
  return s === '' ? '-' : s;
}
export function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return i >= 0 ? s.slice(0, i) : s;
}
export interface MemorySearchHit {
  id?: string;
  type?: string;
  owner_user_id?: string;
  owner_display_name?: string;
  writer_kind?: string | null;
  title?: string | null;
  content_excerpt?: string;
  updated_at?: string;
  tags?: string[] | null;
}
export function memoryHits(source: string): { items?: MemorySearchHit[] | null; total?: number; next_cursor?: string } {
  const page = JSON.parse(source) ?? {};
  if (typeof page !== 'object' || Array.isArray(page)) throw new Error('expected a memory page');
  if (page.items != null && !Array.isArray(page.items)) throw new Error('expected memory items');
  for (const item of page.items ?? []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('expected a memory item');
    for (const value of [item.id, item.type, item.owner_user_id, item.owner_display_name, item.writer_kind, item.title, item.content_excerpt, item.updated_at]) {
      if (value != null && typeof value !== 'string') throw new Error('invalid memory field');
    }
    if (item.tags != null && (!Array.isArray(item.tags) || item.tags.some((tag: unknown) => typeof tag !== 'string'))) throw new Error('invalid memory tags');
  }
  return page;
}

export function renderMemories(w: Writer, items: readonly MemorySearchHit[]): void {
  const rows = items.map((it) => {
    const tags = it.tags && it.tags.length > 0 ? it.tags.join(',') : '-';
    let summary = firstLine(it.content_excerpt ?? '');
    if (it.title !== null && it.title !== undefined && trimSpace(it.title) !== '') summary = it.title;
    return [it.id ?? '', it.type ?? '', memoryAuthor(it.owner_display_name ?? '', it.owner_user_id ?? ''), nullable(it.writer_kind), truncate(orDash(summary), 50), it.updated_at ?? '', tags];
  });
  printTable(w, ['ID', 'TYPE', 'AUTHOR', 'WRITER', 'SUMMARY', 'UPDATED', 'TAGS'], rows);
}

export function memoryAuthor(displayName: string, ownerID: string): string {
  if (displayName !== '') return displayName;
  if (ownerID !== '') return ownerID;
  return '-';
}

export type { RawJSON };
