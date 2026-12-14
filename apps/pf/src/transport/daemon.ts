import { socket as routes } from '@polyforge/contract';
import { marshal, protocol } from '@polyforge/contract/host';
import { GoRawJSON } from '@polyforge/kernel';
import type { RawJSON } from '@polyforge/execution';
import type { EngineTransport } from '@polyforge/contract/host';
import { stationClient } from '@polyforge/execution';

/** Go withOrigin: the origin rides a submit-family body when the caller has a user id (Go: d.Origin, set from Cfg.UserID). */
function withOrigin(body: Record<string, unknown>, user: string): Record<string, unknown> {
  if (user !== '') body.origin = { owner: user };
  return body;
}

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

export function resumeWorkItem(engine: EngineTransport, wi: string, user: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsResumePaused, { params: { wi }, body: withOrigin({}, user) });
}

/** Go OverrideView: one work item's per-step overlay. */
export function overrideView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsOverrides, { params: { wi } });
}

/** Go OverrideWrite: one overlay change; the operator rides the body. */
export function overrideWrite(engine: EngineTransport, wi: string, req: protocol.OverrideWriteRequest): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsOverrides, { params: { wi }, body: new GoRawJSON(marshal(protocol.OverrideWriteRequest, req)) });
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
