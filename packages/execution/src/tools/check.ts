import { check as owed, checkKey, type CheckOutcome, type CheckRow, type LedgerEntry } from '@polyforge/workflow/host';
import type { Run } from '../guard/index.ts';
import { plan, type PlanCommand } from './plan.ts';
import { auditEnabled, frozenLane, presentRepos, rowVersion, stampOf } from './snapshot.ts';

export { checkKey, hasFile, isFresh, oweParts, owesOf } from '@polyforge/workflow/host';
export type Planned = { commands: PlanCommand[]; deferred: unknown[]; unconfigured: string[] };

export function noChecksWhy(run: Run, unconfigured: string[]): string {
  return (frozenLane(run.lane).repos ?? []).length > 1
    ? `这个仓库没有检查配置（仓 ${unconfigured.join('、')}）`
    : '这个仓库没有检查配置';
}

export async function planFor(run: Run, dir: string, step: string, label: string): Promise<Planned | undefined> {
  const tier = /^plan-(fast|light|full)$/.exec(label)?.[1] as 'fast' | 'light' | 'full' | undefined;
  return tier && plan(presentRepos(run.lane), dir, { tier }, auditEnabled(run, step));
}

export async function ticketCheckOwe({ run, dir, step, name, selected, valid }: CheckRow): Promise<CheckOutcome | undefined> {
  const planned = await planFor(run, dir, step, name);
  if (!planned) return undefined;
  const { commands, deferred, unconfigured } = planned;
  if (unconfigured.length) return { status: 'missing', why: noChecksWhy(run, unconfigured) };
  const ran = new Set(valid.map(checkKey));
  if (!commands.length && deferred.length) return { status: 'ok' };
  if (valid.length && !commands.every(c => ran.has(checkKey(c)))) return { status: 'missing' };
  return { status: selected.length ? (valid.length ? 'ok' : 'stale') : 'missing' };
}

export const check = (run: Run, ledger: readonly LedgerEntry[], dir: string, step: string) =>
  owed({ stamp: stampOf, rowVersion, checkOwe: ticketCheckOwe }, run, ledger, dir, step);
