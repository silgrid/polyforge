import type { CallInput } from '../client.ts';
import type { Operation } from '../op.ts';
import type { WorkItem } from './gen/api.ts';
import type { GateResult, ReleasePlan } from './version-ticket.ts';

export interface WorkContext<Hub> {
  hub: Hub;
  identity: { user: string; task: string };
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  versionCheck(hub: Hub, ref: string, now: number): Promise<{ ticket: WorkItem; plan: ReleasePlan | null; result: GateResult }>;
  cutoff(hub: Hub, project: string, milestone: string, now: number, keep: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }>;
}

export type Op<I, R, Hub> = (ctx: WorkContext<Hub>, input: I) => Promise<R>;
