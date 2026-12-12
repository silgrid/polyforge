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

import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, go, marshal, type GoType } from '../../../contract/index.ts';
import { PfError, asPfError, errorText } from '@polyforge/kernel';
import {
  ErrLimit,
  ErrNotFound,
  ErrNotRunning,
  Manager,
  ReporterMachine,
  StateRunning,
  Task,
  promptSummary,
  reportTail,
} from '../../../session/src/task/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerErrorOf, answerJSON, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import { forwardMemoryRead, forwardMemorySearchQuery, type StepHubContext } from '../step/index.ts';
import type { TaskManagerBase } from './deps.ts';
import type { AnalysisFace } from './face.ts';

/**
 * Go newTaskManager: the Cell's task manager over base (E6: store, runner, resolve, limits, now) with the face's
 * hooks (taskWorkDir, admitTask, taskDone, the analysis OnTerminal, the per-candidate re-read) and the ports' Slots;
 * the face is bound to it.
 */
export function newTaskManager(face: AnalysisFace, base: TaskManagerBase): Manager {
  const m = new Manager({ ...base, ...face.taskHooks(), slots: face.ports.slots });
  face.bindTasks(m);
  return m;
}

/**
 * Go taskWorkDir: the directory one task's harness runs in — the project's own workspace. An unmapped project is
 * refused with the typed unmapped-project error (the claim path's refusal); nothing is widened to another workspace.
 */
export function taskWorkDir(face: AnalysisFace, project: string): string {
  try {
    return face.ports.workspaceFor(project);
  } catch {
    throw new PfError(
      ERROR_CODES.ErrDaemonUnmappedProject,
      `project ${gostd.goQuote(project)} is not mapped on this daemon — task spawn takes a mapped project name, never a path (\`pf doctor\` checks the mapping)`,
    );
  }
}

/** Go taskErr: a manager error's typed wire answer (the manager's own errors carry no code). */
export function taskErr(err: unknown): EngineResponse {
  const msg = errorText(err);
  if (err instanceof ErrLimit) return answerError(ERROR_CODES.ErrDaemonConflict, msg);
  if (err instanceof ErrNotFound) return answerError(ERROR_CODES.ErrDaemonNotFound, msg);
  if (err instanceof ErrNotRunning) return answerError(ERROR_CODES.ErrDaemonConflict, msg);
  const ae = asPfError(err);
  if (ae !== null && ae.code !== '') return answerErrorOf(ae);
  return answerError(ERROR_CODES.ErrDaemonBadInput, msg);
}

/** Go withoutReporterFacts: the record without its internal caller id and reporter snapshot. */
function withoutReporterFacts(t: Task): Task {
  const spec = { ...t.spec };
  delete spec.caller_id;
  delete spec.reporter;
  return { ...t, spec };
}

/**
 * Go taskListRow: one GET /task/list row — the task record (report and prompt cleared) plus the prompt's bounded
 * summary, the reporter (a human member's display name or ReporterMachine) and the report's bounded last line.
 */
export type TaskListRow = Task & { prompt_summary: string; reporter: string; report_tail: string };
export const TaskListRow: GoType<TaskListRow> = go.struct('daemon.taskListRow', () => [
  ...Task.fields!(),
  go.field('prompt_summary', go.string),
  go.field('reporter', go.string),
  go.field('report_tail', go.string),
]);
const TaskList: GoType<{ now: Date; tasks: TaskListRow[] }> = go.struct('', () => [
  go.field('now', go.time),
  go.field('tasks', go.slice(TaskListRow)),
]);

/** Go taskListRoute: every known task, newest first, as bounded rows (no report bodies, no full prompts). */
export async function taskListRoute(face: AnalysisFace): Promise<EngineResponse> {
  let ts: Task[];
  try {
    ts = await face.boundTasks().list();
  } catch (err) {
    return taskErr(err);
  }
  const rows = ts.map((t): TaskListRow => {
    const bare = withoutReporterFacts(t);
    delete bare.spec.prompt;
    delete bare.report;
    return {
      ...bare,
      prompt_summary: promptSummary(t.spec.prompt ?? ''),
      reporter: (t.spec.reporter ?? '') === '' ? ReporterMachine : t.spec.reporter!,
      report_tail: t.state !== StateRunning ? reportTail(t.report ?? '') : '',
    };
  });
  // Go map[string]any{"tasks": rows, "now": …}: keys sorted
  return answerJSON(200, marshal(TaskList, { now: face.now(), tasks: rows }));
}

/** Go taskShowRoute. */
export async function taskShowRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  try {
    return answerJSON(200, marshal(Task, withoutReporterFacts(await face.boundTasks().show(req.params.id ?? ''))));
  } catch (err) {
    return taskErr(err);
  }
}

/** Go taskCancelRoute. */
export async function taskCancelRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.params.id ?? '';
  try {
    await face.boundTasks().cancel(id);
  } catch (err) {
    return taskErr(err);
  }
  return answerJSON(200, marshal(go.any, { id, cancelling: true }));
}

/**
 * Go taskProject: a /task/memories caller's running task's project, or the refusal. The caller is the task its token
 * names (Go taskPeer's process-tree read is gone with the token); path is the request's unescaped path.
 */
async function taskProject(face: AnalysisFace, req: RouteRequest, path: string): Promise<{ project: string } | { answer: EngineResponse }> {
  const id = req.identity;
  if (id.kind !== 'task') {
    return { answer: answerError(ERROR_CODES.ErrDaemonForbidden, path + ': serves task agents only (the caller is no task process of this daemon)') };
  }
  const taskID = id.claims.step;
  let project = '';
  let running = false;
  try {
    const t = await face.boundTasks().show(taskID);
    running = t.state === StateRunning;
    project = t.spec.project;
  } catch {
    running = false;
  }
  if (!running) {
    return { answer: answerError(ERROR_CODES.ErrDaemonNotFound, 'task ' + taskID + ' of the caller is not running on this daemon') };
  }
  return { project };
}

/** The step face's memory forwarders read the Cell's hub only: a StepCell around it. */
function memCell(face: AnalysisFace): StepHubContext {
  return {
    hub: face.ports.hub,
    info: () => null,
    checkLease: () => Promise.reject(new Error('no lease on the task face')),
    apiKey: () => '',
  };
}

/** Go taskSearchRoute: GET /task/memories/search, scoped to the task's project (forwardMemorySearch). */
export async function taskSearchRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const p = await taskProject(face, req, '/task/memories/search');
  if ('answer' in p) return p.answer;
  return forwardMemorySearchQuery(memCell(face), new URLSearchParams(req.rawQuery), p.project, 'a task of ' + p.project);
}

/** Go taskMemoryRoute: GET /task/memories/{id}, one memory of the task's project (forwardMemoryRead). */
export async function taskMemoryRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.params.id ?? '';
  const p = await taskProject(face, req, '/task/memories/' + id);
  if ('answer' in p) return p.answer;
  return forwardMemoryRead(memCell(face), id, p.project);
}
