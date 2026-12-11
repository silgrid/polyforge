// daemon.ts — the station routes the execution-plane verbs call (polyforge#286
// dev.29 C5; Go: internal/polyforge/cli/daemon.go, the DaemonClient methods
// and request bodies, and verbs_task.go's task faces). One function per
// route over an EngineTransport: callEngine (Go DaemonClient.do) encodes
// the body with Go's rules — a GoTyped struct in field order, a plain object
// as a map with sorted keys — and answers the 2xx body raw or throws the
// PfError of any other answer.
//
// Not ported (cut-list / TS-SPLIT §9.1 C-6, C-3): MachineRole (D3), Shutdown
// (R2), Models (Y1), Unclassified (Y2), Decisions/DismissDecisions (D1),
// AnalyzeMessage/PromptMessage (D2), TaskSpawn (D10).

import { pathEscape } from '@polyforge/pf-core/gostd';
import { cli, decode, go, GoTyped, protocol, type GoType } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { EngineTransport, RawJSON } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';

/** Go url.PathEscape of one work-item reference under /jobs/. */
const job = (wi: string, tail: string): string => `/jobs/${pathEscape(wi)}/${tail}`;

/** Go SubmitOrigin: who submitted (the caller's user id). */
interface SubmitOrigin {
  owner?: string;
}
const SubmitOrigin: GoType<SubmitOrigin> = go.struct<SubmitOrigin>('cli.SubmitOrigin', () => [go.field('owner', go.string, 'omitempty')]);

/** Go withOrigin: the origin rides a submit-family body when the caller has a user id (Go: d.Origin, set from Cfg.UserID). */
function withOrigin(body: Record<string, unknown>, user: string): Record<string, unknown> {
  if (user !== '') body.origin = new GoTyped(SubmitOrigin, { owner: user });
  return body;
}

/** Go AnswerPayload: the POST /jobs/{id}/answer body. */
export interface AnswerPayload {
  answer_text: string;
  answered_by: string;
  /** the park whose door the caller opened ("" = none) */
  wake?: string;
  origin?: SubmitOrigin | null;
}
const AnswerPayload: GoType<AnswerPayload> = go.struct<AnswerPayload>('cli.AnswerPayload', () => [
  go.field('answer_text', go.string),
  go.field('answered_by', go.string),
  go.field('wake', go.string, 'omitempty'),
  go.field('origin', go.ptr(SubmitOrigin), 'omitempty'),
]);

/** Go OpsConfigRequest: the POST /ops/config body. */
export interface OpsConfigRequest {
  max?: number | null;
}
const OpsConfigRequest: GoType<OpsConfigRequest> = go.struct<OpsConfigRequest>('cli.OpsConfigRequest', () => [
  go.field('max', go.ptr(go.int), 'omitempty'),
]);

/** Go DrainRequest: the POST /ops/drain body. */
export interface DrainRequest {
  upgrade: boolean;
  force: boolean;
}
const DrainRequest: GoType<DrainRequest> = go.struct<DrainRequest>('cli.DrainRequest', () => [go.field('upgrade', go.bool), go.field('force', go.bool)]);

/** Go ClaimWithModels: the interactive claim; priority "" = normal; models null/empty = the default chain. */
export function claim(engine: EngineTransport, wi: string, priority: string, models: readonly string[] | null, user: string): Promise<RawJSON> {
  const body: Record<string, unknown> = { priority: priority === '' ? 'normal' : priority };
  if (models && models.length > 0) body.models = [...models];
  return callEngine(engine, 'POST', job(wi, 'claim'), { body: withOrigin(body, user) });
}

/** `pf submit --session`: this host takes wi to running for a session that works it by hand (no lane runs it). */
export function sessionClaim(engine: EngineTransport, wi: string, user: string, approve: boolean): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'session-claim'), { body: withOrigin(approve ? { approve: true } : {}, user) });
}

/** `pf step note --wi`: a run note of a work item a session claim of this host holds. */
export function sessionNote(engine: EngineTransport, wi: string, note: { kind: string; title: string; body: string; evidence: string }): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'session-note'), { body: { ...note } });
}

/** `pf step note list --wi`: the run notes of a work item a session claim of this host holds. */
export function sessionNotes(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return callEngine(engine, 'GET', job(wi, 'session-notes'));
}

/** Go AdoptCapsule: stages the exported capsule chain (an absolute path the station reads) for wi's next claim. */
export function adoptCapsule(engine: EngineTransport, wi: string, bundle: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'adopt'), { body: { bundle } });
}

/** The station half of the §6.4 owner move on a parked work item (a claim with resume). */
export function resumeParked(engine: EngineTransport, wi: string, user: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'claim'), { body: withOrigin({ resume: true }, user) });
}

/** Go ResumePaused: the live holder continues the paused work item in place; the answer decoded. */
export async function resumePaused(engine: EngineTransport, wi: string, user: string): Promise<cli.ResumePausedResponse> {
  const raw = await callEngine(engine, 'POST', job(wi, 'resume-paused'), { body: withOrigin({}, user) });
  try {
    return decode(cli.ResumePausedResponse, raw.toString('utf8')) ?? ({} as cli.ResumePausedResponse);
  } catch (e) {
    throw new WrappedError('decode the resume-paused answer: ', e);
  }
}

/** Go Answer: the owner's words to the current step agent; the answerer rides the body; a wake carries the origin. */
export function answerRoute(engine: EngineTransport, wi: string, payload: AnswerPayload, user: string): Promise<RawJSON> {
  const p: AnswerPayload = { ...payload };
  if ((p.wake ?? '') !== '' && !p.origin && user !== '') p.origin = { owner: user };
  return callEngine(engine, 'POST', job(wi, 'answer'), { body: new GoTyped(AnswerPayload, p) });
}

/** Go OverrideView: one work item's per-step overlay. */
export function overrideView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return callEngine(engine, 'GET', job(wi, 'overrides'));
}

/** Go OverrideWrite: one overlay change; the operator rides the body. */
export function overrideWrite(engine: EngineTransport, wi: string, req: protocol.OverrideWriteRequest): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'overrides'), { body: new GoTyped(protocol.OverrideWriteRequest, req) });
}

/** Go ParamsView: every declared step param's final value and source. */
export function paramsView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return callEngine(engine, 'GET', job(wi, 'params'));
}

/** Go Pause: no body (the close path carries clean_pause itself). */
export function pause(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'pause'));
}

/** Go Wrap: the wrap close (reason "wrap"). */
export function wrap(engine: EngineTransport, wi: string, reason: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', job(wi, 'wrap'), { body: { reason: reason === '' ? 'wrap' : reason } });
}

/** Go Status: GET /status. */
export function status(engine: EngineTransport): Promise<RawJSON> {
  return callEngine(engine, 'GET', '/status');
}

/** Go OpsConfig: POST /ops/config. */
export function opsConfig(engine: EngineTransport, req: OpsConfigRequest): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/ops/config', { body: new GoTyped(OpsConfigRequest, req) });
}

/** One pull of the ready queue onto this host now (POST /ops/pull); project '' = every project the Cell maps. */
export function pull(engine: EngineTransport, project: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/ops/pull', { body: project === '' ? {} : { project } });
}

/** Go Drain: the Host-level upgrade drain (POST /ops/drain). */
export function drain(engine: EngineTransport, req: DrainRequest): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/ops/drain', { body: new GoTyped(DrainRequest, req) });
}

export function hostPause(engine: EngineTransport, paused: boolean): Promise<RawJSON> {
  return callEngine(engine, 'POST', paused ? '/ops/pause' : '/ops/resume');
}

/** Go TaskList: GET /task/list. */
export function taskListRoute(engine: EngineTransport): Promise<RawJSON> {
  return callEngine(engine, 'GET', '/task/list');
}

/** Go TaskShow: GET /task/show/{id} (the id path-escaped: Go put it in the URL as written). */
export function taskShowRoute(engine: EngineTransport, id: string): Promise<RawJSON> {
  return callEngine(engine, 'GET', '/task/show/' + pathEscape(id));
}

/** Go TaskCancel: POST /task/cancel/{id} with an empty object. */
export function taskCancel(engine: EngineTransport, id: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/task/cancel/' + pathEscape(id), { body: {} });
}

/** GET /task/work-items: the running task's project's work items an analysis compares against (q = a keyword search among older finished ones). */
export function taskWorkItems(engine: EngineTransport, q: string): Promise<RawJSON> {
  return callEngine(engine, 'GET', '/task/work-items', q !== '' ? { query: 'q=' + encodeURIComponent(q) } : {});
}

/** Go TaskAnalysisWrite: the running analysis task's one write (its draft of the `## 分析` section). */
export function taskAnalysisWrite(engine: EngineTransport, content: string): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/task/analysis-write', { body: { content } });
}
