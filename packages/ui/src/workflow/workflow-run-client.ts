import { client, pageRuns, type WorkflowRun } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

const call = client(sceneRequest);

export const listRuns = async (workflow: string, signal: AbortSignal) =>
  (await call(pageRuns.list, { query: new URLSearchParams({ workflow }).toString(), signal }) as { runs: WorkflowRun[] }).runs;
export const startRun = async (body: { name: string; cwd: string; text: string; params: Record<string, string>; project?: string }) =>
  await call(pageRuns.start, { body }) as WorkflowRun;
export const stopRun = async (id: string) => await call(pageRuns.stop, { params: { id }, body: {} }) as WorkflowRun;
export const continueRun = async (id: string) => await call(pageRuns.goOn, { params: { id }, body: {} }) as WorkflowRun;
