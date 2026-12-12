import { isAbsolute } from 'node:path';
import {
  pairOutOfScope, profileName, projectName, scopePairs, scopeUnavailable, workspaceParam, type WorkspaceScope,
} from '@polyforge/workspace';
import { object as record, type Service } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';

// Keep the source fields and body cap aligned with pi-web/lib/polyforge-memory*.ts.
// The workstation image packages this service independently of pi-web.
const browseLimit = 20;
const searchLimit = 200;
const queryMaxBytes = 1024;
const cursorMaxBytes = 1024;
const bodyMaxBytes = 256 * 1024;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const memoryId = /^mem_[A-Za-z0-9]{1,124}$/;
const projectId = /^prj_[A-Za-z0-9]{1,124}$/;

/** The memory route authorizes this tuple (a Pair of the request's scope) before calling the reader. */
type MemoryScope = Readonly<{ profile: string; project: string; cwd: string }>;

/** Omit q to browse. after is a cursor from a browse in the same scope. */
type MemoryListInput = { q?: unknown; after?: unknown };

type MemoryHit = { id: string; title: string; project: string; type: string; updatedAt: string };
type MemoryPage = { items: MemoryHit[]; nextCursor?: string };
export type MemoryDetail = MemoryHit & { text: string };
type MemoryResult<T> = { ok: true; value: T } | { ok: false; reason: 'invalid' | 'unavailable' };

type JsonObject = Record<string, unknown>;

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes && !controls.test(value)
    && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function token(value: unknown, maxBytes: number, pattern: RegExp): value is string {
  return boundedText(value, maxBytes) && pattern.test(value);
}

function validScope(scope: MemoryScope): boolean {
  return token(scope?.profile, 32, profileName) && token(scope.project, 128, projectName)
    && boundedText(scope.cwd, 4096) && isAbsolute(scope.cwd);
}

function validCursor(value: unknown): value is string {
  return boundedText(value, cursorMaxBytes) && value.trim() !== '' && !value.startsWith('-');
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function projectHit(row: JsonObject, project: string): MemoryHit | undefined {
  const id = text(row.id);
  if (!token(id, 128, memoryId)) return;
  return { id, title: text(row.title), project, type: text(row.type), updatedAt: text(row.updated_at) };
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
  async function read(call: Promise<unknown>, signal?: AbortSignal) {
    try { return record(await call); } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      return undefined;
    }
  }

  return {
    async list(scope: MemoryScope, input: MemoryListInput = {}, signal?: AbortSignal): Promise<MemoryResult<MemoryPage>> {
      if (!validScope(scope)) return { ok: false, reason: 'invalid' };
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
      const raw = await read(source.recall(scope, {
        q: query ?? '', limit, after: after ?? '', sort: query === undefined ? 'updated' : '',
      }, signal), signal);
      if (!raw || !Array.isArray(raw.items)) return { ok: false, reason: 'unavailable' };
      const items: MemoryHit[] = [];
      for (const entry of raw.items.slice(0, limit)) {
        const row = record(entry);
        const hit = row && projectHit(row, project);
        if (hit) items.push(hit);
      }
      const value: MemoryPage = { items };
      if (query === undefined && validCursor(raw.next_cursor)) value.nextCursor = raw.next_cursor;
      return { ok: true, value };
    },

    async show(scope: MemoryScope, id: unknown, signal?: AbortSignal): Promise<MemoryResult<MemoryDetail>> {
      if (!validScope(scope) || !token(id, 128, memoryId)) return { ok: false, reason: 'invalid' };
      // `memory show` takes only an ID. Resolve the authorized project name to
      // its ID before allowing the detail's metadata or body to leave the reader.
      const pinned = { profile: scope.profile, project: scope.project, cwd: scope.cwd };
      const project = await read(source.project(pinned, signal), signal);
      if (!project || project.name !== pinned.project || !token(project.id, 128, projectId)) {
        return { ok: false, reason: 'unavailable' };
      }
      const raw = await read(source.show(pinned, id, signal), signal);
      if (!raw || raw.id !== id || raw.project_id !== project.id || typeof raw.content !== 'string') {
        return { ok: false, reason: 'unavailable' };
      }
      const hit = projectHit(raw, pinned.project);
      if (!hit) return { ok: false, reason: 'unavailable' };
      return { ok: true, value: { ...hit, text: capBody(raw.content) } };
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
