// status.ts — the routed Cell's status, task and overlay business (moved from the pf CLI's exec verbs, polyforge#572
// T2D; Go: internal/polyforge/cli/verbs_daemon.go ops status and verbs_task.go/verbs_override.go): `pf ops`/`pf task`
// call them with the CLI's WorkContext, the station's pages with their own — a check the op makes cannot be bypassed
// by calling the station directly. The reads go over the WorkContext's `station` carrier, the overlay write too.

import { socket } from '@polyforge/contract';
import { GoRawJSON, WrappedError, diagnosticString } from '@polyforge/kernel';
import { marshal, protocol } from '@polyforge/contract/host';
import { normalizeModels } from '@polyforge/settings';
import type { Op, WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

type RawJSON = Buffer;

/** The ops status: the routed Cell's own status (GET /status), raw. */
export const opsStatus: Op<void, RawJSON, AihubClient> = async ctx => ctx.station(socket.getStatus);

/** The task list op: the routed Cell's tasks (GET /task/list), raw. */
export const taskList: Op<void, RawJSON, AihubClient> = async ctx => ctx.station(socket.getTaskList);

/** The task show op: one task (GET /task/show/{id}), raw. */
export const taskShow: Op<{ id: string }, RawJSON, AihubClient> = async (ctx, input) =>
  ctx.station(socket.getTaskShow, { params: { id: input.id } });

/** One `pf override` call: the view (no action) or exactly one action on one step. */
export interface OverrideInput {
  /** the work item (an id or <project>#<seq>) */
  wi: string;
  /** the step the action applies to (required with an action) */
  step?: string;
  /** --models: the overlay model chain, comma-separated ("" = not given) */
  models?: string;
  clearModels?: boolean;
  skip?: boolean;
  unskip?: boolean;
  /** --param: <name>=<value> ("" = not given) */
  param?: string;
  /** --clear-param: the param whose override is cleared ("" = not given) */
  clearParam?: string;
  /** the operator recorded on the change ("" = the caller, ctx.identity.user) */
  by?: string;
}

/** The override's answer: the view, or one change's result and the change sent. */
export type OverrideResult = { kind: 'view'; raw: RawJSON } | { kind: 'write'; raw: RawJSON; req: protocol.OverrideWriteRequest };

/**
 * The local checks (Go: before ctx.daemon(), so a refusal sends nothing):
 * null for the view, else the one change to send.
 */
export function overrideRequest(input: OverrideInput, user: string): protocol.OverrideWriteRequest | null {
  const step = input.step ?? '';
  const setModels = (input.models ?? '') !== '';
  const param = input.param ?? '';
  const clearParam = input.clearParam ?? '';
  const actions = [setModels, !!input.clearModels, !!input.skip, !!input.unskip, param !== '', clearParam !== ''].filter(Boolean).length;
  if (actions > 0 && step === '') throw new Error('override: --step is required for every action');
  if (actions > 1) throw new Error('override: exactly one action per call (--models, --clear-models, --skip, --unskip, --param or --clear-param)');
  if (actions === 0) return null;
  const req: protocol.OverrideWriteRequest = { step, operator: input.by || user };
  if (setModels) {
    try {
      req.models = normalizeModels(input.models!.split(','));
    } catch (e) {
      throw new WrappedError('override: --models: ', e);
    }
  } else if (input.clearModels) req.clear_models = true;
  else if (input.skip) req.skip = true;
  else if (input.unskip) req.skip = false;
  else if (param !== '') {
    const eq = param.indexOf('=');
    if (eq <= 0) throw new Error(`override: --param takes <name>=<value>, got ${diagnosticString(param)}`);
    req.param = { name: param.slice(0, eq), value: param.slice(eq + 1) };
  } else req.clear_param = clearParam;
  return req;
}

/** The override op: the view, or the one change (overrideRequest's checks first). */
export const override: Op<OverrideInput, OverrideResult, AihubClient> = async (ctx, input) => {
  const req = overrideRequest(input, ctx.identity.user);
  if (req === null) return { kind: 'view', raw: await ctx.station(socket.getJobsOverrides, { params: { wi: input.wi } }) };
  return { kind: 'write', raw: await ctx.station(socket.postJobsOverrides,
    { params: { wi: input.wi }, body: new GoRawJSON(marshal(protocol.OverrideWriteRequest, req)) }), req };
};
