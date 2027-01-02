import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  displayStatusReads, object as record, terminalWorkItemStatuses, validWorkItem, workItemDisplayStatuses,
  type WorkItemDisplayStatus,
} from '@polyforge/contract';
import { readFailure, wistatus, type ReadFailure } from '@polyforge/contract/host';
import { mapLimited } from '@polyforge/workspace';
import { refused, type Data } from './service.ts';
import { pairConcurrency, type WorkCtx } from './work-ctx.ts';
import {
  decoded, matches, pairName, placeOf, precedes, projectRows, timestamp, workRow,
  type ListedRow, type Place, type Scoped, type Verify,
} from './work-rows.ts';

const unfinished = wistatus.Statuses.filter(s => !wistatus.isTerminal(s));
export const finished = wistatus.Statuses.filter(s => wistatus.isTerminal(s));
export type QueueView = string;
const aihubStatuses: readonly string[] = [...unfinished, ...finished];
const displayStatusValues = workItemDisplayStatuses.map(status => status.value as WorkItemDisplayStatus);
const displayStatusSet = new Set<string>(displayStatusValues);
const activeDisplayStatuses = displayStatusValues.filter(status => !terminalWorkItemStatuses.includes(status));
export function viewDisplays(view: string): readonly WorkItemDisplayStatus[] | undefined {
  if (view === 'active') return activeDisplayStatuses;
  if (view === 'all') return displayStatusValues;
  const statuses = view.split(',');
  return statuses.every(status => displayStatusSet.has(status)) && new Set(statuses).size === statuses.length
    ? statuses as WorkItemDisplayStatus[] : undefined;
}
export function viewReads(view: string, displays: readonly WorkItemDisplayStatus[]): { statuses: readonly string[]; all: boolean } {
  if (view === 'all') return { statuses: [''], all: true };
  const wanted = new Set(displays.flatMap(status => displayStatusReads[status]));
  return { statuses: aihubStatuses.filter(status => wanted.has(status)), all: false };
}
const pageSize = 50;
const pageReads = 3;
const pfCursor = /^[A-Za-z0-9_][A-Za-z0-9_=-]{0,511}$/;
export const listCursor = /^[A-Za-z0-9_-]{1,16384}$/;
export const cursorRefused = '翻页位置无效，请刷新列表。';

export type List = Readonly<{ pair: Scoped; status: string; after: string; last?: Place }>;
type Buffered = Readonly<{ row: ListedRow; from: string; next: string; endsPage: boolean }>;

function advanced(list: List, rows: readonly Buffered[], shown: number, end: string, skip: Place | undefined): List | undefined {
  const { pair, status } = list;
  if (!shown) return rows.length ? list : end ? { pair, status, after: end, ...(skip ? { last: skip } : {}) } : undefined;
  const last = rows[shown - 1];
  if (!last.endsPage) return { pair, status, after: last.from, last: placeOf(last.row) };
  return last.next ? { pair, status, after: last.next } : undefined;
}

/** Deflated: the query must stay well under Node's 16 KiB of request head. */
export function encodeCursor(view: QueueView, lists: readonly List[]): string {
  return deflateRawSync(JSON.stringify({ v: 1, view, lists: lists.map(({ pair, status, after, last }) =>
    [pair.profile, pair.project, status, after, ...(last ?? [])]) })).toString('base64url');
}

export function decodeCursor(value: string, view: QueueView, pairs: readonly Scoped[]): List[] {
  let doc: Data | undefined;
  try {
    doc = record(JSON.parse(inflateRawSync(Buffer.from(value, 'base64url'), { maxOutputLength: 1 << 20 }).toString('utf8')));
  } catch { throw refused(400, cursorRefused); }
  const displays = viewDisplays(view) ?? [];
  const statuses = viewReads(view, displays).statuses;
  if (doc?.v !== 1 || doc.view !== view || !Array.isArray(doc.lists) || !doc.lists.length ||
      doc.lists.length > pairs.length * statuses.length) throw refused(400, cursorRefused);
  const seen = new Set<string>();
  return doc.lists.map((entry: unknown) => {
    if (!Array.isArray(entry) || (entry.length !== 4 && entry.length !== 6)) throw refused(400, cursorRefused);
    const [profile, project, status, after, createdAt, id] = entry as unknown[];
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    const key = JSON.stringify([profile, project, status]);
    if (!pair || typeof status !== 'string' || !statuses.includes(status) || seen.has(key) ||
        (after !== '' && !matches(after, pfCursor)) || (entry.length === 6 && (!timestamp(createdAt) || !validWorkItem(id)))) {
      throw refused(400, cursorRefused);
    }
    seen.add(key);
    return { pair, status, after: after as string, ...(entry.length === 6 ? { last: [createdAt as string, id as string] as const } : {}) };
  });
}

export async function summaryPage(
  ctx: WorkCtx,
  { pair, status, limit, after, verify, briefs = true }: {
    pair: Scoped; status: string; limit: number; after: string; verify: Verify; briefs?: boolean;
  },
) {
  const { source, at, listTimeoutMs } = ctx;
  const result = await source.queue(at(pair, listTimeoutMs), {
    project: pair.project, summary: !briefs || status !== wistatus.StatusNeedsOwner, status, limit, after,
  });
  verify();
  const raw = decoded(result);
  const items = raw?.items === null && raw.total === 0 ? [] : raw?.items;
  const next = raw?.next_cursor;
  if (Array.isArray(items) && (next === '' || matches(next, pfCursor))) {
    return { items, next };
  }
  return { failure: readFailure(pairName(pair), '读取工单队列', 'queue', pair, listTimeoutMs, result,
    Array.isArray(items) ? '翻页游标（next_cursor）' : '工单列表（items）') };
}

async function readList(
  ctx: WorkCtx, list: List, verify: Verify,
): Promise<{ rows: Buffered[]; end: string; skip?: Place } | { failure: ReadFailure }> {
  const rows: Buffered[] = [];
  let after = list.after;
  let skip = list.last;
  for (let reads = 0; reads < pageReads && rows.length < pageSize; reads++) {
    const page = await summaryPage(ctx, { pair: list.pair, status: list.status, limit: pageSize, after, verify });
    if (page.failure) return { failure: page.failure };
    let listed = projectRows(page.items, value => workRow(value, list.pair)).filter((row): row is ListedRow => row.createdAt !== undefined);
    if (skip) {
      const shown = skip;
      const at = listed.findIndex(row => row.id === shown[1]);
      listed = at >= 0 ? listed.slice(at + 1) : listed.filter(row => precedes(shown, placeOf(row)));
      if (at >= 0 || listed.length) skip = undefined;
    }
    listed.forEach((row, index) => rows.push({ row, from: after, next: page.next, endsPage: index === listed.length - 1 }));
    after = page.next;
    if (!after) break;
  }
  return { rows, end: after, ...(skip ? { skip } : {}) };
}

export async function pagedList(ctx: WorkCtx, lists: readonly List[], verify: Verify) {
  const reads = await mapLimited(lists, pairConcurrency, list => readList(ctx, list, verify));
  const failures = reads.flatMap(read => 'failure' in read ? [read.failure] : []);
  const live = lists.flatMap((list, index) => {
    const read = reads[index];
    return 'failure' in read ? [] : [{ list, ...read }];
  });
  let bound: Place | undefined;
  let blocked = false;
  for (const { list, rows, end } of live) {
    if (!end) continue;
    const place = rows.length ? placeOf(rows[rows.length - 1].row) : list.last;
    if (!place) blocked = true;
    else if (!bound || precedes(place, bound)) bound = place;
  }
  const heads = live.map(() => 0);
  const items: ListedRow[] = [];
  const ids = new Set<string>();
  while (!blocked && items.length < pageSize) {
    let pick = -1;
    for (let index = 0; index < live.length; index++) {
      const row = live[index].rows[heads[index]]?.row;
      if (row && (pick < 0 || precedes(placeOf(row), placeOf(live[pick].rows[heads[pick]].row)))) pick = index;
    }
    if (pick < 0) break;
    const { row } = live[pick].rows[heads[pick]];
    if (bound && precedes(bound, placeOf(row))) break;
    heads[pick]++;
    if (!ids.has(row.id)) {
      ids.add(row.id);
      items.push(row);
    }
  }
  const next = live.flatMap(({ list, rows, end, skip }, index) => {
    const state = advanced(list, rows, heads[index], end, skip);
    return state ? [state] : [];
  });
  return { items, next, failures, read: live.length > 0 };
}
