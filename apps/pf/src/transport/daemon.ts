import { socket as routes } from '@polyforge/contract';
import type { RawJSON } from '@polyforge/execution';
import type { EngineTransport } from '@polyforge/contract/host';
import { stationClient } from '@polyforge/execution';

function withOrigin(body: Record<string, unknown>, user: string): Record<string, unknown> {
  if (user !== '') body.origin = { owner: user };
  return body;
}

/** This host takes wi to running for a session that works it by hand; no lane runs it. */
export function sessionClaim(engine: EngineTransport, wi: string, user: string, approve: boolean): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsSessionClaim, { params: { wi }, body: withOrigin(approve ? { approve: true } : {}, user) });
}

/** wi must be held by a session claim of this host. */
export function sessionNote(engine: EngineTransport, wi: string, note: { kind: string; title: string; body: string; evidence: string }): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsSessionNote, { params: { wi }, body: { ...note } });
}

/** wi must be held by a session claim of this host. */
export function sessionNotes(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsSessionNotes, { params: { wi } });
}

/** Stages the exported capsule chain (an absolute path the station reads) for wi's next claim. */
export function adoptCapsule(engine: EngineTransport, wi: string, bundle: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsAdopt, { params: { wi }, body: { bundle } });
}

export function resumeWorkItem(engine: EngineTransport, wi: string, user: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsResumePaused, { params: { wi }, body: withOrigin({}, user) });
}

export function overrideView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsOverrides, { params: { wi } });
}

/** Every declared step param's final value and source. */
export function paramsView(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.getJobsParams, { params: { wi } });
}

export function pause(engine: EngineTransport, wi: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsPause, { params: { wi } });
}

export function wrap(engine: EngineTransport, wi: string, reason: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postJobsWrap, { params: { wi }, body: { reason: reason === '' ? 'wrap' : reason } });
}

export function status(engine: EngineTransport): Promise<RawJSON> {
  return stationClient(engine)(routes.getStatus);
}

export function hostPause(engine: EngineTransport, paused: boolean): Promise<RawJSON> {
  return stationClient(engine)(paused ? routes.postOpsPause : routes.postOpsResume);
}

export function taskListRoute(engine: EngineTransport): Promise<RawJSON> {
  return stationClient(engine)(routes.getTaskList);
}

export function taskCancel(engine: EngineTransport, id: string): Promise<RawJSON> {
  return stationClient(engine)(routes.postTaskCancel, { params: { id }, body: {} });
}
