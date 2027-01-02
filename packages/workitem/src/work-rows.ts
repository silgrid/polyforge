import {
  contextUsage as readContextUsage, object as record,
  noteKinds, validWorkItem,
  type CardRow, type ContextUsage, type NoteKind,
} from '@polyforge/contract';
import { count } from '@polyforge/hub/host';
import { isProject, type Cell, type Pair } from '@polyforge/workspace';
import { type Data } from './service.ts';
import { pfStatus, PfRefusal } from '@polyforge/contract/host';
import { wistatus } from '@polyforge/contract/host';
import { afterDependenciesOf, briefOf, parkedPredecessors, ticketReviewOf } from '@polyforge/contract/host';
import { failure, line, PfError, utf8Prefix } from '@polyforge/kernel';

export const taskId = /^task_[0-9a-f]{16}$/;
export const tokenName = /^[A-Za-z0-9_.-]{1,128}$/;
const timeStamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
export const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const bundleName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const controls = /[\x00-\x1f\x7f-\x9f]/;
export const textControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const commentLimit = 200;
const commentCap = 64 * 1024;
const noteTextCap = 8 * 1024;
const noteStates = new Set(['open', 'handled', 'follow_up', 'dropped']);
export const workOutOfScope = '工单所属项目不属于此工作空间。';
export const workMissing = '未找到此工单。';
export const workUnavailable = '无法读取工单。';
export const taskUnavailable = '无法读取任务。';

export type Target = Readonly<{ profile: string; cwd: string }>;
export type Scoped = Target & Readonly<{ project: string }>;
export type Verify = () => void;
export type Run = unknown;

export const decoded = (result: Run): Data | undefined => result instanceof PfRefusal ? undefined : record(result);
export const declined = (result: Run): result is PfRefusal => result instanceof PfRefusal && result.declined;

export function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && !controls.test(value) && pattern.test(value);
}

export function timestamp(value: unknown): string | undefined {
  return matches(value, timeStamp) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function moment(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && !value.startsWith('0001-') ? value : undefined;
}

export function workComments(value: unknown) {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = entry as Data | undefined;
    const id = line(raw?.id, Infinity);
    const createdAt = moment(raw?.created_at);
    const body = cappedText(raw?.body, commentCap);
    if (!id || !createdAt || body === undefined) return [];
    const replyTo = line(raw?.reply_to, Infinity);
    return [{ id, author: line(raw?.author) ?? '', body, createdAt, ...(replyTo ? { replyTo } : {}) }];
  }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return rows.length ? rows.slice(-commentLimit) : undefined;
}

export function lastStop(events: unknown) {
  const history = Array.isArray(events) ? events as { type: string; created_at: string; payload: Data }[] : [];
  const end = history.findLastIndex(({ type }) => type === 'session_ended');
  if (end < 0) return;
  const { created_at: at, payload } = history[end];
  const holder = history.slice(0, end).findLast(({ type }) => type === 'session_claimed' || type === 'session_attached');
  const machine = line(holder?.payload.machine_id), note = cappedText(payload.note, commentCap);
  return { at, ...(machine ? { machine } : {}), ...(note ? { note } : {}) };
}

export function workNotes(value: unknown) {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = entry as Data | undefined;
    const id = line(raw?.id, Infinity);
    const notedAt = moment(raw?.noted_at);
    const title = line(raw?.title, Infinity);
    if (!id || !notedAt || !title || !noteKinds.includes(raw?.kind as NoteKind) || !noteStates.has(raw?.state as string)) return [];
    const text = (key: string) => cappedText(raw?.[key], noteTextCap) || undefined;
    const round = Number.isSafeInteger(raw?.round) && (raw?.round as number) > 0 ? raw?.round as number : undefined;
    const optional = { body: text('body'), evidence: text('evidence'), step: line(raw?.step, Infinity), round, markReason: text('mark_reason') };
    return [{ id, kind: raw?.kind as string, state: raw?.state as string, title, notedAt,
      ...Object.fromEntries(Object.entries(optional).filter(([, field]) => field !== undefined && field !== '')) }];
  }).sort((a, b) => Date.parse(a.notedAt) - Date.parse(b.notedAt));
  return rows.length ? rows : undefined;
}

export function contextUsage(value: unknown): ContextUsage | undefined {
  const raw = record(value);
  return raw && readContextUsage({ usedTokens: raw.tokens, contextWindow: raw.window, stats: { model: raw.model } });
}

export function writeRefusal(result: Run, verb: string): PfError | undefined {
  if (!declined(result)) return;
  const refusedEarly = result.code ? /^(?:DAEMON|CORE)-4\d\d$/.test(result.code) : result.detail.startsWith(`${verb}: `);
  const message = pfMessage(result);
  return refusedEarly && message ? writeFailure(result, message) : undefined;
}

export function writeFailure(result: PfRefusal, message: string) {
  return failure(pfStatus(result), message, { ...(result.code ? { code: result.code } : {}), ok: false, outcome: result.declined ? 'refused' : 'unknown' });
}

export function pfMessage(result: Run): string | undefined {
  return result instanceof PfRefusal && !result.timedOut ? result.reason() || undefined : undefined;
}

export function cappedText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed() || textControls.test(value)) return;
  return utf8Prefix(value, maxBytes);
}

function slugInProject(value: unknown, project: string): value is string {
  return typeof value === 'string' && value.startsWith(`${project}#`) && /^[0-9]{1,19}$/.test(value.slice(project.length + 1));
}

export function slugProject(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const project = value.slice(0, value.lastIndexOf('#'));
  return isProject(project) && slugInProject(value, project) ? project : undefined;
}

export function workRow(value: unknown, pair: Readonly<{ profile: string; project: string }>) {
  const row = record(value);
  if (!row || row.project !== pair.project) return;
  const id = line(row.id, Infinity);
  const slug = line(row.slug, Infinity);
  const status = line(row.status, Infinity);
  if (!id || !slug || !status) return;
  const bundle = line(row.bundle_name, Infinity);
  const updatedAt = moment(row.updated_at);
  const createdAt = moment(row.created_at);
  const children = count(row.child_count);
  const source = line(row.source, Infinity);
  const attrs = row.attrs as Data | undefined;
  const approval = wistatus.approvalNeeded(source ?? '', attrs);
  const brief = status === wistatus.StatusNeedsOwner && typeof row.content === 'string' ? briefOf(row.content) ?? undefined : undefined;
  const review = (status === wistatus.StatusDraft || status === wistatus.StatusNeedsOwner) && typeof row.content === 'string'
    ? ticketReviewOf(row.content) : null;
  const blockers = waitingFor(row.waiting_for);
  const parked = parkedPredecessors(blockers).slice(0, 20).map(w => w.slug);
  const lanePinned = Boolean(record(row.lane_pin));
  return { id, slug, project: pair.project, profile: pair.profile,
    status, goal: cappedText(row.goal, 16_000) ?? '',
    ...(bundle ? { bundle_name: bundle } : {}), ...(lanePinned ? { lanePinned: true } : {}),
    ...(updatedAt ? { updatedAt } : {}), ...(createdAt ? { createdAt } : {}), ...(children ? { childCount: children } : {}),
    ...(source ? { source } : {}), ...(approval ? { approval: true } : {}),
    ...(brief ? { brief } : {}), ...(review ? { review } : {}),
    ...(row.waiting_on === 'owner' ? { waitsOnOwner: true } : {}), ...(blockers.length ? { blockers } : {}), ...(parked.length ? { blockerParked: parked } : {}) };
}
export type WorkRow = NonNullable<ReturnType<typeof workRow>>;

export function cardWorkRow(value: unknown, pair: Scoped) {
  const item = workRow(value, pair), row = record(value);
  if (!item || !row) return;
  const priority = line(row.priority, 64), waiting = (item.blockers ?? []).map(blocker => blocker.slug);
  const after = item.status === wistatus.StatusNeedsOwner && typeof row.content === 'string' ? afterDependenciesOf(row.content, pair.project) : waiting;
  return { ...item, ...(priority ? { priority: priority as CardRow['priority'] } : {}), waiting, after };
}
export type CardWorkRow = NonNullable<ReturnType<typeof cardWorkRow>>;

export type ListedRow = WorkRow & { createdAt: string };
export type Place = readonly [string, string];
export const placeOf = (row: ListedRow): Place => [row.createdAt, row.id];
export function precedes(a: Place, b: Place): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
}

export function waitingFor(rows: unknown): { slug: string; status: string; via?: string }[] {
  return Array.isArray(rows) ? rows.slice(0, 50).flatMap(entry => {
    const w = entry as Data | undefined;
    const slug = line(w?.slug, Infinity);
    const status = line(w?.status, Infinity);
    const via = line(w?.via, Infinity);
    return slug && status ? [{ slug, status, ...(via ? { via } : {}) }] : [];
  }) : [];
}

export function taskRow(value: unknown, cell: Cell) {
  const row = record(value);
  const spec = record(row?.spec);
  const project = spec?.project;
  if (!row || !matches(row.id, taskId) || !isProject(project) || !cell.projects.includes(project)) return;
  const status = line(row.state, 64);
  if (!status) return;
  const goal = line(spec?.title, 512)?.trim() ?? `任务 ${row.id}`;
  const summary = cappedText(row.report_tail, 4096);
  const model = line(row.candidate, 256);
  const startedAt = moment(row.started_at);
  const endedAt = moment(row.ended_at);
  const wall = typeof row.wall_consumed_ns === 'number' && Number.isFinite(row.wall_consumed_ns) && row.wall_consumed_ns > 0
    ? Math.round(row.wall_consumed_ns / 1e6) : undefined;
  return { id: row.id, project, profile: cell.profile, status, goal, ...(summary ? { summary } : {}),
    ...(model ? { model } : {}), ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}),
    ...(wall ? { wallMs: wall } : {}) };
}

export function projectRows<T extends { id: string }>(values: unknown[], project: (value: unknown) => T | undefined): T[] {
  const rows = new Map<string, T | undefined>();
  for (const value of values) {
    const row = project(value);
    if (row) rows.set(row.id, rows.has(row.id) ? undefined : row);
  }
  return [...rows.values()].filter(row => row !== undefined);
}

export const workRef = (value: string): string | undefined => validWorkItem(value) || slugProject(value) ? value : undefined;
export const pairName = ({ profile, project }: Readonly<{ profile: string; project: string }>) => `${profile}·${project}`;

export function distinctPairs(pairs: readonly Pair[]): Scoped[] {
  const seen = new Map<string, Scoped>();
  for (const { workspace, profile, project } of pairs) {
    const key = `${profile}\n${project}`;
    if (!seen.has(key)) seen.set(key, { profile, project, cwd: workspace });
  }
  return [...seen.values()];
}
