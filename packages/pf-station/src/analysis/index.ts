// @polyforge/pf-station/analysis — the station's pre-submit analysis face and the one-shot task routes
// (polyforge#286 dev.29 E7). Go: internal/polyforge/daemon/{analysis_queue,analysis_redo,analysis_write,
// analysis_components,analysis_prompt,tasks}.go; analysis_step_tiers.go's section went with the capability tier,
// polyforge#316).
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - POST /analysis/enqueue, POST /analysis/redo (its update mode included), POST /task/cancel/{id}: the user face only — the guard (E0)
//     refuses a step token and a task token DAEMON-403 before the handler;
//   - POST /task/analysis-write: a task token only — the guard refuses a step token; the route refuses the user face
//     and every task that is not a running analysis task of this Cell, and writes only that task's own ticket (the
//     ticket comes from the task's record, never from the request); a plan review task's write goes to that ticket's
//     `## 方案审查` section instead of its `## 分析`, nothing else;
//   - GET /task/list, GET /task/show/{id}: any caller (reads);
//   - GET /task/memories/search, GET /task/memories/{id}: a task token only, scoped to its running task's project;
//   - GET /task/work-items: a task token only, read only, scoped to its running task's project (workitems_route.ts);
//   - POST /lane-analysis, GET /lane-analysis, GET /lane-analysis/{id}: the user face only — the guard refuses agents
//     the POST; the GETs refuse them themselves (an analysis reads other work items' runs).
// No route here hands an agent an AIHub credential: every hub call runs on the Cell's own client — the analysis
// rounds' signed lease calls and the fenced ticket writes included (rounds.ts).

import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import type { Route, RouteRequest, Router } from '../routes/index.ts';
import { analysisEnqueueRoute } from './analysis_queue.ts';
import { analysisRedoRoute } from './analysis_redo.ts';
import { taskAnalysisWriteRoute } from './analysis_write.ts';
import type { AnalysisDeps } from './deps.ts';
import type { AnalysisFace } from './face.ts';
import { taskCancelRoute, taskListRoute, taskMemoryRoute, taskSearchRoute, taskShowRoute } from './tasks.ts';
import { taskWorkItemsRoute } from './workitems_route.ts';
import { laneAnalysisListRoute, laneAnalysisShowRoute, laneAnalysisStartRoute } from './lane_analysis.ts';

export type { AnalysisDeps, AnalysisHub, AnalysisPorts, AnalysisTasks, TaskHooks, TaskManagerBase } from './deps.ts';
export { AnalysisFace } from './face.ts';
export { newTaskManager, taskWorkDir, taskErr, TaskListRow } from './tasks.ts';
export {
  AnalysisEntry,
  AnalysisQueue,
  analysisQueueFile,
  analysisRequeueCap,
  analysisNeeds,
  analysisPrompt,
  analysisRetryable,
} from './analysis_queue.ts';
export { analysisRedoRefusal, redoEntryNeeds, newAnalysisRedoRequestID } from './analysis_redo.ts';
export { writeAnalysisSection, analysisWriteAttempts } from './analysis_write.ts';
export { AnalysisRounds, RoundRefused, analysisLeaseKind, analysisRoundsJournalFile, analysisRoundRenewEveryMs, newAnalysisRoundID } from './rounds.ts';
export type { RoundHub, RoundFence } from './rounds.ts';
export { analysisComponentsSection, analysisComponentsTimeoutMs, runAnalysisTool } from './analysis_components.ts';
export { AnalysisPrompt, PlanReviewPrompt } from './analysis_prompt.ts';
export { applyDecision, decideTicket, onAnalysisCompleted, readPrepTicket } from './prep.ts';
export { LaneAnalysisPrompt } from './lane_analysis_prompt.ts';
export type { LaneAnalysis, LaneAnalysisRequest } from './lane_analysis.ts';

type Handler = (face: AnalysisFace, req: RouteRequest) => Promise<EngineResponse>;

/** A Cell row served by the routed Cell's face. */
function faceRoute(method: string, path: string, h: Handler): Route<AnalysisDeps> {
  return {
    scope: 'cell',
    method,
    path,
    handler: (deps) => (req) => {
      if (req.cell === null) throw new Error(`${method} ${path}: a Cell route reached without its Cell`);
      return h(deps.face(req.cell), req);
    },
  };
}

/** The face's Cell rows. */
export const ANALYSIS_ROUTES: readonly Route<AnalysisDeps>[] = Object.freeze([
  faceRoute('GET', '/task/list', (face) => taskListRoute(face)),
  faceRoute('GET', '/task/show/{id}', taskShowRoute),
  faceRoute('POST', '/task/cancel/{id}', taskCancelRoute),
  faceRoute('GET', '/task/memories/search', taskSearchRoute),
  faceRoute('GET', '/task/memories/{id}', taskMemoryRoute),
  faceRoute('GET', '/task/work-items', taskWorkItemsRoute),
  // the two routes that write the queue run through the face's shutdown gate (W72)
  faceRoute('POST', '/analysis/enqueue', (face, req) => face.serve('/analysis/enqueue', () => analysisEnqueueRoute(face, req))),
  faceRoute('POST', '/analysis/redo', (face, req) => face.serve('/analysis/redo', () => analysisRedoRoute(face, req))),
  faceRoute('POST', '/task/analysis-write', taskAnalysisWriteRoute),
  faceRoute('POST', '/lane-analysis', (face, req) => face.serve('/lane-analysis', () => laneAnalysisStartRoute(face, req))),
  faceRoute('GET', '/lane-analysis', laneAnalysisListRoute),
  faceRoute('GET', '/lane-analysis/{id}', laneAnalysisShowRoute),
]);

/** Attaches the face's rows (ANALYSIS_ROUTES). */
export function registerAnalysis(router: Pick<Router, 'registerRoute'>, deps: AnalysisDeps): void {
  for (const r of ANALYSIS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
