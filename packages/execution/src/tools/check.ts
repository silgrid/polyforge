import { check as owed, type LedgerEntry } from '@polyforge/workflow/host';
import type { Run } from '../guard/index.ts';
import { plan, type PlanCommand } from './plan.ts';
import { auditEnabled, frozenLane, heads } from './snapshot.ts';

export { checkKey, hasFile, isFresh, oweParts, owesOf } from '@polyforge/workflow/host';

export async function planFor(run: Run, dir: string, step: string, label: string): Promise<{ commands: PlanCommand[]; deferred: unknown[] } | undefined> {
  const tier = /^plan-(fast|light|full)$/.exec(label)?.[1] as 'fast' | 'light' | 'full' | undefined;
  return tier && plan(frozenLane(run.lane).repos, dir, { tier }, auditEnabled(run, step));
}

export const check = (run: Run, ledger: readonly LedgerEntry[], dir: string, step: string) => owed({ heads, plan: planFor }, run, ledger, dir, step);
