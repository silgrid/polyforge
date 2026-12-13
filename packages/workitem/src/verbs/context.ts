import type { CallInput, Operation } from '@polyforge/contract';
import type { api, GateResult, ReleasePlan } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

export interface WorkContext {
  hub: AihubClient;
  identity: { user: string; task: string };
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  versionCheck(hub: AihubClient, ref: string, now: number): Promise<{ ticket: api.WorkItem; plan: ReleasePlan | null; result: GateResult }>;
  cutoff(hub: AihubClient, project: string, milestone: string, now: number, keep: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }>;
}

export type Op<I, R> = (ctx: WorkContext, input: I) => Promise<R>;
