// @polyforge/pf-station/jobs — the station's job control and owner write face (polyforge#286 dev.29 E2): claim
// (submit and the blocked resume), adopt, resume-paused, pause, wrap, answer and the step overlay (GET and POST).
// Go: internal/polyforge/daemon/{routes,answer,overrides,placement,restartsignal}.go and the helpers they share
// (daemon.go resolveWI & co., watchsnap.go loadExecution, paramsview.go's queued overlay faces).
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - every POST here is the user face only: the guard (E0) refuses a step token DAEMON-403 — on the answer route
//     with #122's wording — and a task token with the task wording, before any handler runs;
//   - GET /jobs/{wi}/overrides is a read any caller may make, a step or task agent included (as Go's GET).
// No route here gives a step agent an AIHub credential: the hub calls run on the Cell's own client.

import type { Router } from '../routes/index.ts';
import { answerRoute } from './answer.ts';
import type { JobsDeps } from './deps.ts';
import { overrideViewRoute, overrideWriteRoute } from './overrides.ts';
import { adoptRoute, claimRoute, pauseRoute, resumePausedRoute, wrapRoute } from './routes.ts';

export {
  engineFunctions,
  type JobsDeps,
  type JobsCell,
  type JobsCtx,
  type JobsEngine,
  type JobsHub,
  type JobsPlan,
  type JobsQueue,
  type JobsObserve,
  type QueueEntry,
  type SubmitWait,
} from './deps.ts';
export {
  StatusQueued,
  StatusRunning,
  StatusPaused,
  StatusBlocked,
  StatusWrapped,
  StatusFailed,
  StatusCanceled,
  resolveWI,
  canonWI,
  terminalStatus,
  mapCloseErr,
  laneOf,
  tapRuntimeEvent,
  isError,
} from './daemon.ts';
export { readExecutionFile, loadExecution } from './watchsnap.ts';
export { OriginChat, ReqOrigin, originOf } from './identity.ts';
export { decodeBody, decodeStrict } from './body.ts';
export { type SubmitPlacement, placementFor, claimRepoNames, warnMissingClones } from './placement.ts';
export { type RejectedEntry, announceRestart, recordSubmitRejected } from './restartsignal.ts';
export { queuedLaneOf, queuedOverlayOf, queuedOverrideView } from './paramsview.ts';
export {
  overrideSource,
  overrideSourcePend,
  modelEffectNextDispatch,
  type OverrideScene,
  type SceneCell,
  resolveOverrideScene,
  capsuleIdentityOf,
  execOf,
  laneGraph,
  statusOf,
  laneSnapshotOf,
  laneProject,
  fillRow,
  overrideView,
  modelOverlayFace,
  tierWriteProblem,
  piModelsAcceptable,
  overrideViewRoute,
  overrideWriteRoute,
} from './overrides.ts';
export {
  ParkBlocked,
  ParkPaused,
  WakeRefusedCannotStart,
  WakeRefusedContract,
  WakeRefusedParkChanged,
  dispositionWake,
  pausedWithoutSession,
  typedRefusal,
  answerRoute,
} from './answer.ts';
export {
  reasonPaused,
  type CloseResponse,
  type ResumeBlockedResponse,
  claimRoute,
  adoptRoute,
  resumePausedRoute,
  pauseRoute,
  wrapRoute,
} from './routes.ts';

/** The job routes' eight Cell rows (uds-routes.json; Go daemon.go routes() registrations). */
export const JOBS_ROUTES = Object.freeze([
  { method: 'POST', path: '/jobs/{wi}/answer' },
  { method: 'POST', path: '/jobs/{wi}/claim' },
  { method: 'POST', path: '/jobs/{wi}/adopt' },
  { method: 'POST', path: '/jobs/{wi}/resume-paused' },
  { method: 'POST', path: '/jobs/{wi}/pause' },
  { method: 'POST', path: '/jobs/{wi}/wrap' },
  { method: 'GET', path: '/jobs/{wi}/overrides' },
  { method: 'POST', path: '/jobs/{wi}/overrides' },
] as const);

/** Attaches the eight job rows (JOBS_ROUTES) at the Cell layer. */
export function registerJobs(router: Pick<Router, 'registerRoute'>, deps: JobsDeps): void {
  router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', answerRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/claim', 'cell', claimRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/adopt', 'cell', adoptRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/resume-paused', 'cell', resumePausedRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/pause', 'cell', pauseRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/wrap', 'cell', wrapRoute(deps));
  router.registerRoute('GET', '/jobs/{wi}/overrides', 'cell', overrideViewRoute(deps));
  router.registerRoute('POST', '/jobs/{wi}/overrides', 'cell', overrideWriteRoute(deps));
}
