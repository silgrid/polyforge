// ops.ts — the business of `pf fleet live` (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §4.3): one read of AIHub's
// GET /api/v1/fleet/live through the routed Cell's connection, the answer raw for --json and decoded for the table.
// The workstation service calls fleetLive in process (its dashboard's running view), the CLI through the station's
// /aihub proxy; both get the same checks.
//
// Reach: a data-plane read — refused inside a workflow step or a task agent (stepctx, before any request), and the
// station's /aihub proxy refuses a step or task token; a step agent holds no AIHub key.

import { api, decode, ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, PfError } from '@polyforge/pf-core/errors';
import { goQuote } from '@polyforge/pf-core/gostd';
import type { Op, RawJSON } from '../../kernel/op.ts';

/** `--mine`'s values (AIHub's api.Mine*): reported = I filed it, assigned = it is assigned to me, ran = it runs on a machine I operate, any = one of them. */
export const MineValues: readonly string[] = ['any', 'reported', 'assigned', 'ran'];

/** fleetLive's input: the AIHub filters ("" = none). */
export interface FleetLiveInput {
  /** a project name or id */
  project?: string;
  /** any | reported | assigned | ran */
  mine?: string;
  /** a machine id */
  machine?: string;
}

/** fleetLive's answer: the server's body byte for byte (--json) and decoded. */
export interface FleetLiveResult {
  raw: RawJSON;
  live: api.FleetLive;
}

/** fleetLiveCheck: the local check before any request (nothing is sent on a refusal). */
export function fleetLiveCheck(input: FleetLiveInput): void {
  const mine = input.mine ?? '';
  if (mine !== '' && !MineValues.includes(mine)) throw new Error(`fleet live: --mine ${goQuote(mine)} is not one of ${MineValues.join('|')}`);
}

const text = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

/**
 * fleetLive: AIHub's live view of the fleet the key may see. An AIHub without the route (it predates dev.31) answers
 * CORE-404 and the read fails naming that cause; with mine, an answer that does not echo it is refused (an older
 * AIHub ignores the parameter and would answer every job unfiltered). Neither falls back to another read.
 * Transition code for a rollback to an older AIHub: delete both refusals once no supported AIHub predates
 * /fleet/live (every shared and built-in AIHub runs v0.3.0 dev.31 or later).
 */
export const fleetLive: Op<FleetLiveInput, FleetLiveResult> = async (ctx, input) => {
  fleetLiveCheck(input);
  const mine = input.mine ?? '';
  let raw: RawJSON | null;
  try {
    raw = await ctx.hub.fleetLiveRaw({ project: input.project ?? '', mine, machine: input.machine ?? '' });
  } catch (e) {
    const ae = asPfError(e);
    if (ae !== null && ae.code === ERROR_CODES.ErrCoreNotFound) {
      throw new PfError(ae.code, `fleet live: this AIHub has no live fleet view (GET /api/v1/fleet/live answered ${goQuote(ae.detail)}: the AIHub predates it) — upgrade the AIHub`);
    }
    throw e;
  }
  const body = raw ?? Buffer.alloc(0);
  let live: api.FleetLive;
  try {
    live = decode(api.FleetLive, text(body)) ?? ({ machines: [] } as unknown as api.FleetLive);
  } catch (e) {
    throw new Error(`fleet live: the AIHub's answer is not a fleet live view: ${(e as Error).message}`, { cause: e });
  }
  if (mine !== '' && (live.mine ?? '') !== mine) {
    throw new Error(`fleet live --mine: this AIHub does not filter by "mine" (its answer does not echo mine=${mine}: it predates it) — upgrade the AIHub, or run without --mine`);
  }
  return { raw: body, live };
};
