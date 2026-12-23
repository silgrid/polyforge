import type { LedgerEntry, Run } from '../guard/index.ts';

/** Opens the reason of a park the host made itself; a page tells it from the butler's own park by it. */
export const StuckReasonPrefix = 'stuck: ';
export const stuckNote = '你这一轮已经结束，票没有新进展';
export const stuckQuestion = '叫醒过一次，仍没有进展，已停票等你。告诉票管家怎么做，它就接着跑。';
const unfinished = ['waiting', 'base-moved', 'conflict'];

/**
 * Where a run stands: its step, and how often a session opened, a tool succeeded or the run resumed. The round is no
 * measure of progress: a failed tool and a bare decision raise it too.
 */
export function progressMark(run: Run, ledger: readonly LedgerEntry[]): string {
  const steps = ledger.filter(({ change }) => change.kind === 'step.started' || change.kind === 'run.resumed' ||
    (change.kind === 'tool.done' && change.result !== undefined && !unfinished.includes((change.result as { status?: string }).status ?? '')));
  return JSON.stringify([run.step, steps.length]);
}
