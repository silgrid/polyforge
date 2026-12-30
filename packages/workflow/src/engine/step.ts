import { PfError } from '@polyforge/kernel';
import type { Principal } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Run } from '../model/run.ts';
import type { Guard } from './guard.ts';
import type { Heads } from './records.ts';

export type RunPrincipal = Principal & { wi?: string; session?: string };
export type RunOptions = { hub: string; guard: Guard };
/** What the engine does not know about its runs; whoever starts them hands it in. */
export type RunParts = {
  dir(wi: string): string;
  heads(run: Run, cwd?: string): Promise<Heads>;
};

export function forbidden(reason: string): never {
  throw new PfError(ERROR_CODES.ErrDaemonForbidden, 'Forbidden: ' + reason);
}

export function activeStep(options: RunOptions, principal: RunPrincipal): Run {
  const { kind, session, wi } = principal;
  if (kind !== 'step' || !session || !wi) forbidden('/step/call: serves step agents only');
  const view = options.guard.view(session);
  if (!view || view.wi !== wi) forbidden('not the current dispatch');
  const run = options.guard.get(wi);
  return view.round === 0 ? { ...run, step: view.step, round: 0, session } : run;
}
