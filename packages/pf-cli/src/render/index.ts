// @polyforge/pf-cli/render — the rendering helpers several verbs share
// (polyforge#286 dev.29 C0; Go: internal/polyforge/cli/render.go). Rules:
// --json emits the server's body as is (raw passthrough); the human form
// is a per-verb renderer, falling back to pretty-printed JSON; errors are
// the kernel's (run.ts renderError).

import { go, type GoType } from '@polyforge/pf-core/contract';
import type { Writer } from '../kernel/flag.ts';
import type { RawJSON } from '../kernel/op.ts';

/** The output side of an invocation (a CliContext satisfies it). */
export interface Out {
  readonly json: boolean;
  readonly stdout: Writer;
}

/** Go ctx.emit: the payload under --json only (a newline added when missing). */
export function emit(o: Out, raw: Uint8Array | null): void {
  throw new Error('unimplemented: emit');
}
/** Go ctx.finish: --json → emit(raw); else human(). */
export function finish(o: Out, raw: Uint8Array | null, human: () => void): void {
  throw new Error('unimplemented: finish');
}
/** Go ctx.finishLine: finish with one human line (text written as given). */
export function finishLine(o: Out, raw: Uint8Array | null, text: string): void {
  throw new Error('unimplemented: finishLine');
}
/** Go finishAs[T]: finish with the human renderer over raw decoded as T (Go semantics); a body that does not decode renders nothing. */
export function finishAs<T>(o: Out, raw: Uint8Array | null, t: GoType<T>, human: (v: T) => void): void {
  throw new Error('unimplemented: finishAs');
}
/** Go finishOrRaw[T]: finishAs whose fallback (no decode, or human answering false) is printJSON(raw). */
export function finishOrRaw<T>(o: Out, raw: Uint8Array | null, t: GoType<T>, human: (v: T) => boolean): void {
  throw new Error('unimplemented: finishOrRaw');
}
/** Go ctx.Out: data to stdout, a newline added when it does not end in one. */
export function out(o: Out, data: Uint8Array | string): void {
  throw new Error('unimplemented: out');
}
/** Go printJSON: json.Indent(raw, "", "  ") + "\n"; raw as is + "\n" when it is not JSON. */
export function printJSON(w: Writer, raw: Uint8Array | string): void {
  throw new Error('unimplemented: printJSON');
}
/** Go printTable: aligned columns, a dash rule under the header, no trailing whitespace. Widths count bytes, as Go's len does. */
export function printTable(w: Writer, headers: readonly string[], rows: readonly (readonly string[])[]): void {
  throw new Error('unimplemented: printTable');
}
/** Go pad (byte width). */
export function pad(s: string, width: number): string {
  throw new Error('unimplemented: pad');
}
/** Go truncate: at most max runes, the last one "…" when cut. */
export function truncate(s: string, max: number): string {
  throw new Error('unimplemented: truncate');
}
/** Go nullable: "-" for a nil *string. */
export function nullable(v: string | null | undefined): string {
  throw new Error('unimplemented: nullable');
}
/** Go orDash. */
export function orDash(s: string): string {
  throw new Error('unimplemented: orDash');
}
/** Go firstLine. */
export function firstLine(s: string): string {
  throw new Error('unimplemented: firstLine');
}
/** Go itemList[T]: the {"items":[...]} list answer's descriptor. */
export function itemList<T>(t: GoType<T>): GoType<{ items?: T[] | null }> {
  throw new Error('unimplemented: itemList');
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
  throw new Error('unimplemented: renderMemories');
}
/** The raw payload type of the helpers. */
export type { RawJSON };
