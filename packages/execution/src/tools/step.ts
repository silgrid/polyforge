import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Run } from '../guard/index.ts';
import type { ProjectSettings, ToolOptions, ToolPrincipal } from './index.ts';

type Scope = { wi: string; project: string; step: string; round: number; session: string };
type Args = Record<string, unknown>;
export type StepServices = {
  call?(scope: Scope, verb: string, args: Args, signal?: AbortSignal): Promise<unknown>;
  flush?(run: Run): Promise<void>;
  prepare?(wi: string, branch?: string, policy?: ProjectSettings['memory_policy']): Promise<{ slug: string; memory: string }>;
};

function forbidden(reason: string): never {
  throw new PfError(ERROR_CODES.ErrDaemonForbidden, 'Forbidden: ' + reason);
}

export function activeStep(options: ToolOptions, principal: ToolPrincipal): Run {
  const { kind, session, wi } = principal;
  if (kind !== 'step' || !session || !wi) forbidden('/step/call: serves step agents only');
  if (options.guard.get(wi).session !== session) forbidden('not the current dispatch');
  return options.guard.get(wi);
}

/** The step-call service: verifies the calling dispatch, keeps the call to its own project, and serves the verb. */
export function stepServices(options: ToolOptions) {
  return async (p: ToolPrincipal, { verb, args = {} }: { verb: string; args?: Args }, signal?: AbortSignal) => {
    const { wi, step, round, lane } = activeStep(options, p);
    const scope = { wi, project: lane.project, step, round, session: p.session! };
    if (args.project && args.project !== lane.project) {
      if (verb === 'recall') throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Forbidden project: recall is scoped to the current ticket');
      forbidden(`a step of ${wi} writes to project ${lane.project} only`);
    }
    if (verb === 'followup.add' && lane.header.steps.at(-1)?.id !== step) forbidden("not its lane's wrap step; only the wrap step reports the follow-ups");
    const call = options.stepServices?.call;
    if (!call) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb "${verb}"`);
    return call(scope, verb, args, signal);
  };
}
