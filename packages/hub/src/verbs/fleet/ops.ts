import { api, decode } from '@polyforge/contract/host';
import { diagnosticString } from '@polyforge/kernel';
import type { AihubClient } from '../../aihub/index.ts';

type RawJSON = Buffer;
type Op<I, R> = (ctx: { hub: AihubClient }, input: I) => Promise<R>;

/** Must agree with AIHub's api.Mine*. */
export const MineValues: readonly string[] = ['any', 'reported', 'assigned', 'ran'];

export interface FleetLiveInput {
  project?: string;
  mine?: string;
  machine?: string;
}

export interface FleetLiveResult {
  raw: RawJSON;
  live: api.FleetLive;
}

export function fleetLiveCheck(input: FleetLiveInput): void {
  const mine = input.mine ?? '';
  if (mine !== '' && !MineValues.includes(mine)) throw new Error(`fleet live: --mine ${diagnosticString(mine)} is not one of ${MineValues.join('|')}`);
}

const text = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

export const fleetLive: Op<FleetLiveInput, FleetLiveResult> = async (ctx, input) => {
  fleetLiveCheck(input);
  const body = await ctx.hub.fleetLiveRaw({ project: input.project ?? '', mine: input.mine ?? '', machine: input.machine ?? '' }) ?? Buffer.alloc(0);
  let live: api.FleetLive;
  try {
    live = decode(api.FleetLive, text(body)) ?? ({ machines: [] } as unknown as api.FleetLive);
  } catch (e) {
    throw new Error(`fleet live: the AIHub's answer is not a fleet live view: ${(e as Error).message}`, { cause: e });
  }
  return { raw: body, live };
};

export interface AlertsListResult {
  raw: RawJSON;
  list: api.AlertsList;
}

export const alertsList: Op<{ all: boolean }, AlertsListResult> = async (ctx, input) => {
  const body = await ctx.hub.alertsRaw(input.all) ?? Buffer.alloc(0);
  const list = decode(api.AlertsList, text(body)) ?? { alerts: [] };
  return { raw: body, list };
};
