// analysis-notice.ts — the preparation rule of a ticket just bound to a lane
// (polyforge#72): on a lane that requires no acceptance the draft moves to
// ready at once — the routed Cell's judgement is injected — and on one that
// needs it the station's analysis task (or its decision) takes it. A butler
// cannot read host status; its project station owns the lane facts and the
// analysis gate, so its ready filing is left as filed. `pf file create` and
// `pf file edit` render what came of it (create.ts); the station's own
// create (work-items.ts) has its copy of the same rule.

import { wistatus } from '@polyforge/contract/host';
import { analysisEnqueue, fileToReady, type AnalysisEnqueueResult } from './ops.ts';
import type { WorkContext } from '../context.ts';

/** What the lane-bound ticket's preparation came to (scheduleAnalysis). */
export type AnalysisSchedule =
  | { kind: 'none' }
  | { kind: 'readied' }
  | { kind: 'ready_failed'; error: string }
  | { kind: 'enqueued'; result: AnalysisEnqueueResult };

/**
 * scheduleAnalysis: the preparation of a ticket just bound to a lane — the
 * no-acceptance lane readies the draft (its failure is reported, the draft
 * stays draft), anything else is left to the analysis task. The judgement
 * whether the lane requires acceptance is the caller's (the CLI reads the
 * routed Cell's lane); the butler's ready ticket schedules nothing.
 */
export async function scheduleAnalysis(o: {
  ctx: WorkContext;
  wiID: string;
  status: string;
  project: string;
  bundle: string;
  suggest: boolean;
  butler: boolean;
  /** whether the lane requires acceptance (read only when a bundle is bound and the caller is not the butler) */
  needsAnalysis: () => Promise<boolean>;
}): Promise<AnalysisSchedule> {
  const { ctx, wiID, status, project, bundle, suggest, butler } = o;
  if (wiID === '' || (!bundle && !suggest)) return { kind: 'none' };
  if (butler && status === wistatus.StatusReady) return { kind: 'none' };
  if (!butler && bundle && !await o.needsAnalysis()) {
    try {
      await fileToReady(ctx, { ref: wiID, status });
      return { kind: 'readied' };
    } catch (err) {
      return { kind: 'ready_failed', error: (err as Error).message };
    }
  }
  return { kind: 'enqueued', result: await analysisEnqueue(ctx, { wiID, project }) };
}
