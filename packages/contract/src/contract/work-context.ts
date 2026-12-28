// One shared type, so each domain package types its ops without depending on the others. The AIHub client is the type
// parameter `Hub`, because this package cannot see @polyforge/hub (arch.tsv).

import type { CallInput } from '../client.ts';
import type { Operation } from '../op.ts';
import type { WorkItem } from './gen/api.ts';
import type { GateResult, ReleasePlan } from './version-ticket.ts';

/**
 * `hub`: the routed Cell's AIHub client. `identity.task`: the work item of the step or task agent the caller runs in,
 * '' for neither. `versionCheck` and `cutoff`: the work-item services the cross-verb ops share.
 */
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
