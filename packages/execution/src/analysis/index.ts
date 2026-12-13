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

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import type { Route, RouteRequest, SocketRegistrar } from '@polyforge/contract/host';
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
export { newTaskManager, taskWorkDir, taskErr, type TaskListRow } from './tasks.ts';
export {
  type AnalysisEntry,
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
function faceRoute(operation: import('@polyforge/contract').Operation, h: Handler): Route<AnalysisDeps> {
  return bindSocket<AnalysisDeps>(operation, 'cell', deps => req => {
    if (!req.hub) throw new Error(`${operation.path}: a Cell route reached without its Cell`);
    return h(deps.face(req.hub), req);
  });
}

/** The face's Cell rows. */
export const ANALYSIS_ROUTES: readonly Route<AnalysisDeps>[] = Object.freeze([
  faceRoute(socket.getTaskList, (face) => taskListRoute(face)),
  faceRoute(socket.getTaskShow, taskShowRoute),
  faceRoute(socket.postTaskCancel, taskCancelRoute),
  faceRoute(socket.getTaskMemoriesSearch, taskSearchRoute),
  faceRoute(socket.getTaskMemoryById, taskMemoryRoute),
  faceRoute(socket.getTaskWorkItems, taskWorkItemsRoute),
  // the two routes that write the queue run through the face's shutdown gate (W72)
  faceRoute(socket.postAnalysisEnqueue, (face, req) => face.serve('/analysis/enqueue', () => analysisEnqueueRoute(face, req))),
  faceRoute(socket.postAnalysisRedo, (face, req) => face.serve('/analysis/redo', () => analysisRedoRoute(face, req))),
  faceRoute(socket.postTaskAnalysisWrite, taskAnalysisWriteRoute),
  faceRoute(socket.postLaneAnalysis, (face, req) => face.serve('/lane-analysis', () => laneAnalysisStartRoute(face, req))),
  faceRoute(socket.getLaneAnalysis, laneAnalysisListRoute),
  faceRoute(socket.getLaneAnalysisById, laneAnalysisShowRoute),
]);

/** Attaches the face's rows (ANALYSIS_ROUTES). */
export function registerAnalysis(router: SocketRegistrar, deps: AnalysisDeps): void {
  for (const r of ANALYSIS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
