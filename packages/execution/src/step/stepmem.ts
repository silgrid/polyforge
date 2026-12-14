import { diagnosticString as quoted } from '@polyforge/kernel';
import { trimSpace } from '../request.ts';
import { hubFields } from './hub-data.ts';
import * as stepmem from '@polyforge/memory';
import { byteText, GoRawJSON } from '@polyforge/kernel';
import { ERROR_CODES, encodeDocument } from '@polyforge/contract/host';
import { PfError, asPfError } from '@polyforge/kernel';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerErrorOf, answerJSON } from '@polyforge/contract/host';
import type { StepHubContext, StepHub, StepJob } from './types.ts';

/** A query's reading (url.Values.Get: "" when absent); a Map or a URLSearchParams. */
export interface QueryGet {
  get(k: string): string | null | undefined;
}

/**
 * Go forwardMemorySearchQuery: one search scoped to project; who names the caller in the refusal of a
 * foreign-project ask. The search is the client's keyword retrieval — the job's project and q, plus type/tags/
 * limit/match when present — so nothing browse-shaped rides: an empty q is refused — a step agent never reaches
 * AIHub's browse mode. (E7's task memory search forwards through it too.)
 */
export async function forwardMemorySearchQuery(cell: StepHubContext, q: QueryGet, project: string, who: string): Promise<EngineResponse> {
  const get = (k: string) => q.get(k) ?? '';
  const p = get('project');
  if (p !== '' && p !== project) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `${who} reads project ${quoted(project)} only (asked for ${quoted(p)})`);
  }
  if (trimSpace(get('q')) === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'a query (q) is required');
  const tags = get('tags');
  const limit = Number(get('limit'));
  const raw: Uint8Array | null = await cell.hub.searchMemories({
    project,
    q: get('q'),
    type: get('type') || undefined,
    ...(tags !== '' ? { tags: tags.split(',') } : {}),
    ...(limit > 0 ? { limit } : {}),
    match: get('match') || undefined,
  });
  return answerRawJSON(raw);
}

/** A raw JSON answer, Content-Type set (Go: the json.RawMessage written as it is). */
function answerRawJSON(raw: Uint8Array | null): EngineResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: raw ?? new Uint8Array(0) };
}


/** Go forwardMemoryRead: one memory of project (MEM-404 for any other). */
export async function forwardMemoryRead(cell: StepHubContext, id: string, project: string): Promise<EngineResponse> {
  const fail = (err: unknown): EngineResponse => {
    const ae = asPfError(err);
    if (ae !== null && ae.httpStatus < 500) return answerError(ERROR_CODES.ErrMemNotFound, 'memory ' + id + ' not found in project ' + project);
    return answerErrorOf(err);
  };
  const hub: StepHub = cell.hub;
  let meta: Buffer | null;
  try {
    meta = await hub.getMemory(id);
  } catch (e) {
    return fail(e);
  }
  const entry = parseIDs(meta);
  const proj = parseIDs(await hub.getProject(project), true);
  if (!entry.project_id || entry.project_id !== (proj.id ?? '')) return fail(new PfError(ERROR_CODES.ErrMemNotFound, ''));
  let body: Buffer;
  try {
    body = await hub.getMemoryContent(id);
  } catch (e) {
    return fail(e);
  }
  const out = { meta: meta === null ? null : new GoRawJSON(byteText(meta)), content: byteText(body) };
  return answerJSON(200, encodeDocument(out));
}

/** The {id, project_id} of a JSON answer ({} when it is none); strict: an unreadable answer throws (Go's Do decode). */
function parseIDs(raw: Uint8Array | null, strict = false): { id?: string; project_id?: string } {
  if (raw === null) return {};
  try {
    return hubFields(raw, ['id', 'project_id']);
  } catch (e) {
    if (strict) throw e;
    return {};
  }
}

/** A step's memory write (Go stepRememberRequest: Type, Title, Content, Project, Tags untagged; work_item). */
export interface StepRememberRequest {
  Type?: string;
  Title?: string;
  Content?: string;
  Project?: string;
  Tags?: string[] | null;
  work_item?: string;
}


/**
 * Go stepRememberAs: stores req as the step j's summary, stamped with the calling dispatch's writer identity: kind
 * "step" and the work item / step / attempt / model of the dispatch the token names (stepWriterModel) — the caller
 * cannot self-report a writer (its args are decoded strictly and carry none of the fields).
 */
export async function stepRememberAs(cell: StepHubContext, j: StepJob, req: StepRememberRequest): Promise<EngineResponse> {
  const project = req.Project ?? '';
  const workItem = req.work_item ?? '';
  if (project !== '' && project !== j.project) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `a step of ${j.wi} writes to project ${quoted(j.project)} only (got ${quoted(project)})`);
  }
  if (workItem !== '' && workItem !== j.wi && workItem !== j.slug) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `a step memory is attributed to its own work item ${j.wi} (got ${quoted(workItem)})`);
  }
  const title = req.Title ?? '';
  const content = req.Content ?? '';
  const why = stepmem.check(req.Type ?? '', title, req.Tags ?? null, content);
  if (why !== '') return answerError(ERROR_CODES.ErrMemBadInput, why);
  const model = j.model;
  const body = {
    project: j.project,
    work_item_id: j.wi,
    type: req.Type ?? '',
    visibility: 'project',
    title: trimSpace(title),
    content,
    tags: req.Tags ?? null,
    // keyed by work item and step, not dispatch: a wrap step dispatched again — retried, restarted, re-claimed on
    // another machine — answers the summary its first dispatch stored instead of storing a second
    idempotency_key: stepmem.idempotencyKey(j.wi, j.step, 0),
    writer_kind: 'step',
    writer_details: { work_item: j.wi, step: j.step, attempt: j.attempt, model: model === '' ? null : model },
  };
  const hub: StepHub = cell.hub;
  let stored: Buffer | null;
  try {
    stored = await hub.doRaw('POST', '/api/v1/memories', body);
  } catch (e) {
    if (asPfError(e) === null) {
      return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'aihub unreachable, the memory was not stored: ' + (e as Error).message);
    }
    return answerErrorOf(e);
  }
  // AIHub replays the key's first memory without comparing bodies: a different body is a second summary, refused
  // rather than dropped
  let id = '';
  try {
    id = stored === null ? '' : (hubFields(stored, ['id']).id ?? '');
  } catch {
    id = '';
  }
  if (id !== '') {
    let prev: Buffer | null = null;
    try {
      prev = await hub.getMemoryContent(id);
    } catch {
      prev = null;
    }
    if (prev !== null && trimSpace(byteText(prev)) !== trimSpace(content)) {
      return answerError(ERROR_CODES.ErrDaemonConflict, `this work item's ${j.step} step already stored its summary ${id}; summaries are not edited — put corrections into the one call`);
    }
  }
  return answerRawJSON(stored);
}
