import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Run } from '../guard/index.ts';
import { frozenLane } from './snapshot.ts';
import { HubVerbs } from '../step/ops.ts';
import type { ProjectSettings, ToolOptions, ToolPrincipal } from './index.ts';

type Scope = { wi: string; project: string; step: string; round: number; session: string };
type Args = Record<string, unknown>;
type Service = (scope: Scope, verb: string, args: Args, signal?: AbortSignal) => Promise<unknown>;
export type StepServices = Partial<Record<'unknown' | 'memory' | 'hub' | 'note' | 'followup' | 'env', Service>> & {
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

export function stepServices(options: ToolOptions) {
  return async (p: ToolPrincipal, { verb, args = {} }: { verb: string; args?: Args }, signal?: AbortSignal) => {
    const { wi, step, round, lane } = activeStep(options, p);
    const scope = { wi, project: lane.project, step, round, session: p.session! };
    const grants = frozenLane(lane).header.steps.find(s => s.id === step)?.hub;
    if (args.project && args.project !== lane.project) {
      if (verb === 'recall') throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Forbidden project: recall is scoped to the current ticket');
      forbidden(`a step of ${wi} writes to project ${lane.project} only`);
    }
    let service: Service | undefined;
    const services = options.stepServices;
    if (verb.startsWith('hub.')) {
      const name = verb.slice(4);
      const allowed = (v: string) => grants?.verbs.includes(v);
      if (!HubVerbs.includes(name)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Invalid hub verb');
      if (!allowed(name)) forbidden(`hub verb ${name} refused (whitelist: ${grants?.verbs.join(', ') || 'none'})`);
      const ops = name === 'batch' ? args.ops : [{ ...args, verb: name }];
      if (!Array.isArray(ops)) throw new Error('Expected batch ops');
      for (const op of ops) {
        if (!op || op.verb === 'batch') throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Invalid batch operation');
        if (!allowed(op.verb) || (op.project && op.project !== lane.project)) forbidden(`${op.verb} refused`);
        if (op.verb === 'attrs' && ['current_step', 'parked_seal'].includes(op.name)) forbidden('reserved attrs key');
        if (op.verb === 'attrs' && op.name && !/^[a-z][a-z0-9_]{0,63}$/.test(op.name)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'attrs key not of the shape required');
        if (op.verb === 'attrs' && !grants?.attrs?.includes(op.name)) forbidden(`attrs refused: step ${step} may not write attrs key "${op.name}" (the step's hub.attrs: [${grants?.attrs?.join(' ')}])`);
      }
      service = services?.hub;
    } else if (['recall', 'remember', 'memory.show'].includes(verb)) service = services?.memory;
    else if (['note.add', 'note.list', 'note.mark'].includes(verb)) service = services?.note;
    else if (['followup.list', 'followup.add'].includes(verb)) {
      if (verb === 'followup.add' && lane.header.steps.at(-1)?.id !== step) forbidden("not its lane's wrap step; only the wrap step reports the follow-ups");
      service = services?.followup;
    } else if (verb === 'env.deploy') service = services?.env;
    else service = services?.unknown;
    if (!service) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb "${verb}"`);
    return service(scope, verb, args, signal);
  };
}
