import { socket as routes } from '@polyforge/contract';
import { cli, decode } from '@polyforge/contract/host';
import type { Op } from '../context.ts';
import { claimTicket, submitPrecheck, submitReady, type ClaimOptions } from './ops.ts';

/** The `adopt` object of `pf submit --adopt-capsule --json`. */
export interface AdoptOutput {
  work_item_id: string;
  source_work_item: string;
  lane: string;
  head: string;
  current_step: string;
  workflow_status: string;
  steps_done: string[] | null;
  task_refs: string[] | null;
  wip_refs: string[] | null;
  lane_bound: boolean;
}

export interface AdoptInput extends ClaimOptions {
  wi: string;
  /** an absolute path the station reads */
  bundle: string;
}

/** The acceptance check and the plan review do not apply to an adopted chain. */
export const submitAdopted: Op<AdoptInput, { name: string; adopt: AdoptOutput; raw: Buffer }> = async (ctx, { wi: id, bundle, ...claim }) => {
  const { name } = await submitPrecheck(ctx.hub, id);
  const answer = (await ctx.station(routes.postJobsAdopt, { params: { wi: id }, body: { bundle } })).toString('utf8');
  let ad: Partial<cli.AdoptResponse> = {};
  let decodeErr = '<nil>';
  try {
    ad = decode(cli.AdoptResponse, answer) ?? {};
  } catch (e) {
    decodeErr = (e as Error).message;
  }
  if (decodeErr !== '<nil>' || !ad.lane) throw new Error(`submit: the daemon's adopt answer is not one (${decodeErr}): ${answer}`);
  const adopt: AdoptOutput = {
    work_item_id: ad.work_item_id ?? '', source_work_item: ad.source_work_item ?? '', lane: ad.lane, head: ad.head ?? '',
    current_step: ad.current_step ?? '', workflow_status: ad.workflow_status ?? '',
    steps_done: ad.steps_done ?? null, task_refs: ad.task_refs ?? null, wip_refs: ad.wip_refs ?? null, lane_bound: false,
  };
  if ((ad.bound_lane ?? '') === '') {
    await ctx.hub.patchWorkItem(id, { bundle_name: ad.lane });
    adopt.lane_bound = true;
  }
  // read again: the binding above is a write, and the move to ready is fenced by the ticket as read
  const { wi } = await submitPrecheck(ctx.hub, id);
  if (wi !== null) await submitReady(ctx.hub, wi, name);
  return { name, adopt, raw: await claimTicket(ctx, id, name, claim) };
};
