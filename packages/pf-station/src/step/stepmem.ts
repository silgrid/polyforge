// stepmem.ts — the step agent's memory face behind `pf step recall`, `pf step memory show` and `pf step remember`
// (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepmem.go). stepcall.ts serves each as a /step/call verb
// through the forwarders below. A step agent holds no AIHub credential: the station forwards with the Cell's own
// client. The work item — and with it the project — comes from the caller's token (its dispatch's claims), never
// from the request or the caller's environment; Go's peerStepOrigin (the UDS peer's process tree) is gone with the
// token (plan-arch §3).
//
// Reach: a step agent cannot reach the read-only web console or the browse mode. The station proxies no /web/ route
// to an agent, a step process holds no AIHub key, and the search forwarder below forwards only q/type/tags/limit/
// match plus the job's project — a cursor or a sort value a caller may send is dropped, and the empty-q browse
// shape is refused before anything is forwarded.

import { capsule, stepmem } from '@polyforge/pf-core';
import { pathEscape, GoValues } from '@polyforge/pf-core/aihub';
import { gotext } from '@polyforge/pf-core/config';
import { ERROR_CODES, GoRawJSON, decode, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { answerError, answerErrorOf, answerJSON, type RouteRequest } from '../routes/index.ts';
import { readCapsuleExecution } from './lanegraph.ts';
import type { StepCell, StepHub, StepJob } from './types.ts';

/** Go's refusal of a caller that is no step (peerStepOrigin's notStep). */
export const notStep = 'serves step agents only (the caller is no step process of this daemon)';

/**
 * Go stepCaller: the request's step job, or the refusal. The caller is the dispatch its step token names; a user
 * (no token) or task identity is refused DAEMON-403, a dispatch whose work item has no live job on the routed Cell
 * DAEMON-404.
 */
export function stepCaller(path: string, req: Pick<RouteRequest, 'identity'>, cell: StepCell | null): { j: StepJob } | { answer: EngineResponse } {
  const id = req.identity;
  if (id.kind !== 'step') return { answer: answerError(ERROR_CODES.ErrDaemonForbidden, path + ': ' + notStep) };
  const c = id.claims;
  const ji = cell?.info(c.wi) ?? null;
  if (ji === null || ji.project === '') {
    return { answer: answerError(ERROR_CODES.ErrDaemonNotFound, 'work item ' + c.wi + ' of the calling step is not running on this daemon') };
  }
  return { j: { wi: ji.workItem, slug: ji.slug, project: ji.project, step: c.step, attempt: c.spawnN, capsuleDir: ji.capsuleDir } };
}

/** The Cell's AIHub client, or the error a call without one answers. */
export function hubOf(cell: StepCell): StepHub {
  if (cell.hub === null) throw new Error('this Cell has no AIHub client');
  return cell.hub;
}

/** A query's reading (url.Values.Get: "" when absent); a Map or a URLSearchParams. */
export interface QueryGet {
  get(k: string): string | null | undefined;
}

/**
 * Go forwardMemorySearchQuery: one search scoped to project; who names the caller in the refusal of a
 * foreign-project ask. The forwarded shape is fixed: the job's project, q, and — when present — type/tags/limit/
 * match, plus the excerpt size. Nothing else rides: a browse-shaped request (a paging cursor or a sort value) is
 * answered as a keyword search of the q it carries, and an empty q is refused — a step agent never reaches AIHub's
 * browse mode. (E7's task memory search forwards through it too.)
 */
export async function forwardMemorySearchQuery(cell: StepCell, q: QueryGet, project: string, who: string): Promise<EngineResponse> {
  const get = (k: string) => q.get(k) ?? '';
  const p = get('project');
  if (p !== '' && p !== project) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `${who} reads project ${gotext.goQuote(project)} only (asked for ${gotext.goQuote(p)})`);
  }
  if (gotext.trimSpace(get('q')) === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'a query (q) is required');
  const v = new GoValues().set('project', project).set('q', get('q')).set('excerpt', '120');
  for (const k of ['type', 'tags', 'limit', 'match']) if (get(k) !== '') v.set(k, get(k));
  let raw: Uint8Array | null;
  try {
    raw = await hubOf(cell).doRaw('GET', '/api/v1/memories/search?' + v.encode());
  } catch (e) {
    return answerErrorOf(e);
  }
  return answerRawJSON(raw);
}

/** A raw JSON answer, Content-Type set (Go: the json.RawMessage written as it is). */
function answerRawJSON(raw: Uint8Array | null): EngineResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: raw ?? new Uint8Array(0) };
}

const IDs: GoType<{ id?: string; project_id?: string }> = go.struct('', () => [go.field('id', go.string), go.field('project_id', go.string)]);

/** Go forwardMemoryRead: one memory of project (MEM-404 for any other). */
export async function forwardMemoryRead(cell: StepCell, id: string, project: string): Promise<EngineResponse> {
  const fail = (err: unknown): EngineResponse => {
    const ae = asPfError(err);
    if (ae !== null && ae.httpStatus < 500) return answerError(ERROR_CODES.ErrMemNotFound, 'memory ' + id + ' not found in project ' + project);
    return answerErrorOf(err);
  };
  let hub: StepHub;
  try {
    hub = hubOf(cell);
  } catch (e) {
    return answerErrorOf(e);
  }
  let meta: Buffer | null;
  try {
    meta = await hub.doRaw('GET', '/api/v1/memories/' + pathEscape(id));
  } catch (e) {
    return fail(e);
  }
  const entry = parseIDs(meta);
  let proj: { id?: string; project_id?: string };
  try {
    proj = parseIDs(await hub.doRaw('GET', '/api/v1/projects/' + pathEscape(project)), true);
  } catch (e) {
    return answerErrorOf(e);
  }
  if (!entry.project_id || entry.project_id !== (proj.id ?? '')) return fail(new PfError(ERROR_CODES.ErrMemNotFound, ''));
  let body: Buffer;
  try {
    body = await hub.getMemoryContent(id);
  } catch (e) {
    return fail(e);
  }
  const out = { meta: meta === null ? null : new GoRawJSON(gotext.decodeGoString(meta)), content: gotext.decodeGoString(body) };
  return answerJSON(200, marshal(go.any, out));
}

/** The {id, project_id} of a JSON answer ({} when it is none); strict: an unreadable answer throws (Go's Do decode). */
function parseIDs(raw: Uint8Array | null, strict = false): { id?: string; project_id?: string } {
  if (raw === null) return {};
  try {
    return decode(IDs, gotext.decodeGoString(raw)) ?? {};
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
export const StepRememberRequest: GoType<StepRememberRequest> = go.struct('daemon.stepRememberRequest', () => [
  go.field('Type', go.string),
  go.field('Title', go.string),
  go.field('Content', go.string),
  go.field('Project', go.string),
  go.field('Tags', go.slice(go.string)),
  go.field('work_item', go.string),
]);

const StoredID: GoType<{ ID?: string }> = go.struct('', () => [go.field('ID', go.string)]);

/**
 * Go stepRememberAs: stores req as the step j's summary, stamped with the calling dispatch's writer identity: kind
 * "step" and the work item / step / attempt / model of the dispatch the token names (stepWriterModel) — the caller
 * cannot self-report a writer (its args are decoded strictly and carry none of the fields).
 */
export async function stepRememberAs(cell: StepCell, j: StepJob, req: StepRememberRequest): Promise<EngineResponse> {
  const project = req.Project ?? '';
  const workItem = req.work_item ?? '';
  if (project !== '' && project !== j.project) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `a step of ${j.wi} writes to project ${gotext.goQuote(j.project)} only (got ${gotext.goQuote(project)})`);
  }
  if (workItem !== '' && workItem !== j.wi && workItem !== j.slug) {
    return answerError(ERROR_CODES.ErrDaemonForbidden, `a step memory is attributed to its own work item ${j.wi} (got ${gotext.goQuote(workItem)})`);
  }
  const title = req.Title ?? '';
  const content = req.Content ?? '';
  let why = stepmem.check(req.Type ?? '', title, req.Tags ?? null, content);
  const key = cell.apiKey();
  if (why === '' && key !== '' && (title + content).includes(key)) why = "the memory carries the daemon's credential value";
  if (why !== '') return answerError(ERROR_CODES.ErrMemBadInput, why);
  const [model, trusted] = stepWriterModel(await readCapsuleExecution(j.capsuleDir), j.step, j.attempt);
  if (!trusted) {
    return answerError(
      ERROR_CODES.ErrDaemonBadInput,
      `a step memory is stamped with its own dispatch's model, and work item ${j.wi}'s execution record does not name the calling dispatch (step ${gotext.goQuote(j.step)}, attempt ${j.attempt}) as its current one; nothing was stored`,
    );
  }
  // Q4's 可空约定: a trusted dispatch whose candidate is empty stores a null model, never an invented one.
  const body = {
    project: j.project,
    work_item_id: j.wi,
    type: req.Type ?? '',
    visibility: 'project',
    title: gotext.trimSpace(title),
    content,
    tags: req.Tags ?? null,
    idempotency_key: stepmem.idempotencyKey(j.wi, j.step, j.attempt),
    writer_kind: 'step',
    writer_details: { work_item: j.wi, step: j.step, attempt: j.attempt, model: model === '' ? null : model },
  };
  let hub: StepHub;
  try {
    hub = hubOf(cell);
  } catch (e) {
    return answerErrorOf(e);
  }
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
    id = stored === null ? '' : (decode(StoredID, gotext.decodeGoString(stored))?.ID ?? '');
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
    if (prev !== null && gotext.trimSpace(gotext.decodeGoString(prev)) !== gotext.trimSpace(content)) {
      return answerError(ERROR_CODES.ErrDaemonConflict, `this step already stored its summary ${id}; summaries are not edited — put corrections into the one call`);
    }
  }
  return answerRawJSON(stored);
}

/**
 * Go stepWriterModel: the model of the calling dispatch from the capsule's execution record. The record's own
 * step_start wrote the candidate BEFORE the dispatch's agent ran and cleared the ordinal when the dispatch settled,
 * so a record that still names the caller's spawn (dispatch == attempt) on an in-progress step proves the model of
 * THIS dispatch. trusted false — the record absent or torn, the step missing or settled, the ordinal naming another
 * dispatch — refuses the write; trusted with an empty candidate stores a null model.
 */
export function stepWriterModel(ex: capsule.Execution | null, step: string, attempt: number): [model: string, trusted: boolean] {
  if (ex === null) return ['', false];
  const st = ex.steps?.[step] ?? null;
  if (st === null || st.status !== capsule.StepInProgress || BigInt(st.dispatch ?? 0) !== BigInt(attempt)) return ['', false];
  return [st.candidate ?? '', true];
}
