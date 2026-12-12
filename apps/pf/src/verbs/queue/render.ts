// render.ts — the human and --json faces of queue, recall and memory
// (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/render.go WIView
// marks, wiRow, renderWITable, queueSummaryRow, memoryPage). The memory
// show face, the landing-lock and waiting-for cells are src/shared.

import { api, cli, go, type GoType, wistatus } from '../../../../../packages/contract/index.ts';
import { requiresAcceptance, type Lane } from '@polyforge/pf-core/workflow';
import { contentFactsOf } from '../../../../../packages/execution/src/index.ts';
import { parkedPredecessors } from '../../../../../packages/contract/index.ts';
import type { Writer } from '../../kernel/flag.ts';
import { trimSpace } from '@polyforge/pf-core/gostd';
import { MemorySearchHit, nullable, orDash, printTable, renderMemories, truncate } from '../../render/index.ts';
import { LaneMissing } from '../../shared/lanes.ts';
import { leaseProjectionLine, waitingText } from '../../shared/wi.ts';

/** cli.WIView: one rendered work-item row (the wire work item, the session fields and pf queue's own marks). */
export type WIView = Partial<cli.WIView>;

/** WIView.contentFacts: a summary row's own content_facts, else its content's. */
export function contentFacts(it: WIView): api.ContentFacts {
  return it.content_facts ?? contentFactsOf(it.content ?? '');
}

/** the STATUS-cell marks (render.go acceptanceMissingLabel …) */
const acceptanceMissingLabel = '需要交互：缺验收';
const analysisMissingLabel = '需要交互：未分析';
const analysisUnconfirmedLabel = '需要交互：分析待确认';
const childFailedLabel = '需要交互：子票失败';
const blockerParkedLabel = '前置被搁置';

const waitingViaChild = 'child';

/**
 * markNeedsInteraction: on each execution ticket in preparation whose lane requires
 * acceptance (a lane that cannot be read does), the acceptance, analysis
 * and unconfirmed-analysis marks; child_failed and blocker_parked off the waiting_for list.
 */
export function markNeedsInteraction(items: WIView[], laneOf: (project: string, bundle: string) => Lane | null): void {
  for (const it of items) {
    const facts = contentFacts(it);
    const bundle = it.bundle_name;
    const laneRequires = wistatus.PrepStatuses.includes(it.status ?? '') && bundle !== null && bundle !== undefined && trimSpace(bundle) !== '' &&
      requiresAcceptance(laneOf(it.project ?? '', bundle));
    it.acceptance_missing = laneRequires && !facts.acceptance;
    it.analysis_missing = laneRequires && !facts.analysis;
    it.analysis_unconfirmed = laneRequires && facts.analysis && facts.analysis_unconfirmed;
    it.child_failed = false;
    for (const b of it.waiting_for ?? []) {
      if (b.via === waitingViaChild && (b.status === 'failed' || b.status === 'canceled')) it.child_failed = true;
    }
    it.blocker_parked = parkedPredecessors((it.waiting_for ?? []).map((b) => ({ slug: b.slug ?? '', status: b.status ?? '', via: b.via ?? '' }))).length > 0;
  }
}

/** wiRow: SLUG PROJECT STATUS SESSION PRIORITY BUNDLE GOAL. */
function wiRow(it: WIView): string[] {
  const slug = it.slug || (it.id ?? '');
  const sess = it.session_fingerprint || '-';
  let status = it.status ?? '';
  if (it.acceptance_missing) status += ' (' + acceptanceMissingLabel + ')';
  if (it.analysis_missing) status += ' (' + analysisMissingLabel + ')';
  if (it.analysis_unconfirmed) status += ' (' + analysisUnconfirmedLabel + ')';
  if (it.child_failed) status += ' (' + childFailedLabel + ')';
  if (it.blocker_parked) status += ' (' + blockerParkedLabel + ')';
  return [slug, orDash(it.project ?? ''), status, sess, it.priority ?? '', nullable(it.bundle_name), truncate(it.goal ?? '', 60)];
}

/** renderWITable: the WI table; LANDING and WAITING-FOR go before GOAL when a row has one, CELL first when a row names one. */
export function renderWITable(w: Writer, items: readonly WIView[]): void {
  const waiting = items.some((it) => (it.waiting_for ?? []).length > 0);
  const landing = items.some((it) => leaseProjectionLine(it.landing_lock) !== '');
  const celled = items.some((it) => (it.cell ?? '') !== '');
  const rows = items.map((it) => {
    let row = wiRow(it);
    const insert: string[] = [];
    if (landing) insert.push(orDash(leaseProjectionLine(it.landing_lock)));
    if (waiting) insert.push(orDash(waitingText(it.waiting_for ?? [])));
    if (insert.length > 0) row = [...row.slice(0, -1), ...insert, row[row.length - 1]!];
    if (celled) row = [orDash(it.cell ?? ''), ...row];
    return row;
  });
  let headers = ['SLUG', 'PROJECT', 'STATUS', 'SESSION', 'PRIORITY', 'BUNDLE', 'GOAL'];
  if (landing) headers = [...headers.slice(0, -1), 'LANDING', 'GOAL'];
  if (waiting) headers = [...headers.slice(0, -1), 'WAITING-FOR', 'GOAL'];
  if (celled) headers = ['CELL', ...headers];
  printTable(w, headers, rows);
}

/** queueSummaryRow: one item of `pf queue --summary`'s merged --json document (the summary row plus pf queue's marks and Cell). */
export type QueueSummaryRow = api.WorkItemSummary & {
  acceptance_missing?: boolean;
  analysis_missing?: boolean;
  analysis_unconfirmed?: boolean;
  child_failed?: boolean;
  blocker_parked?: boolean;
  cell?: string;
};
export const QueueSummaryRow: GoType<QueueSummaryRow> = go.struct<QueueSummaryRow>('cli.queueSummaryRow', () => [
  ...api.WorkItemSummary.fields!(),
  go.field('acceptance_missing', go.bool, 'omitempty'),
  go.field('analysis_missing', go.bool, 'omitempty'),
  go.field('analysis_unconfirmed', go.bool, 'omitempty'),
  go.field('child_failed', go.bool, 'omitempty'),
  go.field('blocker_parked', go.bool, 'omitempty'),
  go.field('cell', go.string, 'omitempty'),
]);

/** summaryRow: the summary row of a marked WIView read off the summary list. */
export function summaryRow(it: WIView): QueueSummaryRow {
  return {
    id: it.id ?? '', slug: it.slug ?? '', seq: it.seq ?? 0, project: it.project ?? '', goal: it.goal ?? '', status: it.status ?? '',
    priority: it.priority ?? '', parent_id: it.parent_id ?? null, reporter: it.reporter ?? '', assignee: it.assignee ?? null,
    bundle_name: it.bundle_name ?? null, source: it.source ?? '', created_at: it.created_at ?? '', updated_at: it.updated_at ?? '', closed_at: it.closed_at ?? null,
    session_fingerprint: it.session_fingerprint ?? '', session_machine: it.session_machine ?? '',
    session_started_at: it.session_started_at ?? '', landing_lock: it.landing_lock ?? null, waiting_for: it.waiting_for ?? null, content_facts: contentFacts(it), child_count: it.child_count ?? 0,
    acceptance_missing: it.acceptance_missing ?? false, analysis_missing: it.analysis_missing ?? false,
    analysis_unconfirmed: it.analysis_unconfirmed ?? false, child_failed: it.child_failed ?? false, blocker_parked: it.blocker_parked ?? false, cell: it.cell ?? '',
  };
}

/** The merged --json document: every item whole (queueDoc without summary). */
export const QueueDoc = go.struct<{ items: WIView[] | null; total: number; lanes_missing: LaneMissing[] | null }>('cli.queueDoc', () => [
  go.field('items', go.slice(cli.WIView)),
  go.field('total', go.int),
  go.field('lanes_missing', go.slice(LaneMissing), 'omitempty'),
]);
/** The merged --json document of --summary: each item's summary row. */
export const QueueSummaryDoc = go.struct<{ items: QueueSummaryRow[] | null; total: number; lanes_missing: LaneMissing[] | null }>('cli.queueSummaryDoc', () => [
  go.field('items', go.slice(QueueSummaryRow)),
  go.field('total', go.int),
  go.field('lanes_missing', go.slice(LaneMissing), 'omitempty'),
]);

/** memoryPage: the browse-mode answer (the page, aihub's total, the next page's cursor). */
export interface MemoryPage {
  items?: MemorySearchHit[] | null;
  total?: number;
  next_cursor?: string;
}
export const MemoryPage: GoType<MemoryPage> = go.struct<MemoryPage>('cli.memoryPage', () => [
  go.field('items', go.slice(MemorySearchHit)),
  go.field('total', go.int),
  go.field('next_cursor', go.string),
]);

/** renderMemoryPage: the memory table, "N of TOTAL", and the next page's cursor when one remains. */
export function renderMemoryPage(w: Writer, p: MemoryPage): void {
  const items = p.items ?? [];
  renderMemories(w, items);
  w.write(`${items.length} of ${p.total ?? 0}\n`);
  if ((p.next_cursor ?? '') !== '') w.write(`next: ${p.next_cursor}\n`);
}
