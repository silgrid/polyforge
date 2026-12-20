import { laneOps, type LaneChatInput, type LaneDraftOpen, type LaneDraftUpdate, type LaneFiles, type Operation } from '@polyforge/contract';
import type { createDraftService, LaneErrorCode, workflow } from '@polyforge/workflow';

export class LaneRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaneRequestError';
  }
}

export type LaneScopeQuery = { workspace: string; project: string; profile?: string };
export type LaneBody = Record<string, unknown>;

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
const filesOf = (data: LaneBody): LaneFiles => {
  const files = data.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new LaneRequestError('Expected lane files');
  const out: LaneFiles = {};
  for (const [path, value] of Object.entries(files as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new LaneRequestError(`Expected text for ${path}`);
    out[path] = value;
  }
  return out;
};
const recordOf = (value: unknown, key: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LaneRequestError(`Expected ${key}`);
  return value as Record<string, unknown>;
};

export function parseLaneBody(row: Operation, body: unknown, query: URLSearchParams): LaneBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LaneRequestError('Expected a JSON object');
  const data = body as LaneBody;
  if (row.method === 'POST' && row.path === '/api/lanes/write') {
    allowed(data, ['name', 'files', 'ifHash']);
    const ifHash = text(data, 'ifHash', false);
    return { name: text(data, 'name'), files: filesOf(data), ...(ifHash !== undefined ? { ifHash } : {}) };
  }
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
  if (row.method === 'POST' && row.path === '/api/lanes/drafts') {
    allowed(data, ['kind', 'name', 'summary', 'source']);
    const kind = data.kind;
    if (kind !== 'new' && kind !== 'edit' && kind !== 'clone') throw new LaneRequestError('Expected draft kind');
    const summary = text(data, 'summary', false);
    const source = text(data, 'source', false);
    const open: LaneDraftOpen = { kind, name: text(data, 'name')!, ...(summary !== undefined ? { summary } : {}), ...(source !== undefined ? { source } : {}) };
    return open as unknown as LaneBody;
  }
  if (row.method === 'PUT' && row.path === '/api/lanes/drafts/{id}') {
    allowed(data, ['ifRevision', 'name', 'summary', 'header', 'body', 'files', 'conversation', 'input']);
    const update: LaneDraftUpdate & { ifRevision: number } = { ifRevision: integer(data.ifRevision, 'ifRevision') };
    if (data.name !== undefined) update.name = text(data, 'name')!;
    if (data.summary !== undefined) update.summary = text(data, 'summary', false)!;
    if (data.header !== undefined) update.header = recordOf(data.header, 'header') as unknown as LaneDraftUpdate['header'];
    if (data.body !== undefined) update.body = text(data, 'body', false)!;
    if (data.files !== undefined) update.files = filesOf(data);
    if (data.conversation !== undefined) {
      if (!Array.isArray(data.conversation)) throw new LaneRequestError('Expected conversation');
      update.conversation = data.conversation as unknown as LaneDraftUpdate['conversation'];
    }
    if (data.input !== undefined) update.input = text(data, 'input', false)!;
    return update as unknown as LaneBody;
  }
  if (row.method === 'DELETE' && row.path === '/api/lanes/drafts/{id}') {
    allowed(data, ['ifRevision']);
    const fromBody = data.ifRevision;
    const fromQuery = query.get('ifRevision');
    let ifRevision: number | undefined;
    if (fromBody !== undefined) ifRevision = integer(fromBody, 'ifRevision');
    if (fromQuery !== null) {
      if (!/^\d+$/.test(fromQuery)) throw new LaneRequestError('Expected ifRevision');
      const value = Number(fromQuery);
      if (!Number.isSafeInteger(value)) throw new LaneRequestError('Expected ifRevision');
      if (ifRevision !== undefined && ifRevision !== value) throw new LaneRequestError('ifRevision mismatch');
      ifRevision = value;
    }
    return ifRevision === undefined ? {} : { ifRevision };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/drafts/{id}/save') {
    allowed(data, ['ifRevision']);
    return { ifRevision: integer(data.ifRevision, 'ifRevision') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/drafts/{id}/apply') {
    allowed(data, ['ifRevision', 'proposalId']);
    return { ifRevision: integer(data.ifRevision, 'ifRevision'), proposalId: text(data, 'proposalId') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/drafts/{id}/chat') {
    allowed(data, ['ifRevision', 'message', 'retryLast']);
    const message = text(data, 'message', false);
    if (data.retryLast !== undefined && typeof data.retryLast !== 'boolean') throw new LaneRequestError('Expected retryLast');
    const input: LaneChatInput = { ifRevision: integer(data.ifRevision, 'ifRevision'),
      ...(message !== undefined ? { message } : {}), ...(data.retryLast !== undefined ? { retryLast: data.retryLast } : {}) };
    return input as unknown as LaneBody;
  }
  throw new LaneRequestError(`Unsupported lane request: ${row.method} ${row.path}`);
}

export async function laneAnswer(row: Operation, input: {
  lanes: ReturnType<typeof workflow>['lanes'];
  scope: { workspace: string; project: string; profile: string };
  payload: () => LaneBody;
  name: (value: unknown) => string;
  drafts: () => ReturnType<typeof createDraftService>;
  draftId: string;
  query: URLSearchParams;
  chatSignal: () => AbortSignal;
}): Promise<unknown> {
  const { lanes, scope, payload, name, drafts, draftId, query, chatSignal } = input;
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
    case laneOps.write: {
      const p = payload();
      await lanes.write(name(p.name), p.files as LaneFiles, p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {});
      return { ok: true };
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
    case laneOps.drafts: return { drafts: await drafts().list(scope) };
    case laneOps.openDraft: return await drafts().open(scope, payload() as unknown as LaneDraftOpen);
    case laneOps.readDraft: return await drafts().read(scope, draftId);
    case laneOps.writeDraft:
      return await drafts().update(scope, draftId, payload() as unknown as LaneDraftUpdate & { ifRevision: number });
    case laneOps.deleteDraft:
      await drafts().discard(scope, draftId, payload() as { ifRevision?: number });
      return { ok: true };
    case laneOps.saveDraft:
      return await drafts().save(scope, draftId, payload() as { ifRevision: number });
    case laneOps.applyProposal:
      return await drafts().apply(scope, draftId, payload() as { ifRevision: number; proposalId: string });
    case laneOps.chatDraft:
      return await drafts().chat(scope, draftId, payload() as unknown as LaneChatInput, chatSignal());
  }
}
