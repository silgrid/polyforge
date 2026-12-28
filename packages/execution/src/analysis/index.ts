// Reach: POST /task/cancel/{id} and the /lane-analysis routes are the user face's only (the guard refuses agents the POSTs;
// the lane-analysis GETs refuse them themselves, since an analysis reads other work items' runs). GET /task/list and
// /task/show/{id} answer any caller; /task/memories a task token only, scoped to its running task's project.
// No route here hands an agent an AIHub credential: every hub call runs on the Cell's own client.

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import type { EngineResponse } from '@polyforge/contract/host';
import type { Route, RouteRequest, SocketRegistrar } from '@polyforge/contract/host';
import type { AnalysisDeps } from './deps.ts';
import type { CellTaskFace } from './face.ts';
import { taskCancelRoute, taskListRoute, taskMemoryRoute, taskSearchRoute, taskShowRoute } from './tasks.ts';
import { laneAnalysisListRoute, laneAnalysisShowRoute, laneAnalysisStartRoute } from './lane_analysis.ts';

export type { AnalysisDeps, AnalysisHub, AnalysisPorts, AnalysisTasks, TaskHooks, TaskManagerBase } from './deps.ts';
export { CellTaskFace } from './face.ts';
export * from './lane-stats.ts';
export { newTaskManager, taskWorkDir, taskErr, type TaskListRow } from './tasks.ts';
export { LaneAnalysisPrompt } from './lane_analysis_prompt.ts';
export type { LaneAnalysis, LaneAnalysisRequest } from './lane_analysis.ts';

type Handler = (face: CellTaskFace, req: RouteRequest) => Promise<EngineResponse>;

function faceRoute(operation: import('@polyforge/contract').Operation, h: Handler): Route<AnalysisDeps> {
  return bindSocket<AnalysisDeps>(operation, 'cell', deps => req => {
    if (!req.hub) throw new Error(`${operation.path}: a Cell route reached without its Cell`);
    return h(deps.face(req.hub), req);
  });
}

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

export function registerAnalysis(router: SocketRegistrar, deps: AnalysisDeps): void {
  for (const r of ANALYSIS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
