import { socket as routes } from '@polyforge/contract';
import { cli, decode, go, GoTyped, protocol, type GoType } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { EngineTransport, RawJSON } from '../kernel/op.ts';
import { stationClient } from './index.ts';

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

/** Go ClaimWithModels: the interactive claim; priority "" = normal; models null/empty = the default chain. */
export function claim(engine: EngineTransport, wi: string, priority: string, models: readonly string[] | null, user: string): Promise<RawJSON> {
  const body: Record<string, unknown> = { priority: priority === '' ? 'normal' : priority };
  if (models && models.length > 0) body.models = [...models];
  return stationClient(engine)(routes.postJobsClaim, { params: { wi }, body: withOrigin(body, user) });
}

/** `pf submit --session`: this host takes wi to running for a session that works it by hand (no lane runs it). */
export function sessionClaim(engine: EngineTransport, wi: string, user: string, approve: boolean): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsSessionClaim, { params: { wi }, body: withOrigin(approve ? { approve: true } : {}, user) });
}

/** `pf step note --wi`: a run note of a work item a session claim of this host holds. */
export function sessionNote(engine: EngineTransport, wi: string, note: { kind: string; title: string; body: string; evidence: string }): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsSessionNote, { params: { wi }, body: { ...note } });
}

/** `pf step note list --wi`: the run notes of a work item a session claim of this host holds. */
export function sessionNotes(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsSessionNotes, { params: { wi } });
}

/** Go AdoptCapsule: stages the exported capsule chain (an absolute path the station reads) for wi's next claim. */
export function adoptCapsule(engine: EngineTransport, wi: string, bundle: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsAdopt, { params: { wi }, body: { bundle } });
}

/** The station half of the §6.4 owner move on a parked work item (a claim with resume). */
export function resumeParked(engine: EngineTransport, wi: string, user: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsClaim, { params: { wi }, body: withOrigin({ resume: true }, user) });
}

/** Go ResumePaused: the live holder continues the paused work item in place; the answer decoded. */
export async function resumePaused(engine: EngineTransport, wi: string, user: string): Promise<cli.ResumePausedResponse> {
  const raw = await stationClient(engine)(routes.postJobsResumePaused, { params: { wi }, body: withOrigin({}, user) });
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
  return stationClient(engine)(routes.postJobsAnswer, { params: { wi }, body: new GoTyped(AnswerPayload, p) });
}

/** Go OverrideView: one work item's per-step overlay. */
export function overrideView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsOverrides, { params: { wi } });
}

/** Go OverrideWrite: one overlay change; the operator rides the body. */
export function overrideWrite(engine: EngineTransport, wi: string, req: protocol.OverrideWriteRequest): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsOverrides, { params: { wi }, body: new GoTyped(protocol.OverrideWriteRequest, req) });
}

/** Go ParamsView: every declared step param's final value and source. */
export function paramsView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsParams, { params: { wi } });
}

/** Go Pause: no body (the close path carries clean_pause itself). */
export function pause(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsPause, { params: { wi } });
}

/** Go Wrap: the wrap close (reason "wrap"). */
export function wrap(engine: EngineTransport, wi: string, reason: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsWrap, { params: { wi }, body: { reason: reason === '' ? 'wrap' : reason } });
}

/** Go Status: GET /status. */
export function status(engine: EngineTransport): Promise<RawJSON> {
  return stationClient(engine)(routes.getStatus);
}

/** Go OpsConfig: POST /ops/config. */
export function opsConfig(engine: EngineTransport, req: OpsConfigRequest): Promise<RawJSON> {
  return stationClient(engine)(routes.postOpsConfig, { body: new GoTyped(OpsConfigRequest, req) });
}

/** One pull of the ready queue onto this host now (POST /ops/pull); project '' = every project the Cell maps. */
export function pull(engine: EngineTransport, project: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postOpsPull, { body: project === '' ? {} : { project } });
}

export function hostPause(engine: EngineTransport, paused: boolean): Promise<RawJSON> {
  return stationClient(engine)(paused ? routes.postOpsPause : routes.postOpsResume);
}

/** Go TaskList: GET /task/list. */
export function taskListRoute(engine: EngineTransport): Promise<RawJSON> {
  return stationClient(engine)(routes.getTaskList);
}

/** Go TaskShow: GET /task/show/{id} (the id path-escaped: Go put it in the URL as written). */
export function taskShowRoute(engine: EngineTransport, id: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getTaskShow, { params: { id } });
}

/** Go TaskCancel: POST /task/cancel/{id} with an empty object. */
export function taskCancel(engine: EngineTransport, id: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postTaskCancel, { params: { id }, body: {} });
}

/** GET /task/work-items: the running task's project's work items an analysis compares against (q = a keyword search among older finished ones). */
export function taskWorkItems(engine: EngineTransport, q: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getTaskWorkItems, q !== '' ? { query: 'q=' + encodeURIComponent(q) } : {});
}

/** Go TaskAnalysisWrite: the running analysis task's one write (its draft of the `## 分析` section). */
export function taskAnalysisWrite(engine: EngineTransport, content: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postTaskAnalysisWrite, { body: { content } });
}
