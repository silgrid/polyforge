import { ownerPausedWhy, type LocalRunFacts, type QuotaWait } from '@polyforge/contract';
import { returnedToDraft, type Guard, type LedgerEntry, type Run } from '../guard/index.ts';
import { frozenWorkflowFacts, openerOf, StuckReasonPrefix } from '@polyforge/workflow/host';
export function ownerPaused(guard: Pick<Guard, 'ledger'>, run: Run): boolean {
  if (run.status !== 'needs_owner') return false;
  const change = guard.ledger(run.wi).findLast(entry => entry.change.kind === 'decision')?.change;
  return change?.kind === 'decision' && change.action === 'park' && change.why === ownerPausedWhy;
}
export const unmappedReason = (project: string) => `项目 ${project} 在这台机器上没有对应的工作空间`;
export function localRunFacts(run: Run, ledger: readonly LedgerEntry[], options: {
  claimed: boolean; projectMapped: boolean; finishReason?: string; gated?: string; quota?: QuotaWait;
  butler?: LocalRunFacts['butler']; openerName?: string;
}): LocalRunFacts {
  const own = { ledger: () => [...ledger] };
  const decision = ledger.findLast(entry => entry.change.kind === 'decision')?.change;
  const failWhy = decision?.kind === 'decision' && decision.action === 'fail' ? decision.why : undefined;
  const reworkWhy = run.status === 'needs_owner' && decision?.kind === 'decision' && decision.action === 'rework' ? decision.why : undefined;
  const stuck = run.status === 'needs_owner' && decision?.kind === 'decision' && decision.action === 'park' && decision.why.startsWith(StuckReasonPrefix);
  const slug = typeof run.lane.slug === 'string' ? run.lane.slug : undefined;
  const opener = openerOf(run);
  return {
    wi: run.wi, project: run.lane.project, ...(slug ? { slug } : {}),
    ...frozenWorkflowFacts(run),
    status: run.status, awaiting: run.awaiting,
    returnedToDraft: returnedToDraft(run), claimed: options.claimed, ownerPaused: ownerPaused(own, run),
    ...(stuck ? { stuck } : {}),
    ...(!options.projectMapped ? { unmappedReason: unmappedReason(run.lane.project) } : {}),
    ...(failWhy ? { failWhy } : {}), ...(reworkWhy ? { reworkWhy } : {}),
    ...(options.finishReason ? { finishReason: options.finishReason } : {}),
    ...(run.step ? { step: run.step } : {}),
    ...(opener ? { opener } : {}),
    ...(options.openerName ? { openerName: options.openerName } : {}),
    ...(options.gated ? { gated: options.gated } : {}), ...(options.quota ? { quota: options.quota } : {}),
    ...(options.butler ? { butler: { state: options.butler.state, ...(options.butler.reason ? { reason: options.butler.reason } : {}), ...(options.butler.sessionId && { sessionId: options.butler.sessionId }) } } : {}),
  };
}
