import type { LedgerEntry, Run } from '../model/run.ts';

export const StuckReasonPrefix = 'stuck: ';
const unfinished = ['waiting', 'base-moved', 'conflict'];

export function progressMark(run: Run, ledger: readonly LedgerEntry[]): string {
  const steps = ledger.filter(({ change }) => change.kind === 'step.started' || change.kind === 'run.resumed' ||
    (change.kind === 'tool.done' && change.result !== undefined && !unfinished.includes((change.result as { status?: string }).status ?? '')));
  return JSON.stringify([run.step, steps.length]);
}
