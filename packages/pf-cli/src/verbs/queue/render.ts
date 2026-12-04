// render.ts — the human and --json faces of queue, recall and memory
// (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/render.go WIView
// marks, wiRow, renderWITable, queueSummaryRow, memoryPage; verbs_aihub.go
// memoryWriterLine, memoryJSONWithContent, the memory show header;
// internal/polyforge/watcher/render.go LeaseProjectionLine).

import { api, cli, decode, go, quote, type GoType } from '@polyforge/pf-core/contract';
import { contentFactsOf, requiresAcceptance, type Lane } from '@polyforge/pf-core/workflow';
import type { Writer } from '../../kernel/flag.ts';
import { goTrimSpace } from '../../kernel/gostd.ts';
import { memoryAuthor, MemorySearchHit, nullable, orDash, printTable, renderMemories, truncate } from '../../render/index.ts';
import { LaneMissing } from './lanes.ts';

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

const waitingViaChild = 'child';

/**
 * markNeedsInteraction: on each queued execution ticket whose lane requires
 * acceptance (a lane that cannot be read does), the acceptance, analysis
 * and unconfirmed-analysis marks; child_failed off the waiting_for list.
 */
export function markNeedsInteraction(items: WIView[], laneOf: (project: string, bundle: string) => Lane | null): void {
  for (const it of items) {
    const facts = contentFacts(it);
    const bundle = it.bundle_name;
    const laneRequires = it.status === 'queued' && bundle !== null && bundle !== undefined && goTrimSpace(bundle) !== '' &&
      requiresAcceptance(laneOf(it.project ?? '', bundle));
    it.acceptance_missing = laneRequires && !facts.acceptance;
    it.analysis_missing = laneRequires && !facts.analysis;
    it.analysis_unconfirmed = laneRequires && facts.analysis && facts.analysis_unconfirmed;
    it.child_failed = false;
    for (const b of it.waiting_for ?? []) {
      if (b.via === waitingViaChild && (b.status === 'failed' || b.status === 'canceled')) it.child_failed = true;
    }
  }
}

/** watcher.LeaseProjectionLine: the landing-lock cell ("" = nothing to say). */
export function leaseProjectionLine(l: api.LeaseProjection | null | undefined): string {
  if (l === null || l === undefined) return '';
  switch (l.state) {
    case 'unavailable':
      return '锁状态不可用（读取不到锁快照）';
    case 'stale':
      if ((l.keys ?? []).length === 0) return '';
      return '等待合入锁 ' + landingPositions(l) + '（陈旧）';
    case 'waiting':
      if ((l.keys ?? []).length === 0) return '';
      return '等待合入锁 ' + landingPositions(l);
  }
  return '';
}

/** watcher.landingPositions: the 1-based queue positions, "#3" or "#1,#3"; "#?" when none is known. */
function landingPositions(l: api.LeaseProjection): string {
  const out: string[] = [];
  for (const k of l.keys ?? []) {
    if ((k.position ?? 0) < 1) continue;
    out.push('#' + String(k.position));
  }
  return out.length === 0 ? '#?' : out.join(',');
}

/** waitingText: "polyforge#3 (running), polyforge#5 (child, failed)". */
function waitingText(list: readonly api.WaitingBlocker[]): string {
  return list.map((b) => (b.via === waitingViaChild ? `${b.slug ?? ''} (child, ${b.status ?? ''})` : `${b.slug ?? ''} (${b.status ?? ''})`)).join(', ');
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
  cell?: string;
};
export const QueueSummaryRow: GoType<QueueSummaryRow> = go.struct<QueueSummaryRow>('cli.queueSummaryRow', () => [
  ...api.WorkItemSummary.fields!(),
  go.field('acceptance_missing', go.bool, 'omitempty'),
  go.field('analysis_missing', go.bool, 'omitempty'),
  go.field('analysis_unconfirmed', go.bool, 'omitempty'),
  go.field('child_failed', go.bool, 'omitempty'),
  go.field('cell', go.string, 'omitempty'),
]);

/** summaryRow: the summary row of a marked WIView read off the summary list. */
export function summaryRow(it: WIView): QueueSummaryRow {
  return {
    id: it.id ?? '', slug: it.slug ?? '', seq: it.seq ?? 0, project: it.project ?? '', goal: it.goal ?? '', status: it.status ?? '',
    priority: it.priority ?? '', parent_id: it.parent_id ?? null, bundle_name: it.bundle_name ?? null, created_at: it.created_at ?? '',
    updated_at: it.updated_at ?? '', closed_at: it.closed_at ?? null, session_fingerprint: it.session_fingerprint ?? '',
    landing_lock: it.landing_lock ?? null, waiting_for: it.waiting_for ?? null, content_facts: contentFacts(it), child_count: it.child_count ?? 0,
    acceptance_missing: it.acceptance_missing ?? false, analysis_missing: it.analysis_missing ?? false,
    analysis_unconfirmed: it.analysis_unconfirmed ?? false, child_failed: it.child_failed ?? false, cell: it.cell ?? '',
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

/** The list answer of one project (itemList[WIView]) plus the paged answer's cursor. */
export const WIPage = go.struct<{ items?: WIView[] | null; next_cursor?: string | null }>('cli.wiPage', () => [
  go.field('items', go.slice(cli.WIView)),
  go.field('next_cursor', go.ptr(go.string)),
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

/** memoryMetaView: the show header's decode of the memory metadata (unknown fields ignored). */
export interface MemoryMetaView {
  id?: string;
  type?: string;
  title?: string;
  owner_user_id?: string;
  owner_display_name?: string;
  writer_kind?: string | null;
  writer_details?: unknown;
  visibility?: string;
  updated_at?: string;
  content_len?: number | bigint;
}
export const MemoryMetaView: GoType<MemoryMetaView> = go.struct<MemoryMetaView>('cli.memoryMetaView', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.string),
  go.field('owner_user_id', go.string),
  go.field('owner_display_name', go.string),
  go.field('writer_kind', go.ptr(go.string)),
  go.field('writer_details', go.raw),
  go.field('visibility', go.string),
  go.field('updated_at', go.string),
  go.field('content_len', go.int),
]);

const rawText = (v: unknown): string => (v && typeof v === 'object' && 'text' in v ? String((v as { text: unknown }).text) : '');
const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * memoryWriterLine: the writer of the show header — the kind with its
 * valued details, "kind (k=v, ...)", keys sorted, strings bare, anything
 * else as the server's JSON text; a null or "" detail is not listed; "-"
 * on a row written before the writer columns existed.
 */
export function memoryWriterLine(kind: string | null | undefined, details: unknown): string {
  if (kind === null || kind === undefined) return '-';
  let d: Record<string, unknown> | null;
  try {
    d = decode(go.map(go.raw), rawText(details)) as Record<string, unknown> | null;
  } catch {
    return kind;
  }
  if (d === null || d === undefined) return kind;
  const parts: string[] = [];
  for (const k of Object.keys(d).sort(byteOrder)) {
    const text = rawText(d[k]);
    let v: unknown;
    try {
      v = decode(go.any, text);
    } catch {
      parts.push(k + '=' + text);
      continue;
    }
    if (typeof v === 'string') {
      if (v !== '') parts.push(k + '=' + v);
    } else if (v !== null && v !== undefined) {
      parts.push(k + '=' + text);
    }
  }
  return parts.length === 0 ? kind : `${kind} (${parts.join(', ')})`;
}

/** defaultMemoryShowCap: the human-mode body cap, 256 KiB (--max-bytes 0 lifts it; --json is never capped). */
export const defaultMemoryShowCap = 262144;

/** The memory show human face: the metadata header, a blank line, the body capped at capBytes (0 = unlimited), the truncation notice. */
export function renderMemoryShow(w: Writer, meta: MemoryMetaView, body: Uint8Array, capBytes: number): void {
  w.write(`id: ${meta.id ?? ''}\n`);
  w.write(`type: ${meta.type ?? ''}\n`);
  w.write(`title: ${orDash(meta.title ?? '')}\n`);
  w.write(`author: ${memoryAuthor(meta.owner_display_name ?? '', meta.owner_user_id ?? '')}\n`);
  w.write(`writer: ${memoryWriterLine(meta.writer_kind, meta.writer_details)}\n`);
  w.write(`visibility: ${meta.visibility ?? ''}\n`);
  w.write(`updated: ${meta.updated_at ?? ''}\n`);
  w.write(`content_len: ${String(meta.content_len ?? 0)}\n`);
  w.write('\n');
  let shown = body;
  let truncated = false;
  if (capBytes > 0 && body.length > capBytes) {
    shown = body.subarray(0, capBytes); // a byte cap: the notice counts bytes, not runes
    truncated = true;
  }
  w.write(shown);
  if (shown.length === 0 || shown[shown.length - 1] !== 0x0a) w.write('\n');
  if (truncated) w.write(`[truncated: showed ${capBytes} of ${body.length} bytes — use --max-bytes 0 for the full body]\n`);
}

/**
 * memoryJSONWithContent: the server's metadata JSON, verbatim, with one
 * CLI-added top-level "content" string (the full body) inserted before its
 * closing brace; a non-object metadata body is a loud contract failure.
 */
export function memoryJSONWithContent(metaRaw: Uint8Array | null, content: Uint8Array): Buffer {
  const esc = quote(content);
  let end = metaRaw?.length ?? 0;
  while (end > 0 && ' \t\r\n'.includes(String.fromCharCode(metaRaw![end - 1]!))) end--;
  if (end > 0 && metaRaw![end - 1] === 0x7d) {
    return Buffer.concat([Buffer.from(metaRaw!.subarray(0, end - 1)), Buffer.from(',"content":' + esc + '}', 'utf8')]);
  }
  throw new Error('memory show: metadata is not a JSON object (unexpected server response)');
}
