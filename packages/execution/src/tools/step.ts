import type { Run } from '../guard/index.ts';
import { frozenLane } from './snapshot.ts';
import type { ToolOptions, ToolPrincipal } from './index.ts';

type Scope = { wi: string; project: string; step: string; round: number; session: string };
type Args = Record<string, unknown>;
type Service = (scope: Scope, verb: string, args: Args, signal?: AbortSignal) => Promise<unknown>;
export type StepServices = Partial<Record<'memory' | 'hub' | 'note' | 'followup' | 'env', Service>>;

export function activeStep(options: ToolOptions, principal: ToolPrincipal): Run {
  const { kind, session, wi } = principal;
  if (kind !== 'step' || !session || !wi || options.guard.get(wi).session !== session) throw new Error('Forbidden');
  return options.guard.get(wi);
}

export function stepServices(options: ToolOptions) {
  return async (p: ToolPrincipal, { verb, args = {} }: { verb: string; args?: Args }, signal?: AbortSignal) => {
    const { wi, step, round, lane } = activeStep(options, p);
    const scope = { wi, project: lane.project, step, round, session: p.session! };
    const grants = frozenLane(lane).header.steps.find(s => s.id === step)?.hub;
    if (args.project && args.project !== lane.project) throw new Error('Forbidden project');
    let service: Service | undefined;
    const services = options.stepServices;
    if (verb.startsWith('hub.')) {
      const name = verb.slice(4);
      const allowed = (v: string) => grants?.verbs.includes(v);
      if (!allowed(name)) throw new Error('Forbidden hub verb');
      const ops = name === 'batch' ? args.ops : [{ ...args, verb: name }];
      if (!Array.isArray(ops)) throw new Error('Expected batch ops');
      for (const op of ops) {
        if (!op || op.verb === 'batch' || !allowed(op.verb) || (op.project && op.project !== lane.project)) throw new Error('Forbidden hub operation');
        if (op.verb === 'attrs' && (['current_step', 'parked_seal'].includes(op.name) || !grants?.attrs?.includes(op.name))) throw new Error('Forbidden attribute');
      }
      service = services?.hub;
    } else if (['recall', 'remember', 'memory.show'].includes(verb)) service = services?.memory;
    else if (['note.add', 'note.list', 'note.mark'].includes(verb)) service = services?.note;
    else if (['followup.list', 'followup.add'].includes(verb)) {
      if (verb === 'followup.add' && lane.header.steps.at(-1)?.id !== step) throw new Error('Forbidden follow-up before wrap');
      service = services?.followup;
    } else if (verb === 'env.deploy') service = services?.env;
    if (!service) throw new Error(`Unavailable step service: ${verb}`);
    return service(scope, verb, args, signal);
  };
}
