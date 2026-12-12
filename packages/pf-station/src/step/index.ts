// @polyforge/pf-station/step — the station's step face (polyforge#286 dev.29 E1): POST /step/call (handoff, ask,
// recall, memory.show, remember, lock-check, hub.<verb>, heavy.<verb>, env.deploy) and the station-side pieces it shares — the hub writes'
// sink, keyed filing, the claim-time recall snapshot, the session writer stamp, the Cell step environment.
// Go: internal/polyforge/daemon/{stepcall,stephandoff,stephub,stepmem,memface,keyedfile,writerstamp,stepenv}.go.
//
// Reach: POST /step/call serves step agents only — the caller is the dispatch its step token names; a task token
// is refused by the guard, the user face by the route (DAEMON-403). No other entry point here is a route.

import type { Route, Router } from '../routes/index.ts';
import { stepCallHandler } from './stepcall.ts';
import type { StepDeps } from './types.ts';

export type { StepDeps, ResolvedStepDeps, StepHubContext, StepJob, StepJobInfo, StepHub, DriverReadings } from './types.ts';
export { defaultDriverReadings } from './driver.ts';
export { stepCallHandler, stepCallChecks, stepRound, maxStepCallBytes, StepCall } from './stepcall.ts';
export { decodeArgs } from './args.ts';
export { handoffVerb, handoffUsage, evidencePaths, hitLines, clipRunes, resultSummary } from './stephandoff.ts';
export { hubVerb, laneHubAllow, laneHubAttrs, stepFileSource, stepHubSink } from './stephub.ts';
export {
  notStep, stepCaller, forwardMemorySearchQuery, forwardMemoryRead, stepRememberAs, stepWriterModel, StepRememberRequest,
  type QueryGet,
} from './stepmem.ts';
export { fileKeyed, ticketKeyLine } from './keyedfile.ts';
export { recallSnapshot, memSearch, snapshotExcerptRunes, type MemSearchHit } from './memface.ts';
export { stampSessionWriter, memoryCreateBizPath } from './writerstamp.ts';
export { hubStepEnv, configFile, deployEnvPath, stepPathNow, commandPathNow, commandEnv, type HubEnvSource } from './stepenv.ts';
export { readCapsuleExecution, capsuleLaneGraph } from './lanegraph.ts';
export { envVerb, capsuleCommits, VerbEnvDeploy } from './stepenvdeploy.ts';

/** The step face's one row: POST /step/call at the Cell layer (Go daemon.stepCallRoute). */
export const STEP_ROUTES: readonly Route<StepDeps>[] = Object.freeze([{ scope: 'cell', method: 'POST', path: '/step/call', handler: stepCallHandler }]);

/** Attaches the step face's row (STEP_ROUTES). */
export function registerStep(router: Pick<Router, 'registerRoute'>, deps: StepDeps): void {
  for (const r of STEP_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
