// @polyforge/pf-station/analysis — the station's pre-submit analysis face and the one-shot task routes
// (polyforge#286 dev.29 E7). Go: internal/polyforge/daemon/{analysis_queue,analysis_redo,analysis_write,
// analysis_components,analysis_prompt,analysis_step_tiers,tasks}.go.
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - POST /analysis/enqueue, POST /analysis/redo, POST /task/cancel/{id}: the user face only — the guard (E0)
//     refuses a step token and a task token DAEMON-403 before the handler;
//   - POST /task/analysis-write: a task token only — the guard refuses a step token; the route refuses the user face
//     and every task that is not a running analysis task of this Cell, and writes only that task's own ticket (the
//     ticket comes from the task's record, never from the request);
//   - GET /task/list, GET /task/show/{id}: any caller (reads);
//   - GET /task/memories/search, GET /task/memories/{id}: a task token only, scoped to its running task's project.
// No route here hands an agent an AIHub credential: every hub call runs on the Cell's own client.

import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import type { RouteRequest, Router } from '../routes/index.ts';
import { analysisEnqueueRoute } from './analysis_queue.ts';
import { analysisRedoRoute } from './analysis_redo.ts';
import { taskAnalysisWriteRoute } from './analysis_write.ts';
import type { AnalysisDeps } from './deps.ts';
import type { AnalysisFace } from './face.ts';
import { taskCancelRoute, taskListRoute, taskMemoryRoute, taskSearchRoute, taskShowRoute } from './tasks.ts';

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
  shuttingDownDetail,
} from './analysis_queue.ts';
export { analysisRedoRefusal, redoEntryNeeds, newAnalysisRedoRequestID } from './analysis_redo.ts';
export { writeAnalysisSection, analysisWriteAttempts } from './analysis_write.ts';
export { analysisComponentsSection, analysisComponentsTimeoutMs, runAnalysisTool } from './analysis_components.ts';
export { analysisStepTiersSection } from './analysis_step_tiers.ts';
export { AnalysisPrompt } from './analysis_prompt.ts';

/** The face's eight Cell rows (uds-routes.json; Go routes.go:189-213 — POST /task/spawn is cut, D10). */
export const ANALYSIS_ROUTES = Object.freeze([
  { method: 'GET', path: '/task/list' },
  { method: 'GET', path: '/task/show/{id}' },
  { method: 'POST', path: '/task/cancel/{id}' },
  { method: 'GET', path: '/task/memories/search' },
  { method: 'GET', path: '/task/memories/{id}' },
  { method: 'POST', path: '/analysis/enqueue' },
  { method: 'POST', path: '/analysis/redo' },
  { method: 'POST', path: '/task/analysis-write' },
] as const);

type Handler = (face: AnalysisFace, req: RouteRequest) => Promise<EngineResponse>;

const HANDLERS: Readonly<Record<string, Handler>> = {
  'GET /task/list': (face) => taskListRoute(face),
  'GET /task/show/{id}': taskShowRoute,
  'POST /task/cancel/{id}': taskCancelRoute,
  'GET /task/memories/search': taskSearchRoute,
  'GET /task/memories/{id}': taskMemoryRoute,
  // the two routes that write the queue run through the face's shutdown gate (W72)
  'POST /analysis/enqueue': (face, req) => face.serve('/analysis/enqueue', () => analysisEnqueueRoute(face, req)),
  'POST /analysis/redo': (face, req) => face.serve('/analysis/redo', () => analysisRedoRoute(face, req)),
  'POST /task/analysis-write': taskAnalysisWriteRoute,
};

/** Attaches the eight rows (ANALYSIS_ROUTES) at the Cell layer. */
export function registerAnalysis(router: Pick<Router, 'registerRoute'>, deps: AnalysisDeps): void {
  for (const { method, path } of ANALYSIS_ROUTES) {
    const h = HANDLERS[`${method} ${path}`]!;
    router.registerRoute(method, path, 'cell', (req) => {
      if (req.cell === null) throw new Error(`${method} ${path}: a Cell route reached without its Cell`);
      return h(deps.face(req.cell), req);
    });
  }
}
