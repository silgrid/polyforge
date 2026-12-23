// Reach (project rule: every new entry states whether a step agent reaches it):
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
import type { AnalysisDeps } from './deps.ts';
import type { AnalysisFace } from './face.ts';
import { taskCancelRoute, taskListRoute, taskMemoryRoute, taskSearchRoute, taskShowRoute } from './tasks.ts';
import { laneAnalysisListRoute, laneAnalysisShowRoute, laneAnalysisStartRoute } from './lane_analysis.ts';

export type { AnalysisDeps, AnalysisHub, AnalysisPorts, AnalysisTasks, TaskHooks, TaskManagerBase } from './deps.ts';
export { AnalysisFace } from './face.ts';
export { newTaskManager, taskWorkDir, taskErr, type TaskListRow } from './tasks.ts';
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
  // a write runs through the face's shutdown gate
  faceRoute(socket.postLaneAnalysis, (face, req) => face.serve(() => laneAnalysisStartRoute(face, req))),
  faceRoute(socket.getLaneAnalysis, laneAnalysisListRoute),
  faceRoute(socket.getLaneAnalysisById, laneAnalysisShowRoute),
]);

/** Attaches the face's rows (ANALYSIS_ROUTES). */
export function registerAnalysis(router: SocketRegistrar, deps: AnalysisDeps): void {
  for (const r of ANALYSIS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
