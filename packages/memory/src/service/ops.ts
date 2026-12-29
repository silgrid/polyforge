import { api, decode, ERROR_CODES, go, trimSpace, type GoType, type Op, type WorkContext } from '@polyforge/contract/host';
import { diagnosticString, PfError, WrappedError, type GoRawJSON } from '@polyforge/kernel';
import { socket } from '@polyforge/contract';
import type { AihubClient } from '@polyforge/hub';

type RawJSON = Buffer;

type MemoryOp<I, R> = Op<I, R, AihubClient>;

const bytes = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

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


export interface RecallInput {
  project: string;
  q?: string;
  any?: boolean;
  type?: string;
  tags?: string;
  limit?: number;
  after?: string;
  sort?: string;
  writerKind?: string;
}

export interface RecallQuery {
  browse: boolean;
  limit: number;
  memType: string;
}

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

export const recallProjectRequired = (): Error =>
  new Error('recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion');

export const recall: MemoryOp<RecallInput, RawJSON | null> = async (ctx, input) => {
  const task = ctx.identity.task !== '';
  const { browse, limit, memType } = recallCheck(input, task);
  if (input.project === '') throw recallProjectRequired();
  const tags = (input.tags ?? '') !== '' ? input.tags!.split(',') : [];
  const match = input.any === true ? 'any' : '';
  const q = browse ? '' : (input.q ?? '');
  if (!task) {
    return ctx.hub.searchMemories({ project: input.project, q, type: memType, tags, limit, match, sort: input.sort ?? '', after: input.after ?? '', writerKind: input.writerKind ?? '' });
  }
  const query = new URLSearchParams({ limit: String(limit), match, project: input.project, q, tags: tags.join(','), type: memType });
  return ctx.station(socket.getTaskMemoriesSearch, { query: query.toString().replaceAll('*', '%2A').replaceAll('%7E', '~') });
};

export interface RememberInput {
  project: string;
  type: string;
  content: string;
  title?: string;
  visibility?: string;
  tags?: string;
  workItem?: string;
  related?: string;
  idempotencyKey?: string;
}

export const rememberProjectRequired = (): Error => new Error('remember: --project is required — there is no default project (polyforge#113)');

export function rememberCheck(input: Pick<RememberInput, 'type' | 'related'>): string[] {
  if (trimSpace(input.type) === '') throw new Error('remember: --type is required (e.g. experience.debug)');
  return relatedMemoryIDs(input.related ?? '');
}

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
  return ctx.hub.createMemory(body);
};

const TaskMemory = go.struct<{ meta?: GoRawJSON; content?: string }>('taskMemory', () => [go.field('meta', go.raw), go.field('content', go.string)]);

export async function readMemory(ctx: WorkContext<AihubClient>, id: string): Promise<{ meta: RawJSON | null; body: Buffer }> {
  if (ctx.identity.task === '') {
    const meta = await ctx.hub.getMemory(id);
    const body = await ctx.hub.getMemoryContent(id);
    return { meta, body };
  }
  const raw = await ctx.station(socket.getTaskMemoryById, { params: { id } });
  try {
    const { meta, content } = decode(TaskMemory, bytes(raw));
    if (meta) return { meta: Buffer.from(meta.text), body: Buffer.from(content ?? '') };
  } catch {}
  throw new Error("memory show: the daemon's answer is unreadable");
}

export function memoryJSONWithContent(metaRaw: Uint8Array | null, content: Uint8Array): Buffer {
  let meta: unknown;
  try {
    meta = JSON.parse(bytes(metaRaw));
  } catch {}
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('memory show: metadata is not a JSON object (unexpected server response)');
  return Buffer.from(JSON.stringify({ ...meta, content: bytes(content) }));
}

export interface MemoryMetaView {
  id?: string;
  type?: string;
  title?: string;
  owner_user_id?: string;
  owner_display_name?: string;
  writer_kind?: string;
  writer_details?: GoRawJSON;
  visibility?: string;
  updated_at?: string;
  content_len?: number;
  thread?: api.ThreadComment[] | null;
}
const MemoryMetaView: GoType<MemoryMetaView> = go.struct('memoryMeta', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.string),
  go.field('owner_user_id', go.string),
  go.field('owner_display_name', go.string),
  go.field('writer_kind', go.string),
  go.field('writer_details', go.raw),
  go.field('visibility', go.string),
  go.field('updated_at', go.string),
  go.field('content_len', go.int),
  go.field('thread', go.slice(api.ThreadComment)),
]);

const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function decodeMemoryMeta(meta: Uint8Array | null): MemoryMetaView {
  try {
    return decode(MemoryMetaView, bytes(meta)) ?? {};
  } catch (e) {
    throw new WrappedError('memory show: metadata decode: ', e);
  }
}

export function memoryWriterLine(kind: string | null | undefined, details: GoRawJSON | undefined): string {
  if (kind === null || kind === undefined) return '-';
  const fields: unknown = details && JSON.parse(details.text);
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return kind;
  const parts = Object.entries(fields).filter(([, v]) => v !== null && v !== '').sort(([a], [b]) => byteOrder(a, b))
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return parts.length === 0 ? kind : `${kind} (${parts.join(', ')})`;
}

export const defaultMemoryShowCap = 262144;

export function memoryWriteRefusal(action: 'redact' | 'comment', taskID: string): PfError {
  const what = action === 'redact' ? 'redaction' : 'a comment';
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf memory ${action} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) only; ${what} is a human session's write (PF_TASK_ID=${taskID} is set — unset it if this is not a task)`);
}

export const memoryRedact: MemoryOp<{ id: string }, RawJSON | null> = async (ctx, input) => {
  if (ctx.identity.task !== '') throw memoryWriteRefusal('redact', ctx.env.PF_TASK_ID ?? '');
  const id = encodeURIComponent(input.id).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%(?:24|26|2B|3A|3D|40)/g, decodeURIComponent);
  return ctx.hub.doRaw('POST', '/api/v1/memories/' + id + '/redact');
};

export const memoryComment: MemoryOp<{ id: string; req: api.ThreadCommentRequest }, RawJSON | null> = async (ctx, { id, req }) => {
  if (ctx.identity.task !== '') throw memoryWriteRefusal('comment', ctx.env.PF_TASK_ID ?? '');
  return ctx.hub.commentMemory(id, req);
};
