// ops.ts — the business of `pf fleet live` (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §4.3): one read of AIHub's
// GET /api/v1/fleet/live through the routed Cell's connection, the answer raw for --json and decoded for the table;
// and of `pf fleet alerts`: the alert records and the alert settings (api/alerts.go).
// The workstation service calls fleetLive in process (its dashboard's running view), the CLI through the station's
// /aihub proxy; both get the same checks.
//
// Reach: a data-plane read — refused inside a workflow step or a task agent (stepctx, before any request), and the
// station's /aihub proxy refuses a step or task token; a step agent holds no AIHub key.

import { api, decode, ERROR_CODES } from '../../../../contract/index.ts';
import { asPfError, diagnosticString, PfError } from '@polyforge/kernel';
import type { AihubClient } from '../../aihub/index.ts';

type RawJSON = Buffer;
type Op<I, R> = (ctx: { hub: AihubClient }, input: I) => Promise<R>;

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
  if (mine !== '' && !MineValues.includes(mine)) throw new Error(`fleet live: --mine ${diagnosticString(mine)} is not one of ${MineValues.join('|')}`);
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
      throw new PfError(ae.code, `fleet live: this AIHub has no live fleet view (GET /api/v1/fleet/live answered ${diagnosticString(ae.detail)}: the AIHub predates it) — upgrade the AIHub`);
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

/** The AIHub's own text for an alert route it lacks (the router's plain-text 404). */
function alertsAbsent(what: string, e: unknown): unknown {
  const ae = asPfError(e);
  if (ae !== null && ae.code === 'HTTP-404') {
    return new PfError(ae.code, `${what}: this AIHub has no alerts (its alert route answered 404: it predates them) — upgrade the AIHub`, undefined, { cause: e });
  }
  return e;
}

/** alertsList's answer: the server's body byte for byte (--json) and decoded. */
export interface AlertsListResult {
  raw: RawJSON;
  list: api.AlertsList;
}

/** alertsList: the alert records the key may see — the open ones, or with all the cleared ones kept too. */
export const alertsList: Op<{ all: boolean }, AlertsListResult> = async (ctx, input) => {
  let raw: RawJSON | null;
  try {
    raw = await ctx.hub.alertsRaw(input.all);
  } catch (e) {
    throw alertsAbsent('fleet alerts', e);
  }
  const body = raw ?? Buffer.alloc(0);
  const list = decode(api.AlertsList, text(body)) ?? { alerts: [] };
  return { raw: body, list };
};

/** alertsConfig's input: each field set is written, an unset one keeps its value; none set only reads. */
export interface AlertsConfigInput {
  /** a group conversation's id (conv_…) or the name of a group the caller is in; "" = no team messages */
  group?: string;
  machineLostMinutes?: number;
  rateLimitMinutes?: number;
}

/** alertsConfig: the alert settings, after writing the fields set (an admin's key). */
export const alertsConfig: Op<AlertsConfigInput, api.AlertSettings> = async (ctx, input) => {
  try {
    const cur = await ctx.hub.alertSettings();
    if (input.group === undefined && input.machineLostMinutes === undefined && input.rateLimitMinutes === undefined) return cur;
    const group = input.group === undefined ? cur.group_id : await groupID(ctx.hub, input.group);
    return await ctx.hub.putAlertSettings({
      group_id: group,
      machine_lost_minutes: input.machineLostMinutes ?? cur.machine_lost_minutes,
      rate_limit_minutes: input.rateLimitMinutes ?? cur.rate_limit_minutes,
    });
  } catch (e) {
    throw alertsAbsent('fleet alerts config', e);
  }
};

/** A --group value as a conversation id: an id as is, a name resolved among the caller's groups (exactly one). */
async function groupID(hub: { listConversations(): Promise<Buffer | null> }, group: string): Promise<string> {
  if (group === '' || group.startsWith('conv_')) return group;
  const answer = decode(api.ConversationsAnswer, text(await hub.listConversations())) ?? { conversations: [] };
  const hits = (answer.conversations ?? []).filter((c) => c.kind === 'group' && c.name === group);
  if (hits.length === 1) return hits[0]!.id;
  throw new Error(hits.length === 0
    ? `fleet alerts config: no group named ${diagnosticString(group)} among your conversations`
    : `fleet alerts config: ${hits.length} groups are named ${diagnosticString(group)}; give the conversation id (conv_…) instead`);
}
