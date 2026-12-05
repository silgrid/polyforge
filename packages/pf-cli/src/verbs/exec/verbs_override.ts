// verbs_override.ts — `pf override` (polyforge#286 dev.29 C5; Go:
// internal/polyforge/cli/verbs_override.go, polyforge#25/#78/#79/#81/#270):
// view a work item's per-step overlay, or apply one change to one step — a
// model chain, a capability tier, the skip switch, one param. The write goes
// through the station (a step agent is refused there, DAEMON-403) and governs
// the step's next dispatch.
//
// The override op is shared with the station (F1 calls it directly).

import { normalizeModels } from '@polyforge/pf-core/config';
import { protocol } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { Verb } from '../../kernel/command.ts';
import { type FlagSet, type Writer } from '../../kernel/flag.ts';
import { goQuote, padRunes } from '@polyforge/pf-core/gostd';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { finishOrRaw } from '../../render/index.ts';
import { overrideView, overrideWrite } from './daemon.ts';

/** One `pf override` call: the view (no action) or exactly one action on one step. */
export interface OverrideInput {
  /** the work item (an id or <project>#<seq>) */
  wi: string;
  /** the step the action applies to (required with an action) */
  step?: string;
  /** --models: the overlay model chain, comma-separated ("" = not given) */
  models?: string;
  clearModels?: boolean;
  /** --tier: the overlay capability tier ("" = not given) */
  tier?: string;
  clearTier?: boolean;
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
  const tier = input.tier ?? '';
  const param = input.param ?? '';
  const clearParam = input.clearParam ?? '';
  const actions = [setModels, !!input.clearModels, tier !== '', !!input.clearTier, !!input.skip, !!input.unskip, param !== '', clearParam !== ''].filter(Boolean).length;
  if (actions > 0 && step === '') throw new Error('override: --step is required for every action');
  if (actions > 1) throw new Error('override: exactly one action per call (--models, --clear-models, --tier, --clear-tier, --skip, --unskip, --param or --clear-param)');
  if (actions === 0) return null;
  const req: protocol.OverrideWriteRequest = { step, operator: input.by || user };
  if (setModels) {
    try {
      req.models = normalizeModels(input.models!.split(','));
    } catch (e) {
      throw new WrappedError('override: --models: ', e);
    }
  } else if (input.clearModels) req.clear_models = true;
  else if (tier !== '') req.tier = tier;
  else if (input.clearTier) req.clear_tier = true;
  else if (input.skip) req.skip = true;
  else if (input.unskip) req.skip = false;
  else if (param !== '') {
    const eq = param.indexOf('=');
    if (eq <= 0) throw new Error(`override: --param takes <name>=<value>, got ${goQuote(param)}`);
    req.param = { name: param.slice(0, eq), value: param.slice(eq + 1) };
  } else req.clear_param = clearParam;
  return req;
}

/** The override op: the view, or the one change (overrideRequest's checks first). */
export const override: Op<OverrideInput, OverrideResult> = async (ctx, input) => {
  const req = overrideRequest(input, ctx.identity.user);
  if (req === null) return { kind: 'view', raw: await overrideView(ctx.engine, input.wi) };
  return { kind: 'write', raw: await overrideWrite(ctx.engine, input.wi, req), req };
};

const str = (fs: FlagSet, name: string): string => fs.lookup(name)!.value.string();
const flagOn = (fs: FlagSet, name: string): boolean => fs.lookup(name)!.value.string() === 'true';

export const overrideVerb: Verb = {
  usage: 'pf override <id> [--step <step-id> [--models <h:m[:e],...] | --clear-models | --skip | --unskip | --param <name>=<value> | --clear-param <name>] [--by user]]',
  setup(fs) {
    fs.string('step', '', 'the step id the change applies to (required for every action; without it the command is the view); a models/tier action is accepted on a done or running step too — it takes effect on that step\'s next dispatch');
    fs.string('models', '', "set the step's overlay model chain, comma-separated in order; each is <harness>:<model>[:<effort>] with harness pi or claude (it outranks every other source: --models, the workspace yaml, the bundle); on a done or running step it governs that step's next dispatch, never the finished or live one");
    fs.bool('clear-models', false, "clear the step's overlay model chain from the step's next dispatch (it composes from its usual sources again)");
    fs.string('tier', '', "set the step's overlay capability-tier name from the Host [step_tiers] catalog (expanded to that tier's candidates at the step's next dispatch time; an explicit --models outranks it; `default` means unset); accepted on a done or running step too, for its next dispatch");
    fs.bool('clear-tier', false, "clear the step's overlay capability tier from its next dispatch (it composes from its usual sources again)");
    fs.bool('skip', false, 'switch the step off (only a step the lane declares skippable; it is never dispatched and records skipped)');
    fs.bool('unskip', false, "clear the step's skip switch (it dispatches again)");
    fs.string('param', '', "set one param the lane declares on the step, <name>=<value> (the value is one line of at most 256 bytes, empty allowed); it outranks the workspace yaml and the lane default from the step's next dispatch");
    fs.string('clear-param', '', "clear the step's override of the named param (the workspace yaml or the lane default governs again)");
    fs.string('by', '', 'operator user id recorded on the change (default: config user_id / PF_USER_ID)');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('override: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const input: OverrideInput = {
      wi: args[0]!, step: str(fs, 'step'), models: str(fs, 'models'), clearModels: flagOn(fs, 'clear-models'), tier: str(fs, 'tier'),
      clearTier: flagOn(fs, 'clear-tier'), skip: flagOn(fs, 'skip'), unskip: flagOn(fs, 'unskip'), param: str(fs, 'param'),
      clearParam: str(fs, 'clear-param'), by: str(fs, 'by'),
    };
    overrideRequest(input, cli.cfg.userID);
    const res = await override(await cli.opContext(), input);
    if (res.kind === 'write') {
      finishOrRaw(cli, res.raw, protocol.OverrideWriteResult, (r) => {
        renderOverrideWrite(cli.stdout, r, res.req);
        return true;
      });
      return;
    }
    finishOrRaw(cli, res.raw, protocol.OverrideView, (v) => {
      renderOverrideView(cli.stdout, v);
      return true;
    });
  },
};

/** Go renderOverrideView: one line per step — the overlay aspects — and the effective chain with its source. */
export function renderOverrideView(w: Writer, v: protocol.OverrideView): void {
  let b = `work item:  ${v.work_item ?? ''}\nposture:    ${v.posture ?? ''}\n`;
  for (const s of v.steps ?? []) {
    const status = s.status || 'not started';
    b += `step ${padRunes(s.id ?? '', 14)} status=${status}`;
    if (s.skippable) b += ' skippable';
    if (s.models !== null && s.models !== undefined) b += ` overlay-models=${s.models.join(',')} (by ${s.models_by ?? ''})`;
    if (s.tier) {
      b += ` overlay-tier=${s.tier} (by ${s.tier_by ?? ''})`;
      if (s.tier_fallback === 'missing') b += ' [not in the catalog: falls to the next layer]';
      else if (s.tier_fallback === 'empty') b += ' [the catalog tier is empty: falls to the next layer]';
      if (s.models !== null && s.models !== undefined) b += ' [masked by overlay-models]';
    }
    if (s.skip !== null && s.skip !== undefined) b += ` overlay-skip=${s.skip ? 'true' : 'false'} (by ${s.skip_by ?? ''})`;
    for (const p of s.params ?? []) b += ` param ${p.name ?? ''}=${goQuote(p.value ?? '')} (by ${p.by ?? ''})`;
    if (s.pending) b += ' pending';
    // polyforge#270: a done or running step's model overlay is for its next dispatch
    if (s.status === 'done' || s.status === 'in_progress') {
      if (s.can_override_models) b += ' model-overlay=next-dispatch';
      else if (s.model_override_reason) b += ' model-overlay=refused';
    }
    // Q13 A: the source shows even when the effective chain is empty
    if (s.effective && s.effective.length > 0) b += `\n              next dispatch: ${s.effective.join(',')} (${s.source ?? ''})`;
    else if (s.source) b += `\n              next dispatch: (none) (${s.source})`;
    else b += '\n              next dispatch: (none — the harness adapter\'s default model)';
    b += '\n';
  }
  w.write(b);
}

/** Go renderOverrideWrite: one change's answer (req is the change sent: a param change names its param). */
export function renderOverrideWrite(w: Writer, res: protocol.OverrideWriteResult, req: protocol.OverrideWriteRequest): void {
  const step = res.step ?? ({} as protocol.OverrideStepView);
  let b = `step ${step.id ?? ''}: `;
  if (!res.changed) {
    w.write(b + 'nothing to change (the aspect was not set)\n');
    return;
  }
  let by = step.models_by || step.skip_by || '';
  if (req.param) {
    by = req.operator ?? '';
    b += 'overlay';
    for (const p of step.params ?? []) {
      b += ` param ${p.name ?? ''}=${goQuote(p.value ?? '')}`;
      if (p.name === req.param.name) by = p.by ?? '';
    }
  } else if (req.clear_param) {
    by = req.operator ?? '';
    b += `overlay param ${req.clear_param} cleared`;
  } else if (req.tier) {
    // polyforge#81: the tier aspect, its operator the tier aspect's own
    by = step.tier_by ?? '';
    b += `overlay tier=${req.tier}`;
  } else if (req.clear_tier) {
    by = req.operator ?? '';
    b += 'overlay tier cleared';
  } else if (step.models !== null && step.models !== undefined) b += `overlay models=${step.models.join(',')}`;
  else if (step.skip !== null && step.skip !== undefined) b += `overlay skip=${step.skip ? 'true' : 'false'}`;
  else b += 'overlay cleared';
  b += ` (posture ${res.posture ?? ''}, by ${by})\n`;
  if (res.published) b += 'published: the capsule chain carries it\n';
  else if (res.note) b += `${res.note}\n`;
  else b += 'not published yet\n';
  // polyforge#270: the models/tier answer names when the change applies
  if (step.model_effect_scope === 'next_dispatch' && res.note) b += `next dispatch: ${res.note}\n`;
  else if (step.model_effect_scope === 'next_dispatch') b += "next dispatch: the change applies on the step's next dispatch only\n";
  w.write(b);
}
