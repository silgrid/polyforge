// work-context.ts — what a cross-verb op runs against: the routed Cell's AIHub client, the caller, their environment
// and the station's services. One shared type for the ops of every domain package (workitem's file and queue verbs,
// memory's recall and remember), so each package types its ops without depending on the others. The AIHub client is a
// type parameter `Hub`: this package cannot see @polyforge/hub (arch.tsv), so the carrier that builds the context
// specializes it — workitem's verbs/context.ts and memory's service/ops.ts with hub's AihubClient.

import type { CallInput } from '../client.ts';
import type { Operation } from '../op.ts';
import type { WorkItem } from './gen/api.ts';
import type { GateResult, ReleasePlan } from './version-ticket.ts';

/** What a cross-verb op runs against. `hub`: the routed Cell's AIHub client; `identity`: who calls (their user and the
 * work item of the step or task agent they run in, '' neither); `env`: the caller's read-only environment; `now`: the
 * clock; `station`: the station's pf face for the routed Cell; `versionCheck`/`cutoff`: the work-item services the
 * cross-verb ops share. */
export interface WorkContext<Hub> {
  hub: Hub;
  identity: { user: string; task: string };
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  versionCheck(hub: Hub, ref: string, now: number): Promise<{ ticket: WorkItem; plan: ReleasePlan | null; result: GateResult }>;
  cutoff(hub: Hub, project: string, milestone: string, now: number, keep: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }>;
}

/** A cross-verb op's shape: it runs with the caller's WorkContext. */
export type Op<I, R, Hub> = (ctx: WorkContext<Hub>, input: I) => Promise<R>;
