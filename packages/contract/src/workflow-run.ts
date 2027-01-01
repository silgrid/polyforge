import type { CardRow } from './wire/client/contract.ts';

export const RunsScope = { hub: '@runs', project: 'runs' } as const;
export const isRunID = (value: unknown): value is string => typeof value === 'string' && /^run_[1-9]\d*$/.test(value);
export const runnerName = (_wi?: string): string => '启动智能体';

export type WorkflowRunState = 'running' | 'waiting' | 'stopped' | 'done' | 'failed';
export type WorkflowRun = {
  id: string;
  workflow: string;
  title: string;
  state: WorkflowRunState;
  step?: string;
  round: number;
  at: string;
  endedAt?: string;
  dir: string;
  workspace: string;
  opener?: string;
  openerName?: string;
  project?: string;
  text?: string;
  why?: string;
  result?: string;
  question?: string;
  trouble?: string;
  session?: string;
};

export type ScriptRecordView = {
  id: string;
  label?: string;
  unit?: string;
  argv: string[];
  exit: number;
  passed: boolean;
  started: string;
  ended: string;
  durationMs: number;
  log: string;
};

export type ScriptProgress = {
  step: string;
  round: number;
  running: boolean;
  log?: string;
  output: string;
  truncated: boolean;
  records: ScriptRecordView[];
};

export type ScriptRecordLog = {
  id: string;
  log: string;
  output: string;
  truncated: boolean;
};

const runCardStates = { waiting: ['awaiting_answer', 'waiting'], stopped: ['paused', 'running'], running: ['running', 'running'] } as const;
const runEnded = ({ state }: WorkflowRun) => state === 'done' || state === 'failed';
export const runKey = (id: string) => `${RunsScope.hub}/${id}`;
export const runCard = (run: WorkflowRun): CardRow | undefined => runEnded(run) ? undefined : runRow(run);
export function runRow({ id, workflow, title, state, step, at, workspace, opener, trouble, session }: WorkflowRun): CardRow {
  const [status, group] = trouble && state === 'running' ? ['butler_down', 'waiting'] as const : runCardStates[state as keyof typeof runCardStates] ?? runCardStates.running;
  return { key: runKey(id), wi: id, profile: RunsScope.hub, project: RunsScope.project, workspace, slug: `${workflow} · ${id}`, goal: title,
    status, group, createdAt: at, ...(step && { step }), ...(opener && { opener }), ...(session && { session }), ...(trouble && { reason: trouble }) };
}
