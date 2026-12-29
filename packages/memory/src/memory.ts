import {
  pairOutOfScope, scopePairs, scopeUnavailable, workspaceParam, type WorkspaceScope,
} from '@polyforge/workspace';
import { object as record, threadComment, type Service, type ThreadComment } from '@polyforge/contract';
import { commentAnswer, commentInput, verifyWritten, type api, type CommentInput, type PfRefusal } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';

const browseLimit = 20;
const searchLimit = 200;
const queryMaxBytes = 1024;
const cursorMaxBytes = 1024;
const bodyMaxBytes = 256 * 1024;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const memoryId = /^mem_[A-Za-z0-9]{1,124}$/;

type MemoryScope = Readonly<{ profile: string; project: string; cwd: string }>;

type MemoryListInput = { q?: unknown; after?: unknown };

type MemoryHit = { id: string; title: string; project: string; type: string; updatedAt: string };
type MemoryPage = { items: MemoryHit[]; nextCursor?: string };
export type MemoryDetail = MemoryHit & { text: string; thread?: ThreadComment[] };
type MemoryResult<T> = { ok: true; value: T } | { ok: false; reason: 'invalid' | 'unavailable' };

type JsonObject = Record<string, unknown>;
type MemoryRow = { id: string; title: string | null; type: string; updated_at: string };

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes && !controls.test(value)
    && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function token(value: unknown, maxBytes: number, pattern: RegExp): value is string {
  return boundedText(value, maxBytes) && pattern.test(value);
}

function validCursor(value: unknown): value is string {
  return boundedText(value, cursorMaxBytes) && value.trim() !== '' && !value.startsWith('-');
}

function projectHit(row: MemoryRow, project: string): MemoryHit {
  return { id: row.id, title: row.title?.trim() ?? '', project, type: row.type, updatedAt: row.updated_at };
}

function capBody(content: string): string {
  if (Buffer.byteLength(content, 'utf8') <= bodyMaxBytes) return content;
  let bytes = 0;
  let end = 0;
  for (const char of content) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > bodyMaxBytes) break;
    end += char.length;
  }
  return content.slice(0, end);
}

export interface MemorySource {
  recall(at: MemoryScope, input: { q: string; limit: number; after: string; sort: string }, signal?: AbortSignal): Promise<unknown>;
  project(at: MemoryScope, signal?: AbortSignal): Promise<unknown>;
  show(at: MemoryScope, id: string, signal?: AbortSignal): Promise<unknown>;
}

export function createMemoryReader(source: MemorySource) {
  async function read<T>(call: Promise<unknown>, signal?: AbortSignal) {
    try { return record(await call) as T | undefined; } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      return undefined;
    }
  }

  return {
    async list(scope: MemoryScope, input: MemoryListInput = {}, signal?: AbortSignal): Promise<MemoryResult<MemoryPage>> {
      const { q, after } = input;

      let query: string | undefined;
      if (q !== undefined) {
        if (!boundedText(q, queryMaxBytes) || !q.trim() || q.trimStart().startsWith('-') || after !== undefined) {
          return { ok: false, reason: 'invalid' };
        }
        query = q.trim();
      }
      if (after !== undefined && !validCursor(after)) return { ok: false, reason: 'invalid' };

      const project = scope.project;
      const limit = query === undefined ? browseLimit : searchLimit;
      const raw = await read<{ items: MemoryRow[] | null; next_cursor?: string }>(source.recall(scope, {
        q: query ?? '', limit, after: after ?? '', sort: query === undefined ? 'updated' : '',
      }, signal), signal);
      if (!raw) return { ok: false, reason: 'unavailable' };
      const value: MemoryPage = { items: (raw.items ?? []).map(row => projectHit(row, project)) };
      if (query === undefined && raw.next_cursor) value.nextCursor = raw.next_cursor;
      return { ok: true, value };
    },

    async show(scope: MemoryScope, id: unknown, signal?: AbortSignal): Promise<MemoryResult<MemoryDetail>> {
      if (!token(id, 128, memoryId)) return { ok: false, reason: 'invalid' };
      const pinned = { profile: scope.profile, project: scope.project, cwd: scope.cwd };
      const project = await read<{ id: string }>(source.project(pinned, signal), signal);
      if (!project) return { ok: false, reason: 'unavailable' };
      const raw = await read<MemoryRow & { project_id: string; content: string; thread?: api.ThreadComment[] }>(source.show(pinned, id, signal), signal);
      if (!raw || raw.project_id !== project.id) return { ok: false, reason: 'unavailable' };
      return { ok: true, value: { ...projectHit(raw, pinned.project), text: capBody(raw.content), ...(raw.thread && { thread: raw.thread.map(threadComment) }) } };
    },
  };
}

type MemoryInput = { query: URLSearchParams; id?: string; verify?: () => void };

export function createMemoryService(source: MemorySource, scope: WorkspaceScope): Service<MemoryInput, JsonObject> {
  const reader = createMemoryReader(source);
  return async (_, { query, id, verify }, signal) => {
    if (id !== undefined && !memoryId.test(id)) throw new PfError('HTTP-404', 'Not found.');
    const allowed = id ? ['profile', 'project', 'workspace'] : ['profile', 'project', 'workspace', 'q', 'cursor'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new PfError('HTTP-400', '记忆查询参数无效。');
    }
    const workspace = workspaceParam(query.get('workspace'));
    const profile = query.get('profile');
    const project = query.get('project');
    if (!profile || !project) throw new PfError('HTTP-400', '请指定 AIHub 和项目。');
    const pairs = await scopePairs(scope, workspace);
    verify?.();
    if (!pairs) {
      if (id) throw new PfError('HTTP-503', scopeUnavailable);
      return { pair: null, pairs: [], items: [], unavailable: scopeUnavailable };
    }
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    if (!pair) throw new PfError('HTTP-403', pairOutOfScope);
    const pinned = { profile, project, cwd: pair.workspace };
    if (id) {
      const result = await reader.show(pinned, id, signal);
      verify?.();
      if (!result.ok) throw new PfError(result.reason === 'invalid' ? 'HTTP-400' : 'HTTP-404', '无法读取此项目的记忆。');
      return { memory: result.value };
    }
    const result = await reader.list(pinned, { q: query.get('q') ?? undefined, after: query.get('cursor') ?? undefined }, signal);
    verify?.();
    if (result.ok) return { pair, pairs, ...result.value };
    if (result.reason === 'invalid') throw new PfError('HTTP-400', '记忆搜索条件无效。');
    return { pair, pairs, items: [], unavailable: '无法读取项目记忆。' };
  };
}

export interface MemoryWriter {
  comment(scope: MemoryScope, id: string, input: CommentInput): Promise<api.ThreadComment | PfRefusal>;
}

export function createMemoryCommentService(source: MemorySource & MemoryWriter, scope: WorkspaceScope): Service<{ id: string; body: JsonObject; verify: () => void }, JsonObject> {
  const reader = createMemoryReader(source);
  return async (_, { id, body: input, verify }) => {
    if (!memoryId.test(id)) throw new PfError('HTTP-404', 'Not found.');
    const { profile, project } = input;
    const written = commentInput(input.body, input.replyTo);
    if (!written || typeof profile !== 'string' || typeof project !== 'string' ||
        Object.keys(input).some(key => !['profile', 'project', 'workspace', 'body', 'replyTo'].includes(key))) {
      throw new PfError('HTTP-400', '评论参数无效。');
    }
    const pairs = await scopePairs(scope, workspaceParam(input.workspace));
    verify();
    if (!pairs) throw new PfError('HTTP-503', scopeUnavailable);
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    if (!pair) throw new PfError('HTTP-403', pairOutOfScope);
    const pinned = { profile, project, cwd: pair.workspace };
    const shown = await reader.show(pinned, id);
    verify();
    if (!shown.ok) throw new PfError('HTTP-404', '无法读取此项目的记忆。');
    const result = await source.comment(pinned, id, written);
    verifyWritten(verify);
    return commentAnswer(result, '这条记忆');
  };
}
