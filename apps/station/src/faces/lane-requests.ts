import { LANE_TRIAL_FILE, laneOps, type CandidateHarness, type LaneOpenCopyInput, type Operation } from '@polyforge/contract';
import { runTrial } from '@polyforge/execution';
import { LaneError, type LaneErrorCode, type workflow } from '@polyforge/workflow/host';

export class LaneRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaneRequestError';
  }
}

export type LaneBody = Record<string, unknown>;
export type LaneRouteHooks = {
  ensureSession?: (input: { id: string; harness?: CandidateHarness }) => Promise<unknown>;
  workflowSessions?: (query: URLSearchParams) => Promise<unknown> | unknown;
};

export function laneErrorStatus(code: LaneErrorCode, unavailable = 503): number {
  switch (code) {
    case 'lane-not-found': return 404;
    case 'lane-readonly': return 403;
    case 'lane-invalid': return 422;
    case 'lane-unavailable': return unavailable;
    case 'lane-conflict':
    case 'lane-name-conflict':
    case 'lane-running':
    case 'lane-stale': return 409;
  }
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
export function parseLaneBody(row: Operation, body: unknown): LaneBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LaneRequestError('Expected a JSON object');
  const data = body as LaneBody;
  if (row.method === 'POST' && row.path === '/api/lanes/remove') {
    allowed(data, ['name', 'ifHash']);
    return { name: text(data, 'name'), ifHash: text(data, 'ifHash') };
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
    allowed(data, ['overwrite', 'ifHash']);
    if (data.overwrite !== undefined && typeof data.overwrite !== 'boolean') {
      throw new LaneRequestError('Expected overwrite');
    }
    const ifHash = text(data, 'ifHash', false);
    return {
      ...(data.overwrite ? { overwrite: true } : {}),
      ...(ifHash !== undefined ? { ifHash } : {}),
    };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/versions/start') {
    allowed(data, ['name', 'version']);
    return { name: text(data, 'name'), version: text(data, 'version') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/versions/use') {
    allowed(data, ['name', 'version']);
    const version = text(data, 'version', false);
    return { name: text(data, 'name'), ...(version !== undefined ? { version } : {}) };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/versions/keep') {
    allowed(data, ['name']);
    return { name: text(data, 'name') };
  }
  if (row.method === 'POST' && row.path === '/api/lanes/sessions') {
    allowed(data, ['id', 'harness']);
    const harness = text(data, 'harness', false);
    return { id: text(data, 'id'), ...(harness !== undefined && { harness }) };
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
    case laneOps.remove: {
      const p = payload();
      await lanes.remove(name(p.name), { ifHash: name(p.ifHash) });
      return { ok: true };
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
    case laneOps.saveCopy: {
      const p = payload();
      return await lanes.saveCopy(copyId, {
        ...(p.overwrite ? { overwrite: true } : {}),
        ...(p.ifHash !== undefined ? { ifHash: String(p.ifHash) } : {}),
      });
    }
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
    case laneOps.useVersion: {
      const p = payload();
      return await lanes.useVersion(name(p.name), p.version === undefined ? undefined : name(p.version));
    }
    case laneOps.keepMine: {
      const p = payload();
      await lanes.keepMine(name(p.name));
      return { ok: true };
    }
    case laneOps.trial: return await runTrial(await lanes.read(name(query.get('name'))));
    case laneOps.trialCopy: {
      const { header, errors, files } = await lanes.readCopy(copyId);
      if (!header || errors.length) throw new LaneError('lane-invalid', errors.join('；'));
      return await runTrial({ header, trial: files[LANE_TRIAL_FILE] });
    }
    case laneOps.ensureSession: {
      const p = payload();
      if (!hooks?.ensureSession) throw new LaneError('lane-not-found', 'Workflow sessions are unavailable');
      return await hooks.ensureSession({ id: name(p.id), ...(p.harness !== undefined && { harness: name(p.harness) as CandidateHarness }) });
    }
    case laneOps.sessions: {
      if (!hooks?.workflowSessions) throw new LaneError('lane-not-found', 'Workflow sessions are unavailable');
      return { sessions: await hooks.workflowSessions(query) };
    }
  }
}
