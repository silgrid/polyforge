import { laneOps, type LaneOpenCopyInput, type Operation } from '@polyforge/contract';
import { LaneError, type LaneErrorCode, type workflow } from '@polyforge/workflow';

export class LaneRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaneRequestError';
  }
}

export type LaneScopeQuery = { workspace: string; project: string; profile?: string };
export type LaneBody = Record<string, unknown>;
export type LaneRouteHooks = {
  ensureSession?: (input: { id: string; harness: import('@polyforge/contract').CandidateHarness }) => Promise<unknown>;
  workflowSessions?: (query: URLSearchParams) => Promise<unknown> | unknown;
};

export function parseLaneQuery(params: URLSearchParams): LaneScopeQuery {
  const workspace = params.get('workspace');
  const project = params.get('project');
  if (!workspace) throw new LaneRequestError('Expected workspace');
  if (project === null) throw new LaneRequestError('Expected project');
  const profile = params.get('profile');
  return { workspace, project, ...(profile !== null && profile !== '' ? { profile } : {}) };
}

export function laneErrorStatus(code: LaneErrorCode, unavailable = 503): number {
  switch (code) {
    case 'lane-not-found': return 404;
    case 'lane-readonly': return 403;
    case 'lane-invalid': return 422;
    case 'lane-unavailable': return unavailable;
    case 'lane-conflict':
    case 'lane-name-conflict':
    case 'lane-stale': return 409;
  }
}

export function catalogQuery(q: URLSearchParams): { name: string; version: number } | undefined {
  if (!q.has('version')) return undefined;
  const name = q.get('name') ?? '', raw = q.get('version') ?? '';
  if (!name || !/^[1-9]\d*$/.test(raw)) throw new LaneRequestError('Expected lane name and positive version');
  return { name, version: Number(raw) };
}

export const laneErrorCode = (code: LaneErrorCode) => code === 'lane-readonly' ? 'lane-builtin-readonly' : code;

const allowed = (data: LaneBody, keys: readonly string[]) => {
  for (const key of Object.keys(data)) if (!keys.includes(key)) throw new LaneRequestError(`Unexpected field: ${key}`);
};
const text = (data: LaneBody, key: string, required = true): string | undefined => {
  const value = data[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value)) throw new LaneRequestError(`Expected ${key}`);
  return value as string;
};
const integer = (value: unknown, key: string, min = 0): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new LaneRequestError(`Expected ${key}`);
  return value;
};

export function parseLaneBody(row: Operation, body: unknown): LaneBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LaneRequestError('Expected a JSON object');
  const data = body as LaneBody;
  if (row.method === 'POST' && row.path === '/api/lanes/remove') {
    allowed(data, ['name', 'ifHash']);
    return { name: text(data, 'name'), ifHash: text(data, 'ifHash') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/publish') {
    allowed(data, ['name']);
    return { name: text(data, 'name') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/install') {
    allowed(data, ['name', 'version']);
    return { name: text(data, 'name'), version: integer(data.version, 'version', 1) };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/builtin') {
    allowed(data, ['name', 'seedHash', 'expect', 'ifHash']);
    const expect = data.expect;
    if (expect !== 'installed' && expect !== 'absent') throw new LaneRequestError('Expected expect');
    const ifHash = text(data, 'ifHash', false);
    return { name: text(data, 'name'), seedHash: text(data, 'seedHash'), expect,
      ...(ifHash !== undefined ? { ifHash } : {}) };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/copies') {
    allowed(data, ['kind', 'name', 'summary', 'source']);
    const kind = data.kind;
    if (kind !== 'new' && kind !== 'edit' && kind !== 'clone') throw new LaneRequestError('Expected copy kind');
    const summary = text(data, 'summary', false);
    const source = text(data, 'source', false);
    const open: LaneOpenCopyInput = { kind, name: text(data, 'name')!, ...(summary !== undefined ? { summary } : {}), ...(source !== undefined ? { source } : {}) };
    return open as unknown as LaneBody;
  }
  if (row.method === 'PUT' && row.path === '/api/lanes/copies/{id}') {
    allowed(data, ['path', 'content', 'ifHash']);
    if (typeof data.content !== 'string') throw new LaneRequestError('Expected content');
    const ifHash = text(data, 'ifHash', false);
    return { path: text(data, 'path'), content: data.content, ...(ifHash !== undefined ? { ifHash } : {}) };
  }
  if (row.method === 'DELETE' && row.path === '/api/lanes/copies/{id}') {
    allowed(data, []);
    return {};
  }
  if (row.method === 'POST' && row.path === '/api/lanes/copies/{id}/save') {
    allowed(data, []);
    return {};
  }
  if (row.method === 'POST' && row.path === '/api/lanes/versions/start') {
    allowed(data, ['name', 'version']);
    return { name: text(data, 'name'), version: text(data, 'version') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/sessions') {
    allowed(data, ['id', 'harness']);
    return { id: text(data, 'id'), harness: text(data, 'harness') };
  }
  throw new LaneRequestError(`Unsupported lane request: ${row.method} ${row.path}`);
}

export async function laneAnswer(row: Operation, input: {
  lanes: ReturnType<typeof workflow>['lanes'];
  payload: () => LaneBody;
  name: (value: unknown) => string;
  copyId: string;
  query: URLSearchParams;
  hooks?: LaneRouteHooks;
}): Promise<unknown> {
  const { lanes, payload, name, copyId, query, hooks } = input;
  switch (row) {
    case laneOps.list: return { lanes: await lanes.list() };
    case laneOps.read: return await lanes.read(name(query.get('name')));
    case laneOps.seeds: return { seeds: await lanes.seeds() };
    case laneOps.catalog: {
      const detail = catalogQuery(query);
      if (!detail) return { lanes: await lanes.catalog() };
      const catalog = lanes as typeof lanes & { catalogRead(name: string, version: number): Promise<unknown> };
      return { detail: await catalog.catalogRead(detail.name, detail.version) };
    }
    case laneOps.remove: {
      const p = payload();
      await lanes.remove(name(p.name), { ifHash: name(p.ifHash) });
      return { ok: true };
    }
    case laneOps.publish: return await lanes.publish(name(payload().name));
    case laneOps.install: {
      const p = payload();
      return await lanes.install(name(p.name), p.version as number);
    }
    case laneOps.installBuiltin: {
      const p = payload();
      return await lanes.installBuiltin(name(p.name), {
        seedHash: name(p.seedHash), expect: p.expect as 'installed' | 'absent',
        ...(p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {}),
      });
    }
    case laneOps.copies: return { copies: await lanes.listCopies() };
    case laneOps.openCopy: return await lanes.openCopy(payload() as unknown as LaneOpenCopyInput);
    case laneOps.readCopy: return await lanes.readCopy(copyId);
    case laneOps.writeCopy: {
      const p = payload();
      return await lanes.writeCopy(copyId, {
        path: String(p.path), content: String(p.content),
        ...(p.ifHash !== undefined ? { ifHash: String(p.ifHash) } : {}),
      });
    }
    case laneOps.discardCopy:
      await lanes.discardCopy(copyId);
      return { ok: true };
    case laneOps.saveCopy: return await lanes.saveCopy(copyId);
    case laneOps.versions: return { versions: await lanes.versions(name(query.get('name'))) };
    case laneOps.versionContent: {
      const version = query.get('version');
      if (!version) throw new LaneRequestError('Expected version');
      return { version: await lanes.versionContent(name(query.get('name')), version) };
    }
    case laneOps.startFromVersion: {
      const p = payload();
      return await lanes.startFromVersion(name(p.name), name(p.version));
    }
    case laneOps.ensureSession: {
      const p = payload();
      if (!hooks?.ensureSession) throw new LaneError('lane-not-found', 'Workflow sessions are unavailable');
      return await hooks.ensureSession({ id: name(p.id), harness: name(p.harness) as import('@polyforge/contract').CandidateHarness });
    }
    case laneOps.sessions: {
      if (!hooks?.workflowSessions) throw new LaneError('lane-not-found', 'Workflow sessions are unavailable');
      return { sessions: await hooks.workflowSessions(query) };
    }
  }
}
