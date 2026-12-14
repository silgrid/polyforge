// ops.ts — memory's cross-verb ops (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/verbs_aihub.go's recall,
// remember, memory show and redact): `pf recall`, `pf remember`, `pf memory show` and `pf memory redact` call them
// with the CLI's OpContext, the station and the butler with their own. The checks run before any request (Go's order),
// so a refusal sends nothing.

import { ERROR_CODES, parseOrdered, quote, rawMembers, replyCount, replyString, trimSpace, answerStrings, pageItems, type Op, type WorkContext } from '@polyforge/contract/host';
import { diagnosticString, PfError, WrappedError } from '@polyforge/kernel';
import { socket } from '@polyforge/contract';
import type { AihubClient } from '@polyforge/hub';

type RawJSON = Buffer;

/** One of memory's ops: it runs against the routed Cell's AIHub client. */
type MemoryOp<I, R> = Op<I, R, AihubClient>;

const bytes = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------
/**
 * recallTypeFilter: the --type value for the wire. A plain value (exact),
 * a trailing ".*" (prefix) or a lone "*" (all types = no filter); any
 * other "*" placement is a typo refused loudly.
 */
export function recallTypeFilter(memType: string): string {
  const bad = (): Error => new Error(`recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got ${diagnosticString(memType)}`);
  if (memType === '' || memType === '*') return '';
  if (memType.endsWith('.*')) {
    const prefix = memType.slice(0, -2);
    if (prefix !== '' && !prefix.includes('*')) return memType;
    throw bad();
  }
  if (memType.includes('*')) throw bad();
  return memType;
}


/** recall's input: its flags. */
export interface RecallInput {
  project: string;
  /** the query ("" or blank = browse mode) */
  q?: string;
  /** ranked any-term match */
  any?: boolean;
  /** the --type form: exact, a trailing .* prefix, or * */
  type?: string;
  /** comma-separated tags */
  tags?: string;
  /** results / browse page size, 1..200 (default 20) */
  limit?: number;
  after?: string;
  sort?: string;
  /** session | step */
  writerKind?: string;
}

/** The checked recall: what goes on the wire. */
export interface RecallQuery {
  browse: boolean;
  limit: number;
  memType: string;
}

/**
 * recallCheck: recall's local checks, in Go's order (nothing is sent on a
 * refusal); task = the call runs inside a task agent (whose memory face
 * at the station is search-only).
 */
export function recallCheck(input: RecallInput, task: boolean): RecallQuery {
  const browse = trimSpace(input.q ?? '') === '';
  const after = input.after ?? '';
  const sort = input.sort ?? '';
  const writerKind = input.writerKind ?? '';
  if (writerKind !== '' && writerKind !== 'session' && writerKind !== 'step') {
    throw new Error(`recall: --writer-kind must be session or step (got ${diagnosticString(writerKind)})`);
  }
  if (browse && input.any === true) {
    throw new Error('recall: --any ranks a keyword search and needs a query; browse mode (no query, the human direct-aihub path) lists by --sort instead');
  }
  if (task) {
    if (browse) throw new Error('recall: a query is required inside a task — browse mode (no query, --after, --sort) is the human direct-aihub path; task agents search only');
    if (after !== '' || sort !== '') throw new Error('recall: --after and --sort are browse flags of the human direct-aihub path; a task agent searches only');
    if (writerKind !== '') throw new Error('recall: --writer-kind is a filter of the human direct-aihub path; a task agent searches only');
  }
  const limit = input.limit ?? 20;
  if (limit < 1 || limit > 200) throw new Error('recall: --limit must be 1..200');
  return { browse, limit, memType: recallTypeFilter(input.type ?? '') };
}

/** recall's refusal without a project (the CLI names the unbound Cell's file instead when it routes to one). */
export const recallProjectRequired = (): Error =>
  new Error('recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion');

/**
 * checkWriterKindConsistency: a filtered recall's answer proven against
 * the requested --writer-kind (an aihub older than the filter ignores it):
 * the first item of another kind, or of none, refuses with nothing shown;
 * an empty page passes.
 */
export function checkWriterKindConsistency(raw: Uint8Array | null, want: string): void {
  let items;
  try {
    items = pageItems(parseOrdered(bytes(raw)), 'writerPage', row =>
      answerStrings(row, ['id', 'writer_kind'], 'writerItem', 'writer_kind'));
  } catch (e) {
    throw new WrappedError("recall: the server's answer is not a memory page: ", e);
  }
  for (const it of items) {
    if (it.writer_kind !== null && it.writer_kind !== undefined && it.writer_kind === want) continue;
    const id = it.id || '(no id)';
    throw new Error(`recall: the server did not apply the --writer-kind ${want} filter (memory ${id} is not a ${want} write): the aihub is older than the writer filter and ignored it — nothing was shown; drop --writer-kind or upgrade the aihub`);
  }
}

/** The station's memory face of a task agent (search-only). */

/**
 * recall: search a project's memories (a keyword search, or browse mode
 * with no query); the server's page as is. A task agent searches through
 * the station's task memory face; anyone else through the Cell's AIHub.
 */
export const recall: MemoryOp<RecallInput, RawJSON | null> = async (ctx, input) => {
  const task = ctx.identity.task !== '';
  const { browse, limit, memType } = recallCheck(input, task);
  if (input.project === '') throw recallProjectRequired();
  const tags = (input.tags ?? '') !== '' ? input.tags!.split(',') : [];
  const match = input.any === true ? 'any' : '';
  const q = browse ? '' : (input.q ?? '');
  const writerKind = input.writerKind ?? '';
  let raw: RawJSON | null;
  if (!task) {
    // a keyword search forwards an explicitly given --after/--sort too: aihub answers the mixed shape with MEM-400 itself
    raw = await ctx.hub.searchMemories({ project: input.project, q, type: memType, tags, limit, match, sort: input.sort ?? '', after: input.after ?? '', writerKind });
  } else {
    const query = new URLSearchParams({ limit: String(limit), match, project: input.project, q, tags: tags.join(','), type: memType });
    raw = await ctx.station(socket.getTaskMemoriesSearch, { query: query.toString().replaceAll('*', '%2A').replaceAll('%7E', '~') });
  }
  if (writerKind !== '') checkWriterKindConsistency(raw, writerKind);
  return raw;
};

// ---------------------------------------------------------------------------
// remember
// ---------------------------------------------------------------------------

/** remember's input: its flags and the content. */
export interface RememberInput {
  project: string;
  type: string;
  content: string;
  title?: string;
  /** admin | private | project | team | public (default project) */
  visibility?: string;
  /** comma-separated tags */
  tags?: string;
  /** the attributing work item (id or <project>#<seq>) */
  workItem?: string;
  /** comma-separated related memory ids (mem_…) */
  related?: string;
  idempotencyKey?: string;
}

/** remember's refusal without a project. */
export const rememberProjectRequired = (): Error => new Error('remember: --project is required — there is no default project (polyforge#113)');

/** rememberCheck: --type required, then the --related ids (both before any request). */
export function rememberCheck(input: Pick<RememberInput, 'type' | 'related'>): string[] {
  if (trimSpace(input.type) === '') throw new Error('remember: --type is required (e.g. experience.debug)');
  return relatedMemoryIDs(input.related ?? '');
}

/** relatedMemoryIDs: --related split ("" = none); every element must be a memory id (mem_…) with no whitespace anywhere. */
export function relatedMemoryIDs(list: string): string[] {
  if (list === '') return [];
  const ids = list.split(',');
  for (const id of ids) {
    if (!id.startsWith('mem_') || id === 'mem_' || /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(id)) {
      throw new Error(`remember: --related takes comma-separated memory ids (mem_…); got ${diagnosticString(id)}`);
    }
  }
  return ids;
}

/** remember: store one memory (POST /api/v1/memories); the server's body. */
export const remember: MemoryOp<RememberInput, RawJSON | null> = async (ctx, input) => {
  const related = rememberCheck(input);
  if (input.project === '') throw rememberProjectRequired();
  if (trimSpace(input.content) === '') throw new Error('remember: content is required');
  const body: Record<string, unknown> = { project: input.project, type: input.type, content: input.content, visibility: input.visibility ?? 'project' };
  if ((input.title ?? '') !== '') body.title = input.title;
  if ((input.tags ?? '') !== '') body.tags = input.tags!.split(',');
  if ((input.workItem ?? '') !== '') body.work_item_id = input.workItem;
  if (related.length > 0) body.related = related;
  if ((input.idempotencyKey ?? '') !== '') body.idempotency_key = input.idempotencyKey;
  return ctx.hub.doRaw('POST', '/api/v1/memories', body);
};

// ---------------------------------------------------------------------------
// memory show / redact
// ---------------------------------------------------------------------------

// The task face forwards the original metadata, including whitespace and large integer literals.
function metadata(text: string): string | undefined {
  let depth = 0, start = 0, key: string | undefined, meta: string | undefined;
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    if (depth === 1) {
      if (key === undefined && token.startsWith('"')) key = JSON.parse(token);
      else if (token === ':') start = index + 1;
      else if (token === ',' || token === '}') {
        if (key?.toLowerCase() === 'meta') meta = text.slice(start, index).trim();
        key = undefined;
      }
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
  }
  return meta;
}

/**
 * readMemory: one memory by id — a task agent through the station's task
 * memory face, anyone else from the Cell's AIHub (metadata, then the body
 * from ?format=content: two requests).
 */
export async function readMemory(ctx: WorkContext<AihubClient>, id: string): Promise<{ meta: RawJSON | null; body: Buffer }> {
  if (ctx.identity.task === '') {
    const meta = await ctx.hub.getMemory(id);
    const body = await ctx.hub.getMemoryContent(id);
    return { meta, body };
  }
  const raw = await ctx.station(socket.getTaskMemoryById, { params: { id } });
  const text = bytes(raw);
  try {
    const { content } = answerStrings(parseOrdered(text), ['content'], 'taskMemory');
    const meta = metadata(text);
    if (meta) return { meta: Buffer.from(meta), body: Buffer.from(content ?? '') };
  } catch {
    // A broken document and a missing meta field have the same refusal.
  }
  throw new Error("memory show: the daemon's answer is unreadable");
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

const rawText = (v: unknown): string => (v && typeof v === 'object' && 'text' in v ? String((v as { text: unknown }).text) : '');
const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** decodeMemoryMeta: the show header's decode of the metadata (a body that is not one is a loud failure). */
export function decodeMemoryMeta(meta: Uint8Array | null): MemoryMetaView {
  try {
    const view: MemoryMetaView = {};
    for (const [key, raw] of Object.entries(rawMembers(bytes(meta)))) {
      const field = key.toLowerCase();
      switch (field) {
        case 'writer_details': view.writer_details = raw; break;
        case 'content_len':
          if (raw.text !== 'null') {
            if (!/^-?\d+$/.test(raw.text)) throw new Error('json: cannot unmarshal number into Go value of kind int');
            view.content_len = replyCount(parseOrdered(raw.text));
          }
          break;
        case 'writer_kind':
          view.writer_kind = replyString(JSON.parse(raw.text)) ?? null;
          break;
        case 'id': case 'type': case 'title': case 'owner_user_id': case 'owner_display_name': case 'visibility': case 'updated_at':
          if (raw.text !== 'null') view[field] = replyString(JSON.parse(raw.text));
      }
    }
    return view;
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
    d = rawMembers(rawText(details));
  } catch {
    return kind;
  }
  if (d === null || d === undefined) return kind;
  const parts: string[] = [];
  for (const k of Object.keys(d).sort(byteOrder)) {
    const text = rawText(d[k]);
    let v: unknown;
    try {
      v = JSON.parse(text);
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

/** memory redact inside a task agent: DAEMON-403 (a task reads memories only). */
export function redactRefusal(taskID: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf memory redact refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) only; redaction is a human session's write (PF_TASK_ID=${taskID} is set — unset it if this is not a task)`);
}

/** memoryRedact: soft-delete one memory by id (author or admin; irreversible); the server's body. */
export const memoryRedact: MemoryOp<{ id: string }, RawJSON | null> = async (ctx, input) => {
  if (ctx.identity.task !== '') throw redactRefusal(ctx.env.PF_TASK_ID ?? '');
  const id = encodeURIComponent(input.id).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%(?:24|26|2B|3A|3D|40)/g, decodeURIComponent);
  return ctx.hub.doRaw('POST', '/api/v1/memories/' + id + '/redact');
};
