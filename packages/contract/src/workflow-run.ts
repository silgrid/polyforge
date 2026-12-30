export const RunsScope = { hub: '@runs', project: 'runs' } as const;
export const isRunID = (value: unknown): value is string => typeof value === 'string' && /^run_[1-9]\d*$/.test(value);

export type WorkflowRunState = 'running' | 'waiting' | 'stopped' | 'done' | 'failed';
export type WorkflowRun = {
  id: string;
  workflow: string;
  state: WorkflowRunState;
  step?: string;
  round: number;
  at: string;
  dir: string;
  workspace: string;
  opener?: string;
  project?: string;
  text?: string;
  why?: string;
  question?: string;
  trouble?: string;
};
