// @polyforge/pf/render — the rendering helpers several verbs share
// (polyforge#286 dev.29 C0; Go: internal/polyforge/cli/render.go). Rules:
// --json emits the server's body as is (raw passthrough); the human form
// is a per-verb renderer, falling back to pretty-printed JSON; errors are
// the kernel's (run.ts renderError).

import { decode, go, indent, type GoType } from '../../../../packages/contract/index.ts';
import { trimSpace } from '@polyforge/pf-core/gostd';
import type { Writer } from '../kernel/flag.ts';
import type { RawJSON } from '../kernel/op.ts';

/** The output side of an invocation (a CliContext satisfies it). */
export interface Out {
  readonly json: boolean;
  readonly stdout: Writer;
}

/** Go ctx.emit: the payload under --json only (a newline added when missing). */
export function emit(o: Out, raw: Uint8Array | null): void {
  if (!o.json) return;
  if (raw && raw.length > 0) out(o, raw);
}
/** Go ctx.finish: --json → emit(raw); else human(). */
export function finish(o: Out, raw: Uint8Array | null, human: () => void): void {
  emit(o, raw);
  if (!o.json) human();
}
/** Go ctx.finishLine: finish with one human line (text written as given). */
export function finishLine(o: Out, raw: Uint8Array | null, text: string): void {
  finish(o, raw, () => o.stdout.write(text));
}
/** Go finishAs[T]: finish with the human renderer over raw decoded as T (Go semantics); a body that does not decode renders nothing. */
export function finishAs<T>(o: Out, raw: Uint8Array | null, t: GoType<T>, human: (v: T) => void): void {
  finish(o, raw, () => {
    const v = decodeRaw(t, raw);
    if (v !== undefined) human(v);
  });
}
/** Go finishOrRaw[T]: finishAs whose fallback (no decode, or human answering false) is printJSON(raw). */
export function finishOrRaw<T>(o: Out, raw: Uint8Array | null, t: GoType<T>, human: (v: T) => boolean): void {
  finish(o, raw, () => {
    const v = decodeRaw(t, raw);
    if (v === undefined || !human(v)) printJSON(o.stdout, raw ?? new Uint8Array());
  });
}
/** Go ctx.Out: data to stdout, a newline added when it does not end in one. */
export function out(o: Out, data: Uint8Array | string): void {
  o.stdout.write(data);
  const last = typeof data === 'string' ? data.charCodeAt(data.length - 1) : data[data.length - 1];
  if (data.length > 0 && last !== 0x0a) o.stdout.write('\n');
}
/** Go printJSON: json.Indent(raw, "", "  ") + "\n"; raw as is + "\n" when it is not JSON. */
export function printJSON(w: Writer, raw: Uint8Array | string): void {
  const text = typeof raw === 'string' ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  let pretty: string;
  try {
    pretty = indent(text, '', '  ');
  } catch {
    w.write(text + '\n');
    return;
  }
  w.write(pretty + '\n');
}
/** Go printTable: aligned columns, a dash rule under the header, no trailing whitespace. Widths count bytes, as Go's len does. */
export function printTable(w: Writer, headers: readonly string[], rows: readonly (readonly string[])[]): void {
  const widths = headers.map(blen);
  for (const row of rows) {
    row.forEach((cell, i) => {
      if (i < widths.length && blen(cell) > widths[i]!) widths[i] = blen(cell);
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
/** Go pad (byte width). */
export function pad(s: string, width: number): string {
  const n = blen(s);
  return n >= width ? s : s + ' '.repeat(width - n);
}
/** Go truncate: at most max runes, the last one "…" when cut. */
export function truncate(s: string, max: number): string {
  const r = [...s];
  if (r.length <= max) return s;
  if (max <= 1) return r.slice(0, max).join('');
  return r.slice(0, max - 1).join('') + '…';
}
/** Go nullable: "-" for a nil *string. */
export function nullable(v: string | null | undefined): string {
  return v === null || v === undefined ? '-' : v;
}
/** Go orDash. */
export function orDash(s: string): string {
  return s === '' ? '-' : s;
}
/** Go firstLine. */
export function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return i >= 0 ? s.slice(0, i) : s;
}
/** Go itemList[T]: the {"items":[...]} list answer's descriptor. */
export function itemList<T>(t: GoType<T>): GoType<{ items?: T[] | null }> {
  return go.struct<{ items?: T[] | null }>('cli.itemList', () => [go.field('items', go.slice(t))]);
}
/** Go memorySearchHit: one memory search answer row (render.go:568). */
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
/** Its descriptor (field order and tags as render.go:568). */
export const MemorySearchHit: GoType<MemorySearchHit> = go.struct<MemorySearchHit>('cli.memorySearchHit', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('owner_user_id', go.string),
  go.field('owner_display_name', go.string),
  go.field('writer_kind', go.ptr(go.string)),
  go.field('title', go.ptr(go.string)),
  go.field('content_excerpt', go.string),
  go.field('updated_at', go.string),
  go.field('tags', go.slice(go.string)),
]);
/** Go renderMemories: ID TYPE AUTHOR WRITER SUMMARY UPDATED TAGS (recall and pf step recall share it). */
export function renderMemories(w: Writer, items: readonly MemorySearchHit[]): void {
  const rows = items.map((it) => {
    const tags = it.tags && it.tags.length > 0 ? it.tags.join(',') : '-';
    let summary = firstLine(it.content_excerpt ?? '');
    if (it.title !== null && it.title !== undefined && trimSpace(it.title) !== '') summary = it.title;
    return [it.id ?? '', it.type ?? '', memoryAuthor(it.owner_display_name ?? '', it.owner_user_id ?? ''), nullable(it.writer_kind), truncate(orDash(summary), 50), it.updated_at ?? '', tags];
  });
  printTable(w, ['ID', 'TYPE', 'AUTHOR', 'WRITER', 'SUMMARY', 'UPDATED', 'TAGS'], rows);
}

/** Go memoryAuthor (verbs_aihub.go:1848): the display name, else the owner id, else "-". */
export function memoryAuthor(displayName: string, ownerID: string): string {
  if (displayName !== '') return displayName;
  if (ownerID !== '') return ownerID;
  return '-';
}

/** Go len(s): the UTF-8 byte length (printTable and pad measure bytes, as Go does). */
function blen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** raw decoded as T with Go's json.Unmarshal semantics; undefined when it does not decode. */
function decodeRaw<T>(t: GoType<T>, raw: Uint8Array | null): T | undefined {
  try {
    const text = raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';
    const v = decode(t, text);
    return (v === undefined || v === null) && t.kind === 'struct' ? ({} as T) : v;
  } catch {
    return undefined;
  }
}
/** The raw payload type of the helpers. */
export type { RawJSON };
