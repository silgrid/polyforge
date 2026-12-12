// memory.ts — the memory pieces `pf recall`/`pf memory show` and their step
// faces (`pf step recall`, `pf step memory show`) share (polyforge#286
// dev.29 C2 and C6, one copy since CDEDUP; Go: internal/polyforge/cli/
// verbs_aihub.go recallTypeFilter, memoryShowWith, memoryWriterLine,
// memoryJSONWithContent, the memory show header). `pf step` loads this on
// every step's hot path: it imports only what the kernel already loaded.

import { decode, go, quote, type GoType } from '../../../../packages/contract/index.ts';
import { WrappedError } from '@polyforge/kernel';
import type { CliContext } from '../kernel/context.ts';
import { FlagSet, parseCommandArgs, type Writer } from '../kernel/flag.ts';
import { goQuote } from '@polyforge/pf-core/gostd';
import type { RawJSON } from '../kernel/op.ts';
import { memoryAuthor, orDash, out } from '../render/index.ts';

/**
 * recallTypeFilter: the --type value for the wire. A plain value (exact),
 * a trailing ".*" (prefix) or a lone "*" (all types = no filter); any
 * other "*" placement is a typo refused loudly.
 */
export function recallTypeFilter(memType: string): string {
  const bad = (): Error => new Error(`recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got ${goQuote(memType)}`);
  if (memType === '' || memType === '*') return '';
  if (memType.endsWith('.*')) {
    const prefix = memType.slice(0, -2);
    if (prefix !== '' && !prefix.includes('*')) return memType;
    throw bad();
  }
  if (memType.includes('*')) throw bad();
  return memType;
}

/** memoryMetaView: the show header's decode of the memory metadata (unknown fields ignored). */
export interface MemoryMetaView {
  id?: string;
  type?: string;
  title?: string;
  owner_user_id?: string;
  owner_display_name?: string;
  writer_kind?: string | null;
  writer_details?: unknown;
  visibility?: string;
  updated_at?: string;
  content_len?: number | bigint;
}
export const MemoryMetaView: GoType<MemoryMetaView> = go.struct<MemoryMetaView>('cli.memoryMetaView', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.string),
  go.field('owner_user_id', go.string),
  go.field('owner_display_name', go.string),
  go.field('writer_kind', go.ptr(go.string)),
  go.field('writer_details', go.raw),
  go.field('visibility', go.string),
  go.field('updated_at', go.string),
  go.field('content_len', go.int),
]);

const bytes = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');
const rawText = (v: unknown): string => (v && typeof v === 'object' && 'text' in v ? String((v as { text: unknown }).text) : '');
const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** decodeMemoryMeta: the show header's decode of the metadata (a body that is not one is a loud failure). */
export function decodeMemoryMeta(meta: Uint8Array | null): MemoryMetaView {
  try {
    return decode(MemoryMetaView, bytes(meta)) ?? {};
  } catch (e) {
    throw new WrappedError('memory show: metadata decode: ', e);
  }
}

/**
 * memoryWriterLine: the writer of the show header — the kind with its
 * valued details, "kind (k=v, ...)", keys sorted, strings bare, anything
 * else as the server's JSON text; a null or "" detail is not listed; "-"
 * on a row written before the writer columns existed.
 */
export function memoryWriterLine(kind: string | null | undefined, details: unknown): string {
  if (kind === null || kind === undefined) return '-';
  let d: Record<string, unknown> | null;
  try {
    d = decode(go.map(go.raw), rawText(details)) as Record<string, unknown> | null;
  } catch {
    return kind;
  }
  if (d === null || d === undefined) return kind;
  const parts: string[] = [];
  for (const k of Object.keys(d).sort(byteOrder)) {
    const text = rawText(d[k]);
    let v: unknown;
    try {
      v = decode(go.any, text);
    } catch {
      parts.push(k + '=' + text);
      continue;
    }
    if (typeof v === 'string') {
      if (v !== '') parts.push(k + '=' + v);
    } else if (v !== null && v !== undefined) {
      parts.push(k + '=' + text);
    }
  }
  return parts.length === 0 ? kind : `${kind} (${parts.join(', ')})`;
}

/** defaultMemoryShowCap: the human-mode body cap, 256 KiB (--max-bytes 0 lifts it; --json is never capped). */
export const defaultMemoryShowCap = 262144;

/** The memory show human face: the metadata header, a blank line, the body capped at capBytes (0 = unlimited), the truncation notice. */
export function renderMemoryShow(w: Writer, meta: MemoryMetaView, body: Uint8Array, capBytes: number): void {
  w.write(`id: ${meta.id ?? ''}\n`);
  w.write(`type: ${meta.type ?? ''}\n`);
  w.write(`title: ${orDash(meta.title ?? '')}\n`);
  w.write(`author: ${memoryAuthor(meta.owner_display_name ?? '', meta.owner_user_id ?? '')}\n`);
  w.write(`writer: ${memoryWriterLine(meta.writer_kind, meta.writer_details)}\n`);
  w.write(`visibility: ${meta.visibility ?? ''}\n`);
  w.write(`updated: ${meta.updated_at ?? ''}\n`);
  w.write(`content_len: ${String(meta.content_len ?? 0)}\n`);
  w.write('\n');
  let shown = body;
  let truncated = false;
  if (capBytes > 0 && body.length > capBytes) {
    shown = body.subarray(0, capBytes); // a byte cap: the notice counts bytes, not runes
    truncated = true;
  }
  w.write(shown);
  if (shown.length === 0 || shown[shown.length - 1] !== 0x0a) w.write('\n');
  if (truncated) w.write(`[truncated: showed ${capBytes} of ${body.length} bytes — use --max-bytes 0 for the full body]\n`);
}

/**
 * memoryJSONWithContent: the server's metadata JSON, verbatim, with one
 * CLI-added top-level "content" string (the full body) inserted before its
 * closing brace; a non-object metadata body is a loud contract failure.
 */
export function memoryJSONWithContent(metaRaw: Uint8Array | null, content: Uint8Array): Buffer {
  const esc = quote(content);
  let end = metaRaw?.length ?? 0;
  while (end > 0 && ' \t\r\n'.includes(String.fromCharCode(metaRaw![end - 1]!))) end--;
  if (end > 0 && metaRaw![end - 1] === 0x7d) {
    return Buffer.concat([Buffer.from(metaRaw!.subarray(0, end - 1)), Buffer.from(',"content":' + esc + '}', 'utf8')]);
  }
  throw new Error('memory show: metadata is not a JSON object (unexpected server response)');
}

/**
 * memoryShowWith: `<name> <id> [--max-bytes N]` reading through read —
 * `pf memory show` reads through the Cell's AIHub (a task through the
 * station), `pf step memory show` through the step's call. --json is the
 * server metadata verbatim plus a top-level "content" (the full body);
 * the human face is the header, a blank line and the capped body.
 */
export async function memoryShowWith(cli: CliContext, name: string, args: readonly string[], read: (id: string) => Promise<{ meta: RawJSON | null; body: Buffer }>): Promise<void> {
  const f = new FlagSet('pf ' + name, cli.stderr);
  const maxBytes = f.int('max-bytes', defaultMemoryShowCap, 'human-mode body cap in bytes (default 262144; 0 = unlimited)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error(`${name}: expected exactly one memory id`);
  const capBytes = maxBytes.value;
  if (capBytes < 0) throw new Error(`${name}: --max-bytes must be >= 0 (0 = unlimited)`);
  const { meta, body } = await read(rest[0]!);
  const view = decodeMemoryMeta(meta);
  if (cli.json) {
    out(cli, memoryJSONWithContent(meta, body));
    return;
  }
  renderMemoryShow(cli.stdout, view, body, capBytes);
}
