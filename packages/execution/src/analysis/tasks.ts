// The task agent's station face. Who reaches each route is stated in index.ts. GET /task/list answers step and task agents
// too, so its rows carry only a bounded summary of the prompt and the report's last line.

import { diagnosticString as quoted } from '@polyforge/kernel';
import { ERROR_CODES, encodeDocument, formatTime, marshal, quote } from '@polyforge/contract/host';
import { PfError, asPfError, errorText } from '@polyforge/kernel';
import {
  ErrLimit,
  ErrNotFound,
  ErrNotRunning,
  Manager,
  ReporterMachine,
  StateRunning,
  TaskRecord as Task,
  promptSummary,
  reportTail,
} from '@polyforge/session/service';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerErrorOf, answerJSON, type RouteRequest } from '@polyforge/contract/host';
import { forwardMemoryRead, forwardMemorySearchQuery, type StepHubContext } from '../step/index.ts';
import type { TaskManagerBase } from './deps.ts';
import type { AnalysisFace } from './face.ts';

export function newTaskManager(face: AnalysisFace, base: TaskManagerBase): Manager {
  const m = new Manager({ ...base, ...face.taskHooks(), slots: face.ports.slots });
  face.bindTasks(m);
  return m;
}

/** The project's own workspace: an unmapped project is refused, never widened to another workspace. */
export function taskWorkDir(face: AnalysisFace, project: string): string {
  try {
    return face.ports.workspaceFor(project);
  } catch {
    throw new PfError(
      ERROR_CODES.ErrDaemonUnmappedProject,
      `project ${quoted(project)} is not mapped on this daemon — task spawn takes a mapped project name, never a path (\`pf doctor\` checks the mapping)`,
    );
  }
}

/** The manager's own errors carry no code: each gets its typed answer. */
export function taskErr(err: unknown): EngineResponse {
  const msg = errorText(err);
  if (err instanceof ErrLimit) return answerError(ERROR_CODES.ErrDaemonConflict, msg);
  if (err instanceof ErrNotFound) return answerError(ERROR_CODES.ErrDaemonNotFound, msg);
  if (err instanceof ErrNotRunning) return answerError(ERROR_CODES.ErrDaemonConflict, msg);
  const ae = asPfError(err);
  if (ae !== null && ae.code !== '') return answerErrorOf(ae);
  return answerError(ERROR_CODES.ErrDaemonBadInput, msg);
}

function withoutReporterFacts(t: Task): Task {
  const spec = { ...t.spec };
  delete spec.caller_id;
  delete spec.reporter;
  return { ...t, spec };
}

/** The report and the prompt are cleared; reporter is a member's display name or ReporterMachine. */
export type TaskListRow = Task & { prompt_summary: string; reporter: string; report_tail: string };

function taskRow(row: TaskListRow): string {
  const task = marshal(Task, row);
  return `${task.slice(0, -1)},"prompt_summary":${quote(row.prompt_summary)},"reporter":${quote(row.reporter)},"report_tail":${quote(row.report_tail)}}`;
}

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
  return answerJSON(200, `{"now":${quote(formatTime(face.now()))},"tasks":[${rows.map(taskRow).join(',')}]}`);
}

export async function taskShowRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  try {
    return answerJSON(200, marshal(Task, withoutReporterFacts(await face.boundTasks().show(req.params.id ?? ''))));
  } catch (err) {
    return taskErr(err);
  }
}

export async function taskCancelRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.params.id ?? '';
  try {
    await face.boundTasks().cancel(id);
  } catch (err) {
    return taskErr(err);
  }
  return answerJSON(200, encodeDocument({ id, cancelling: true }));
}

/** The project of the running task the caller's token names, or the refusal; path is the request's unescaped path. */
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

function memCell(face: AnalysisFace): StepHubContext {
  return {
    hub: face.ports.hub,
  };
}

export async function taskSearchRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const p = await taskProject(face, req, '/task/memories/search');
  if ('answer' in p) return p.answer;
  return forwardMemorySearchQuery(memCell(face), new URLSearchParams(req.rawQuery), p.project, 'a task of ' + p.project);
}

export async function taskMemoryRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.params.id ?? '';
  const p = await taskProject(face, req, '/task/memories/' + id);
  if ('answer' in p) return p.answer;
  return forwardMemoryRead(memCell(face), id, p.project);
}
