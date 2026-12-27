import type { LocalRunFacts, QuotaWait } from '@polyforge/contract';
import { StuckReasonPrefix } from '../butler/stuck.ts';
import { returnedToDraft, type Guard, type LedgerEntry, type Run } from '../guard/index.ts';
/** Whether the operator paused this run by hand (the last decision is a park naming the operator pause). */
export function ownerPaused(guard: Pick<Guard, 'ledger'>, run: Run): boolean {
  if (run.status !== 'needs_owner') return false;
  const change = guard.ledger(run.wi).findLast(entry => entry.change.kind === 'decision')?.change;
  return change?.kind === 'decision' && change.action === 'park' && change.why === 'owner 暂停';
}
export function parkNote(guard: Pick<Guard, 'ledger'>, run: Run): string | undefined {
  const entries = guard.ledger(run.wi).filter(e => e.change.kind !== 'run.settings');
  const decision = entries.at(-1)?.change;
  if (decision?.kind !== 'decision' || decision.action !== 'park') return;
  // Its question follows the park: the claim stays, so the answer resumes the run.
  if (decision.asked || decision.why.startsWith(StuckReasonPrefix)) return;
  if (/^(env|question|human-gate|approval|engine): /.test(decision.why)) return `parked:${decision.why}`;
  const end = entries.at(-2)?.change;
  if (end?.kind === 'step.ended' && (end.cause === 'exit_other' || end.cause === 'ended_without_result')) {
    return `parked:engine: ${decision.why}`;
  }
}
export const unmappedReason = (project: string) => `项目 ${project} 在这台机器上没有对应的工作空间`;
/** The card facts of one guard run, read from its ledger record. */
export function localRunFacts(run: Run, ledger: readonly LedgerEntry[], options: {
  claimed: boolean; projectMapped: boolean; finishReason?: string; gated?: boolean; quota?: QuotaWait; butler?: { state: string; reason?: string };
}): LocalRunFacts {
  const own = { ledger: () => [...ledger] };
  const note = parkNote(own, run);
  const parkWhy = note && /^parked:(engine|env): /.test(note) ? note.slice('parked:'.length) : undefined;
  const decision = ledger.findLast(entry => entry.change.kind === 'decision')?.change;
  const failWhy = decision?.kind === 'decision' && decision.action === 'fail' ? decision.why : undefined;
  const reworkWhy = run.status === 'needs_owner' && decision?.kind === 'decision' && decision.action === 'rework' ? decision.why : undefined;
  const stuck = run.status === 'needs_owner' && decision?.kind === 'decision' && decision.action === 'park' && decision.why.startsWith(StuckReasonPrefix);
  const slug = typeof run.lane.slug === 'string' ? run.lane.slug : undefined;
  return {
    wi: run.wi, project: run.lane.project, ...(slug ? { slug } : {}), status: run.status, awaiting: run.awaiting,
    returnedToDraft: returnedToDraft(run), claimed: options.claimed, ownerPaused: ownerPaused(own, run),
    ...(stuck ? { stuck } : {}),
    ...(parkWhy ? { parkWhy } : {}), ...(!options.projectMapped ? { unmappedReason: unmappedReason(run.lane.project) } : {}),
    ...(failWhy ? { failWhy } : {}), ...(reworkWhy ? { reworkWhy } : {}),
    ...(options.finishReason ? { finishReason: options.finishReason } : {}), ...(run.step ? { step: run.step } : {}),
    ...(options.gated ? { gated: true } : {}), ...(options.quota ? { quota: options.quota } : {}),
    ...(options.butler ? { butler: { state: options.butler.state, ...(options.butler.reason ? { reason: options.butler.reason } : {}) } } : {}),
  };
}
