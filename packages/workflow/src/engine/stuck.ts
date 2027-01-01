import type { LedgerEntry, Run } from '../model/run.ts';

export const StuckReasonPrefix = 'stuck: ';
export type StalledTool = (result: unknown) => boolean;

export function progressMark(run: Run, ledger: readonly LedgerEntry[], stalled?: StalledTool): string {
  const steps = ledger.filter(({ change }) => change.kind === 'step.started' || change.kind === 'run.resumed' ||
    (change.kind === 'tool.done' && change.result !== undefined && !stalled?.(change.result)));
  return JSON.stringify([run.step, steps.length]);
}
