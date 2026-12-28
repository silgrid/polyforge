import { workedBySession } from '@polyforge/contract';
import { type api, type cli, hasAcceptance, hasAnalysis, parkedPredecessors, trimSpace, wistatus } from '@polyforge/contract/host';
import { waitingViaChild } from '../submit/ops.ts';

type Row = Partial<cli.WIView>;

export function contentFactsOf(content: string): api.ContentFacts {
  return { acceptance: hasAcceptance(content), analysis: hasAnalysis(content) };
}

/** A summary row's own content_facts, else its content's. */
export function contentFacts(it: Row): api.ContentFacts {
  return it.content_facts ?? contentFactsOf(it.content ?? '');
}

/** The acceptance and analysis marks go on an execution ticket in preparation whose lane requires acceptance. */
export async function markNeedsInteraction(items: Row[], requiresAcceptance: (bundle: string) => Promise<boolean>): Promise<void> {
  for (const it of items) {
    const facts = contentFacts(it);
    const bundle = it.bundle_name;
    const laneRequires = wistatus.PrepStatuses.includes(it.status ?? '') && bundle !== null && bundle !== undefined && trimSpace(bundle) !== '' &&
      await requiresAcceptance(bundle);
    it.acceptance_missing = laneRequires && !facts.acceptance;
    it.analysis_missing = laneRequires && !workedBySession(bundle) && !facts.analysis;
    it.child_failed = false;
    for (const b of it.waiting_for ?? []) {
      if (b.via === waitingViaChild && (b.status === 'failed' || b.status === 'canceled')) it.child_failed = true;
    }
    it.blocker_parked = parkedPredecessors((it.waiting_for ?? []).map((b) => ({ slug: b.slug ?? '', status: b.status ?? '', via: b.via ?? '' }))).length > 0;
  }
}
