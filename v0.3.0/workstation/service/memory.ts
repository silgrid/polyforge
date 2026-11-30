import { isAbsolute } from 'node:path';
import { pairOutOfScope, profileName, projectName, scopePairs, scopeUnavailable, workspaceParam } from './data-scope.ts';
import { HttpError, json } from './http.ts';
import { runPf } from './pf-run.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';

// Keep the source fields, filter choices and body cap aligned with pi-web/lib/polyforge-memory*.ts.
// The workstation image packages this service independently of pi-web.
export const memoryTypes = ['*', 'doc.*', 'experience.*', 'fact.*', 'methodology.*', 'rule.*'] as const;
const browseLimit = 20;
const searchLimit = 200;
const queryMaxBytes = 1024;
const cursorMaxBytes = 1024;
const bodyMaxBytes = 256 * 1024;
const readTimeoutMs = 5000;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const memoryId = /^mem_[A-Za-z0-9]{1,124}$/;
const projectId = /^prj_[A-Za-z0-9]{1,124}$/;

/** The memory route authorizes this tuple (a Pair of the request's scope) before calling the reader. */
export type MemoryScope = Readonly<{ profile: string; project: string; cwd: string }>;

/** Omit q to browse. after is a cursor from a browse in the same scope and type. */
export type MemoryListInput = { type?: unknown; q?: unknown; after?: unknown };

export type MemoryHit = { id: string; title: string; project: string; type: string; updatedAt: string };
export type MemoryPage = { items: MemoryHit[]; nextCursor?: string };
export type MemoryDetail = MemoryHit & { text: string };
export type MemoryResult<T> = { ok: true; value: T } | { ok: false; reason: 'invalid' | 'unavailable' };

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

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

/** pfBin is an absolute path supplied by trusted service configuration. */
export function createMemoryReader(pfBin: string) {
  const hasBinary = boundedText(pfBin, 4096) && isAbsolute(pfBin);

  async function read(scope: MemoryScope, args: string[]): Promise<JsonObject | undefined> {
    if (!hasBinary) return;
    const result = await runPf(pfBin, ['--profile', scope.profile, '--json', ...args], { cwd: scope.cwd, timeoutMs: readTimeoutMs });
    return result.kind === 'json' ? object(result.value) : undefined;
  }

  return {
    async list(scope: MemoryScope, input: MemoryListInput = {}): Promise<MemoryResult<MemoryPage>> {
      if (!validScope(scope)) return { ok: false, reason: 'invalid' };
      const { q, after } = input;
      const type = input.type === undefined ? '*' : input.type;
      if (typeof type !== 'string' || !memoryTypes.some(choice => choice === type)) return { ok: false, reason: 'invalid' };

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
      const args = ['recall', '--project', project, '--limit', String(limit)];
      if (query === undefined) args.push('--sort', 'updated');
      if (after !== undefined) args.push('--after', after);
      if (type !== '*') args.push('--type', type);
      if (query !== undefined) args.push(query);

      const raw = await read(scope, args);
      if (!raw || !Array.isArray(raw.items)) return { ok: false, reason: 'unavailable' };
      const items: MemoryHit[] = [];
      for (const entry of raw.items.slice(0, limit)) {
        const row = object(entry);
        const hit = row && projectHit(row, project);
        if (hit) items.push(hit);
      }
      const value: MemoryPage = { items };
      if (query === undefined && validCursor(raw.next_cursor)) value.nextCursor = raw.next_cursor;
      return { ok: true, value };
    },

    async show(scope: MemoryScope, id: unknown): Promise<MemoryResult<MemoryDetail>> {
      if (!validScope(scope) || !token(id, 128, memoryId)) return { ok: false, reason: 'invalid' };
      // `memory show` takes only an ID. Resolve the authorized project name to
      // its ID before allowing the detail's metadata or body to leave the reader.
      const pinned = { profile: scope.profile, project: scope.project, cwd: scope.cwd };
      const project = await read(pinned, ['projects', 'get', pinned.project]);
      if (!project || project.name !== pinned.project || !token(project.id, 128, projectId)) {
        return { ok: false, reason: 'unavailable' };
      }
      const raw = await read(pinned, ['memory', 'show', id]);
      if (!raw || raw.id !== id || raw.project_id !== project.id || typeof raw.content !== 'string') {
        return { ok: false, reason: 'unavailable' };
      }
      const hit = projectHit(raw, pinned.project);
      if (!hit) return { ok: false, reason: 'unavailable' };
      return { ok: true, value: { ...hit, text: capBody(raw.content) } };
    },
  };
}

const memoryRoute = /^\/api\/memory(?:\/(mem_[A-Za-z0-9]{1,124}))?$/;

/**
 * GET /api/memory[/mem_*]?profile&project[&workspace][&q&cursor]: one Pair's
 * memories. The Pair must belong to the request's scope (one workspace, or
 * every registered one); pf reads it with --profile in that workspace.
 */
export function createMemoryRoute(pf: string, scope: WorkspaceScope): RouteHandler {
  const reader = createMemoryReader(pf);
  return async (req, res, url, { verify }) => {
    const route = memoryRoute.exec(url.pathname);
    if (!route) return false;
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const id = route[1];
    const query = url.searchParams;
    const allowed = id ? ['profile', 'project', 'workspace'] : ['profile', 'project', 'workspace', 'q', 'cursor'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new HttpError(400, '记忆查询参数无效。');
    }
    const workspace = workspaceParam(query.get('workspace'));
    const profile = query.get('profile');
    const project = query.get('project');
    if (!profile || !project) throw new HttpError(400, '请指定 Cell 和项目。');
    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs) {
      if (id) throw new HttpError(503, scopeUnavailable);
      json(res, 200, { pair: null, pairs: [], items: [], unavailable: scopeUnavailable });
      return true;
    }
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    if (!pair) throw new HttpError(403, pairOutOfScope);
    const pinned = { profile, project, cwd: pair.workspace };
    if (id) {
      const result = await reader.show(pinned, id);
      verify();
      if (!result.ok) throw new HttpError(result.reason === 'invalid' ? 400 : 404, '无法读取此项目的记忆。');
      json(res, 200, { memory: result.value });
      return true;
    }
    const result = await reader.list(pinned, { q: query.get('q') ?? undefined, after: query.get('cursor') ?? undefined });
    verify();
    if (!result.ok) {
      if (result.reason === 'invalid') throw new HttpError(400, '记忆搜索条件无效。');
      json(res, 200, { pair, pairs, items: [], unavailable: '当前无法读取项目记忆。' });
      return true;
    }
    json(res, 200, { pair, pairs, ...result.value });
    return true;
  };
}
