// verbs_override.ts — `pf override` (polyforge#286 dev.29 C5; Go:
// internal/polyforge/cli/verbs_override.go, polyforge#25/#78/#79/#81/#270):
// view a work item's per-step overlay, or apply one change to one step — a
// model chain, the skip switch, one param (the capability tier is gone,
// polyforge#316). The write goes
// through the station (a step agent is refused there, DAEMON-403) and governs
// the step's next dispatch.
//
// The override op is shared with the station (F1 calls it directly).

import { normalizeModels } from '@polyforge/settings';
import { decode, protocol } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import { type FlagSet, type Writer } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { finishRead, out, padRunes } from '../../render/index.ts';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { overrideView, overrideWrite, paramsView } from '../../transport/daemon.ts';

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
    fs.string('step', '', 'the step id the change applies to (required for every action; without it the command is the view); a models action is accepted on a done or running step too — it takes effect on that step\'s next dispatch');
    fs.string('models', '', "set the step's overlay model chain, comma-separated in order; each is <harness>:<model>[:<effort>] with harness pi or claude (it outranks the frozen ticket settings); on a done or running step it governs that step's next dispatch, never the finished or live one");
    fs.bool('clear-models', false, "clear the step's overlay model chain from the step's next dispatch (it composes from its usual sources again)");
    fs.bool('skip', false, 'switch a session step off for this ticket');
    fs.bool('unskip', false, "clear the step's skip switch (it dispatches again)");
    fs.string('param', '', "set one parameter declared by the lane header, <name>=<value> (the value is one line of at most 256 bytes, empty allowed); it outranks the frozen step setting and the lane default from the step's next dispatch");
    fs.string('clear-param', '', "clear the step's override of the named param (the frozen step setting or the lane default governs again)");
    fs.string('by', '', 'operator user id recorded on the change (default: config user_id / PF_USER_ID)');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('override: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const input: OverrideInput = {
      wi: args[0]!, step: str(fs, 'step'), models: str(fs, 'models'), clearModels: flagOn(fs, 'clear-models'),
      skip: flagOn(fs, 'skip'), unskip: flagOn(fs, 'unskip'), param: str(fs, 'param'),
      clearParam: str(fs, 'clear-param'), by: str(fs, 'by'),
    };
    overrideRequest(input, '');
    const ctx = await cli.opContext();
    const res = await override(ctx, input);
    if (res.kind === 'write') {
      finishRead(cli, res.raw, source => decode(protocol.OverrideWriteResult, source), (r) => {
        renderOverrideWrite(cli.stdout, r, res.req);
        return true;
      }, true);
      return;
    }
    const params = decode(protocol.ParamsView, (await paramsView(ctx.engine, input.wi)).toString());
    const final = new Map(params.steps?.map(s => [s.id, s.params ?? []]));
    if (cli.json) {
      const view: protocol.OverrideView = JSON.parse(res.raw.toString());
      for (const step of view.steps ?? []) {
        const values = final.get(step.id);
        if (!values) continue;
        const by = new Map(step.params?.map(p => [p.name, p.by]));
        step.params = values.map(p => ({ ...p, by: by.get(p.name) }));
      }
      return out(cli, JSON.stringify(view));
    }
    finishRead(cli, res.raw, source => decode(protocol.OverrideView, source), v => renderOverrideView(cli.stdout, v, final), true);
  },
};

/** Go renderOverrideView: one line per step — the overlay aspects — and the effective chain with its source. */
export function renderOverrideView(w: Writer, v: protocol.OverrideView, final: ReadonlyMap<string, protocol.ParamFinalView[]>): void {
  let b = `work item:  ${v.work_item ?? ''}\nposture:    ${v.posture ?? ''}\n`;
  for (const s of v.steps ?? []) {
    const status = s.status || 'not started';
    b += `step ${padRunes(s.id ?? '', 14)} status=${status}`;
    if (s.skippable) b += ' skippable';
    if (s.models !== null && s.models !== undefined) b += ` overlay-models=${s.models.join(',')} (by ${s.models_by ?? ''})`;
    if (s.skip !== null && s.skip !== undefined) b += ` overlay-skip=${s.skip ? 'true' : 'false'} (by ${s.skip_by ?? ''})`;
    for (const p of s.params ?? []) b += ` param ${p.name ?? ''}=${diagnosticString(p.value ?? '')} (by ${p.by ?? ''})`;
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
    for (const p of final.get(s.id) ?? []) b += `\n              param ${p.name}=${diagnosticString(p.value)} (${p.source})`;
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
      b += ` param ${p.name ?? ''}=${diagnosticString(p.value ?? '')}`;
      if (p.name === req.param.name) by = p.by ?? '';
    }
  } else if (req.clear_param) {
    by = req.operator ?? '';
    b += `overlay param ${req.clear_param} cleared`;
  } else if (step.models !== null && step.models !== undefined) b += `overlay models=${step.models.join(',')}`;
  else if (step.skip !== null && step.skip !== undefined) b += `overlay skip=${step.skip ? 'true' : 'false'}`;
  else b += 'overlay cleared';
  b += ` (posture ${res.posture ?? ''}, by ${by})\n`;
  if (res.published) b += 'published: the capsule chain carries it\n';
  else if (res.note) b += `${res.note}\n`;
  else b += 'not published yet\n';
  // polyforge#270: the models answer names when the change applies
  if (step.model_effect_scope === 'next_dispatch' && res.note) b += `next dispatch: ${res.note}\n`;
  else if (step.model_effect_scope === 'next_dispatch') b += "next dispatch: the change applies on the step's next dispatch only\n";
  w.write(b);
}
