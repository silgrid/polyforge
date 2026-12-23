// Reach (project rule: every new entry states whether a step agent reaches it):
//   - POST /analysis/enqueue, POST /analysis/redo: the user face only — the guard (E0) refuses a step token and a
//     task token DAEMON-403 before the handler;
//   - POST /task/cancel/{id}: the user face only — the guard refuses a step token and a task token;
//   - GET /task/list, GET /task/show/{id}: any caller (reads);
//   - GET /task/memories/search, GET /task/memories/{id}: a task token only, scoped to its running task's project;
//   - POST /lane-analysis, GET /lane-analysis, GET /lane-analysis/{id}: the user face only — the guard refuses agents
//     the POST; the GETs refuse them themselves (an analysis reads other work items' runs).
// No route here hands an agent an AIHub credential: every hub call runs on the Cell's own client.

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import type { EngineResponse } from '@polyforge/contract/host';
import type { Route, RouteRequest, SocketRegistrar } from '@polyforge/contract/host';
import { analysisEnqueueRoute, analysisRedoRoute } from './analysis_queue.ts';
import type { AnalysisDeps } from './deps.ts';
import type { AnalysisFace } from './face.ts';
import { taskCancelRoute, taskListRoute, taskMemoryRoute, taskSearchRoute, taskShowRoute } from './tasks.ts';
import { laneAnalysisListRoute, laneAnalysisShowRoute, laneAnalysisStartRoute } from './lane_analysis.ts';

export type { AnalysisDeps, AnalysisHub, AnalysisPorts, AnalysisTasks, TaskHooks, TaskManagerBase } from './deps.ts';
export { AnalysisFace } from './face.ts';
export { newTaskManager, taskWorkDir, taskErr, type TaskListRow } from './tasks.ts';
export { answerState, contentOf, analysisEnqueueRoute } from './analysis_queue.ts';
export { AnalysisRounds, RoundRefused, analysisLeaseKind, analysisRoundsJournalFile, analysisRoundRenewEveryMs, newAnalysisRoundID } from './rounds.ts';
export type { RoundHub, RoundFence } from './rounds.ts';
export { applyDecision, decideTicket, readPrepTicket, writeReportedFacts } from './prep.ts';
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
  // the two routes that write the queue run through the face's shutdown gate (W72)
  faceRoute(socket.postAnalysisEnqueue, (face, req) => face.serve('/analysis/enqueue', () => analysisEnqueueRoute(face, req))),
  faceRoute(socket.postAnalysisRedo, (face, req) => face.serve('/analysis/redo', () => analysisRedoRoute(face, req))),
  faceRoute(socket.postLaneAnalysis, (face, req) => face.serve('/lane-analysis', () => laneAnalysisStartRoute(face, req))),
  faceRoute(socket.getLaneAnalysis, laneAnalysisListRoute),
  faceRoute(socket.getLaneAnalysisById, laneAnalysisShowRoute),
]);

/** Attaches the face's rows (ANALYSIS_ROUTES). */
export function registerAnalysis(router: SocketRegistrar, deps: AnalysisDeps): void {
  for (const r of ANALYSIS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
