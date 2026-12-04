// tasks.ts — the one-shot task agent's station face (polyforge#286 dev.29 E7). Go: internal/polyforge/daemon/tasks.go:
// the task manager's assembly (newTaskManager, taskWorkDir, admitTask/taskDone, taskTerminal), the wire answers of
// the manager's errors (taskErr) and the routes GET /task/list, GET /task/show/{id}, POST /task/cancel/{id}, GET
// /task/memories/search, GET /task/memories/{id}. POST /task/spawn is gone (cut-list D10); so are the spawn-time
// reporter resolution (its one caller) and the decision feed's record of a finished task (cut-list D1).
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - POST /task/cancel/{id}: the user face only — the guard (E0) refuses a step token and a task token DAEMON-403;
//   - GET /task/list, GET /task/show/{id}: any caller, a step or task agent included (reads, as Go's): the list rows
//     carry only the bounded first-line prompt summary and last report line;
//   - GET /task/memories/search, GET /task/memories/{id}: a task token only, scoped to its own running task's project
//     (the step face has its own memory reads); the user face and a step token are refused DAEMON-403.
// A task agent holds no AIHub credential: the memory reads run on the Cell's own client.

import type { Manager } from '@polyforge/pf-engine/task';
import type { TaskManagerBase } from './deps.ts';
import type { AnalysisFace } from './face.ts';

/**
 * Go newTaskManager: the Cell's task manager over base (E6: store, runner, resolve, limits, now) with the face's
 * hooks (taskWorkDir, admitTask, taskDone, the analysis OnTerminal, the per-candidate re-read) and the ports' Slots;
 * the face is bound to it.
 */
export function newTaskManager(face: AnalysisFace, base: TaskManagerBase): Manager {
  void face, base;
  throw new Error('unimplemented: newTaskManager');
}
