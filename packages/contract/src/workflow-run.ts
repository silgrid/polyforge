import type { CardRow } from './wire/client/contract.ts';

export const RunsScope = { hub: '@runs', project: 'runs' } as const;
export const isRunID = (value: unknown): value is string => typeof value === 'string' && /^run_[1-9]\d*$/.test(value);
export const runnerName = (_wi?: string): string => '启动智能体';

export type WorkflowRunState = 'running' | 'waiting' | 'stopped' | 'done' | 'failed';
export type WorkflowRun = {
  id: string;
  workflow: string;
  workflowVersion?: string;
  title: string;
  state: WorkflowRunState;
  step?: string;
  stepIndex?: number;
  stepCount?: number;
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

const runCardStates = { waiting: ['awaiting_answer', 'waiting'], stopped: ['paused', 'running'], running: ['running', 'running'] } as const;
const runEnded = ({ state }: WorkflowRun) => state === 'done' || state === 'failed';
export const runKey = (id: string) => `${RunsScope.hub}/${id}`;
export const runCard = (run: WorkflowRun): CardRow | undefined => runEnded(run) ? undefined : runRow(run);
export function runRow({ id, workflow, workflowVersion, title, state, step, stepIndex, stepCount, at, workspace, opener, openerName, trouble, question, why, session }: WorkflowRun): CardRow {
  const [status, group] = trouble && state === 'running' ? ['butler_down', 'waiting'] as const : runCardStates[state as keyof typeof runCardStates] ?? runCardStates.running;
  const reason = trouble ?? (state === 'waiting' ? question?.split('\n', 1)[0]?.trim() || why : undefined);
  return {
    key: runKey(id), wi: id, profile: RunsScope.hub, project: RunsScope.project, workspace,
    slug: `${workflow} · ${id}`, goal: title, workflow,
    ...(workflowVersion && { workflowVersion }),
    ...(stepIndex !== undefined && { stepIndex }),
    ...(stepCount !== undefined && { stepCount }),
    status, group, createdAt: at,
    ...(step && { step }),
    ...(opener && { opener }),
    ...(openerName && { openerName }),
    ...(session && { session }),
    ...(reason && { reason }),
  };
}
