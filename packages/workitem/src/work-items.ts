import { AsyncLocalStorage } from 'node:async_hooks';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { candidateString, contextUsage as readContextUsage, isCandidateParts, object as record,
  emptyLocalCardFacts, deriveCardStatus, deriveWorkItemState, displayStatusReads, sessionLane, workedBySession, workItemDisplayStatuses,
  type Blocker, type CardRow, type CardsTruncated, type CardStatusFacts, type ContextUsage, type LocalCardFacts, type PrepAction, type Service, type SubmitReply, type SubmitStage,
  type WorkItemDisplayStatus } from '@polyforge/contract';
import { count } from '@polyforge/hub/host';
import { cellOutOfScope, cellsOf, isProfile, isProject, mapLimited, noPairs, pairOutOfScope, scopePairs, scopeUnavailable,
  workspaceParam, type Cell, type Pair, type WorkspaceScope } from '@polyforge/workspace';
import { refused, type Data, type ReadAt, type WorkReads } from './service.ts';
import { failureReport, jsonOf, pfStatus, PfRefusal, readFailure, type ReadFailure } from '@polyforge/contract/host';
import { wistatus } from '../../contract/index.ts';
import { afterDependenciesOf, briefOf, parkedPredecessors, queueOrder, releasePlanOf, renderGateSection, ticketReviewOf } from '../../contract/index.ts';
import { asPfError, errorText, failure, line, PfError, utf8Prefix } from '@polyforge/kernel';
import { errorReason, fileAnalysisConfirm, fileCreate, fileReadyExempt, pageWords, worded } from './verbs/file/ops.ts';
import { fileReleaseConfirm } from './verbs/file/release.ts';
import { noWorkspace, submitTicket, type LaneRequires } from './verbs/submit/ops.ts';

type OpContext = Parameters<typeof fileCreate>[0];
type CliContext = { requiresAcceptance: LaneRequires };
type CreateInput = { project: string; goal: string; bundle?: string; content: string };
/** `onReady`: a submit's ticket is ready, so a later refusal is the claim's. `onClosed`: a close's ticket is done, by this close or before it. */
type PrepInput = { wi: string; action: PrepAction; approve?: boolean; onReady?(): void; onClosed?(project: string): void };
export interface WorkSource extends WorkReads {
  /** One Cell's local runs, manual claims, submitted tickets and questions. */
  localCards?(at: ReadAt): Promise<LocalCardFacts> | LocalCardFacts;
  tasks(at: ReadAt): Promise<unknown>;
  task(at: ReadAt, id: string): Promise<unknown>;
  notes(at: ReadAt, ref: string): Promise<unknown>;
  lane(at: ReadAt, name: string): Promise<unknown>;
  runView(item: { id: string; slug: string; project: string; goal?: string; bundle?: string }, profile: string,
    snapshot?: Data, lane?: Data): unknown;
  override(at: ReadAt, input: ReturnType<typeof overrideInput>): Promise<unknown>;
  create(at: ReadAt, input: CreateInput): Promise<unknown>;
  prep(at: ReadAt, input: PrepInput): Promise<unknown>;
  transcript(at: ReadAt, input: { wi: string; step: string; round: bigint; spawn: bigint; after: bigint; limit: number; maxChars: number }): Promise<unknown>;
}

export type WorkInput = { verify: Verify } & (
  | { kind: 'work-items' | 'tasks' | 'cards' | 'watch' | 'run' | 'override' | 'transcript'; query: URLSearchParams; id?: string }
  | { kind: 'work-items' | 'override' | 'prep'; body: Data }
);

const workItemId = /^wi_[A-Za-z0-9]{1,64}$/;
const taskId = /^task_[0-9a-f]{16}$/;
const tokenName = /^[A-Za-z0-9_.-]{1,128}$/;
const timeStamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const bundleName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const textControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const readTimeout = 10_000;
// `pf task list` moves a whole list, and a work-item page still crosses the AIHub's link: on a slow link (about 90 KB/s
// measured) even a modest answer takes seconds. pf's daemon gives up on the AIHub after 60 s (aihubclient's
// http.Client), so these reads wait 65 s: long enough for pf to report its own error (DAEMON-503 … while reading body)
// instead of being cut off first. Every other read keeps readTimeout.
const listTimeout = 65_000;
/**
 * How long a Cell's `pf ops status` read in flight is shared: the page asks several lists and views at once, and each
 * of them reads the Cell's jobs. A request that arrives while a read started within this window runs shares it; a read
 * that settled is never reused, so a job claimed after it shows at the next request (the jobs panel reads once on open).
 */
const jobsShare = 5_000;
/** The work-item statuses of the AIHub (pf-core's wistatus): the unfinished ones first. */
const unfinished = wistatus.Statuses.filter(s => !wistatus.isTerminal(s));
const finished = wistatus.Statuses.filter(s => wistatus.isTerminal(s));
/**
 * The `status` of a work-item list: `active` (the default: every unfinished display status), `all`, or one or more
 * display statuses, comma-separated, each once.
 */
type QueueView = string;
const aihubStatuses: readonly string[] = [...unfinished, ...finished];
const displayStatusValues = workItemDisplayStatuses.map(status => status.value as WorkItemDisplayStatus);
const displayStatusSet = new Set<string>(displayStatusValues);
const terminalDisplayStatuses = new Set<WorkItemDisplayStatus>(['done', 'canceled', 'failed']);
const activeDisplayStatuses = displayStatusValues.filter(status => !terminalDisplayStatuses.has(status));
/** The display statuses a view selects; undefined for an invalid view. `all` selects every display status. */
function viewDisplays(view: string): readonly WorkItemDisplayStatus[] | undefined {
  if (view === 'active') return activeDisplayStatuses;
  if (view === 'all') return displayStatusValues;
  const statuses = view.split(',');
  return statuses.every(status => displayStatusSet.has(status)) && new Set(statuses).size === statuses.length
    ? statuses as WorkItemDisplayStatus[] : undefined;
}
/**
 * The AIHub statuses a view reads, one paged `pf queue` list each (the summary list, or the full list for
 * `needs_owner`), merged into one order (pagedList); `''` is every status.
 */
function viewReads(view: string, displays: readonly WorkItemDisplayStatus[]): { statuses: readonly string[]; all: boolean } {
  if (view === 'all') return { statuses: [''], all: true };
  const wanted = new Set(displays.flatMap(status => displayStatusReads[status]));
  return { statuses: aihubStatuses.filter(status => wanted.has(status)), all: false };
}
/**
 * One page of a work-item list: at most this many rows, the latest by creation first (`pf queue --limit`, the AIHub's
 * created_at DESC, id DESC). Each list a view merges is read this many at a time.
 */
const pageSize = 50;
/** pf pages one list read may take per request while skipping rows an earlier page already showed. */
const pageReads = 3;
/** pf queue's largest --limit: one page of the short lists read whole (the cards' goals). */
const wideLimit = 200;
/** pf's next_cursor (base64url; never a leading dash, so it cannot read as a flag) and this host's own. */
const pfCursor = /^[A-Za-z0-9_][A-Za-z0-9_=-]{0,511}$/;
const listCursor = /^[A-Za-z0-9_-]{1,16384}$/;
const cursorRefused = '翻页位置无效，请刷新列表。';
const writeTimeout = 60_000;
const bodyCap = 256 * 1024;
const contentCap = 128 * 1024;
// The comments a detail carries: the latest this many, each body at most this long.
const commentLimit = 200;
const commentCap = 64 * 1024;
// The run notes a detail carries: AIHub keeps at most 200 per work item; each text at most this long.
const noteTextCap = 8 * 1024;
const noteKinds = new Set(['decision', 'question', 'notice', 'out_of_scope', 'risk']);
const noteStates = new Set(['open', 'handled', 'follow_up', 'dropped']);
const notesUnavailable = '无法读取此工单的运行记录';
const eventLimit = 40;
const watchedJobs = 16;
const pairConcurrency = 4;
// internal/common/protocol/transcript.go and pf watch --transcript's flag ranges.
const transcriptMaxLimit = 1000;
const transcriptMaxSelector = 2 ** 31;
const transcriptMaxAfter = 2n ** 62n;
const transcriptFieldCap = 256 * 1024;
const workOutOfScope = '工单所属项目不属于此工作空间。';
const workMissing = '未找到此工单。';
const workUnavailable = '无法读取工单。';
const taskUnavailable = '无法读取任务。';
const jobsUnavailable = '无法读取运行工单。';
const watchUnavailable = '无法读取工单运行状态。';
const dispatchUnavailable = '无法读取派发设置。';
const overrideUnknown = '无法确认派发设置是否已保存，请刷新核对。';
const createUnknown = '无法确认工单是否已创建，请刷新核对，勿重复提交。';
const transcriptUnavailable = '无法读取步骤记录。';
const transcriptNoCapsule = '本机无此工单的步骤记录';

/** Where one pf call runs: its Cell, named by --profile, in a workspace directory of that Cell. */
type Target = Readonly<{ profile: string; cwd: string }>;
/** One (Cell, project) to read, with the directory its pf calls run in. */
type Scoped = Target & Readonly<{ project: string }>;
type Verify = () => void;
/** One pf call's outcome here: the answer's JSON, or pf's refusal. */
type Run = unknown;
/** Which steps a transcript page reads; absent values are not sent. */
type TranscriptSelection = { step?: string; round?: string; spawn?: string; after?: string; limit?: string };
/** One override write: exactly one action. */
type OverrideAction = { skip: true } | { unskip: true } | { clearModels: true } | { models: string };

function decoded(result: Run): Data | undefined {
  return result instanceof PfRefusal ? undefined : record(result);
}

/** pf refused (nothing was written, for a write). */
function declined(result: Run): result is PfRefusal {
  return result instanceof PfRefusal && result.declined;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && !controls.test(value) && pattern.test(value);
}

function timestamp(value: unknown): string | undefined {
  return matches(value, timeStamp) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

// Go marshals an unset time.Time as year 1; the AIHub's typed rows need no format re-check beyond that.
export function moment(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && !value.startsWith('0001-') ? value : undefined;
}

/**
 * A work item's comments as `pf file show` carries the AIHub's thread (api.Comment: id, author, body, reply_to,
 * created_at), in time order: the latest `commentLimit`, each body capped. One the page cannot show — no id or time, a
 * body that is no text — is left out; none at all is undefined.
 */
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

/**
 * A work item's run notes as `pf file note list <wi>` carries them (api.RunNote), oldest first: what the page shows of
 * each — its kind and state, the agent's text, where it was noted and the wrap's mark. One the
 * page cannot show (no id or time, an unknown kind or state, a title that is no text) is left out; none is undefined.
 */
export function workNotes(value: unknown) {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = entry as Data | undefined;
    const id = line(raw?.id, Infinity);
    const notedAt = moment(raw?.noted_at);
    const title = line(raw?.title, Infinity);
    if (!id || !notedAt || !title || !noteKinds.has(raw?.kind as string) || !noteStates.has(raw?.state as string)) return [];
    const text = (key: string) => cappedText(raw?.[key], noteTextCap) || undefined;
    const round = Number.isSafeInteger(raw?.round) && (raw?.round as number) > 0 ? raw?.round as number : undefined;
    const optional = { body: text('body'), evidence: text('evidence'), step: line(raw?.step, Infinity), round, markReason: text('mark_reason') };
    return [{ id, kind: raw?.kind as string, state: raw?.state as string, title, notedAt,
      ...Object.fromEntries(Object.entries(optional).filter(([, field]) => field !== undefined && field !== '')) }];
  }).sort((a, b) => Date.parse(a.notedAt) - Date.parse(b.notedAt));
  return rows.length ? rows : undefined;
}

/**
 * pf's protocol.ContextUsage ({tokens, window, percent, model, as_of}) in the page's one shape of context use
 * (@polyforge/contract ContextUsage): the count, the window and the model. The percent follows from the two; the
 * timestamp is not shown. An unknown value stays absent.
 */
function contextUsage(value: unknown): ContextUsage | undefined {
  const raw = record(value);
  return raw && readContextUsage({ usedTokens: raw.tokens, contextWindow: raw.window, stats: { model: raw.model } });
}

/** A write pf refused before anything was written (a typed 4xx refusal or the op's own check), as the route answers it. */
function writeRefusal(result: Run, verb: string): PfError | undefined {
  if (!declined(result)) return;
  const refusedEarly = result.code ? /^(?:DAEMON|CORE)-4\d\d$/.test(result.code) : result.detail.startsWith(`${verb}: `);
  const message = pfMessage(result);
  return refusedEarly && message ? writeFailure(result, message) : undefined;
}

function writeFailure(result: PfRefusal, message: string) {
  return failure(pfStatus(result), message, { ...(result.code ? { code: result.code } : {}), ok: false, outcome: result.declined ? 'refused' : 'unknown' });
}

/** pf's own refusal wording, one line, for a call the owner must be able to act on: pf answered a refusal (no time-out). */
function pfMessage(result: Run): string | undefined {
  return result instanceof PfRefusal && !result.timedOut ? result.reason() || undefined : undefined;
}

/** A well-formed text cut to at most `maxBytes` of UTF-8 on a code point boundary. */
export function cappedText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed() || textControls.test(value)) return;
  return utf8Prefix(value, maxBytes);
}

function slugInProject(value: unknown, project: string): value is string {
  return typeof value === 'string' && value.startsWith(`${project}#`) && /^[0-9]{1,19}$/.test(value.slice(project.length + 1));
}

/** The project a work-item slug ("<project>#<seq>") names. */
export function slugProject(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const project = value.slice(0, value.lastIndexOf('#'));
  return isProject(project) && slugInProject(value, project) ? project : undefined;
}

export function workRow(value: unknown, pair: Readonly<{ profile: string; project: string }>) {
  const row = record(value);
  if (!row || row.project !== pair.project) return;
  // The AIHub's typed rows carry their id, slug and status; only the text itself is checked, no shapes re-validated.
  const id = line(row.id, Infinity);
  const slug = line(row.slug, Infinity);
  const status = line(row.status, Infinity);
  if (!id || !slug || !status) return;
  const bundle = line(row.bundle_name, Infinity);
  const updatedAt = moment(row.updated_at);
  const createdAt = moment(row.created_at);
  // A summary row's child_count: a work item with children is an epic (a needs_owner full-list row sends none). An
  // AIHub before the field sends none.
  const children = count(row.child_count);
  // Who started it (human, ai, schedule:<name>); an AIHub before the field sends none.
  const source = line(row.source, Infinity);
  // a confirm the AIHub refuses without a maintainer's approval: the one rule pf and the station apply
  const attrs = row.attrs as Data | undefined;
  const approval = wistatus.approvalNeeded(source ?? '', attrs);
  // a milestone's version ticket: its confirmation is a maintainer's release confirmation
  const version = line((attrs?.release as Data | undefined)?.milestone, Infinity);
  // the three plain-language lines only on a ticket waiting on a person; the content itself never rides a list row
  const brief = status === wistatus.StatusNeedsOwner && typeof row.content === 'string' ? briefOf(row.content) ?? undefined : undefined;
  // the plan review, off any row that carries the body: a draft's detail, or a ticket waiting on a person
  const review = (status === wistatus.StatusDraft || status === wistatus.StatusNeedsOwner) && typeof row.content === 'string'
    ? ticketReviewOf(row.content) : null;
  // 「前置被搁置」: a dependency blocker parked for a person (the work item waits on it, nothing runs it meanwhile)
  const blockers = waitingFor(row.waiting_for);
  const parked = parkedPredecessors(blockers).slice(0, 20).map(w => w.slug);
  return { id, slug, project: pair.project, profile: pair.profile,
    status, goal: cappedText(row.goal, 16_000) ?? '', ...(bundle ? { bundle_name: bundle } : {}),
    ...(updatedAt ? { updatedAt } : {}), ...(createdAt ? { createdAt } : {}), ...(children ? { childCount: children } : {}),
    ...(source ? { source } : {}), ...(approval ? { approval: true } : {}), ...(version ? { version } : {}),
    ...(brief ? { brief } : {}), ...(review ? { review } : {}),
    ...(row.waiting_on === 'owner' ? { waitsOnOwner: true } : {}), ...(blockers.length ? { blockers } : {}), ...(parked.length ? { blockerParked: parked } : {}) };
}
type WorkRow = NonNullable<ReturnType<typeof workRow>>;

/** A row the cards read: also its priority, the unfinished tickets it waits for and the slugs it shows after. */
function cardWorkRow(value: unknown, pair: Scoped) {
  const item = workRow(value, pair), row = record(value);
  if (!item || !row) return;
  const priority = line(row.priority, 64), waiting = (item.blockers ?? []).map(blocker => blocker.slug);
  // The AIHub names the blockers of a ready ticket only: one waiting on a person has them in its body.
  const after = item.status === wistatus.StatusNeedsOwner && typeof row.content === 'string' ? afterDependenciesOf(row.content, pair.project) : waiting;
  return { ...item, ...(priority ? { priority: priority as CardRow['priority'] } : {}), waiting, after };
}
type CardWorkRow = NonNullable<ReturnType<typeof cardWorkRow>>;

/** A row of a paged list: its creation time is its place in the AIHub's order. */
type ListedRow = WorkRow & { createdAt: string };
/** A list row's place: [created_at, id]. */
export type Place = readonly [string, string];
const placeOf = (row: ListedRow): Place => [row.createdAt, row.id];
/** Whether a lists before b: the AIHub's created_at DESC, id DESC, both compared as strings. */
export function precedes(a: Place, b: Place): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
}

/** A row's `waiting_for` as parsed: at most 50 blockers, each {slug, status, via?} with both slug and status usable. */
export function waitingFor(rows: unknown): { slug: string; status: string; via?: string }[] {
  return Array.isArray(rows) ? rows.slice(0, 50).flatMap(entry => {
    const w = entry as Data | undefined;
    const slug = line(w?.slug, Infinity);
    const status = line(w?.status, Infinity);
    const via = line(w?.via, Infinity);
    return slug && status ? [{ slug, status, ...(via ? { via } : {}) }] : [];
  }) : [];
}

/**
 * One list a paged view merges: a (Cell, project)'s work items in one status ('' every status), read from pf's cursor
 * `after` ('' its start) past the row `last` an earlier page showed.
 */
type List = Readonly<{ pair: Scoped; status: string; after: string; last?: Place }>;
/** A row in hand: the pf cursor its page was read from, that page's next cursor, and whether it is the page's last row. */
type Buffered = Readonly<{ row: ListedRow; from: string; next: string; endsPage: boolean }>;

/**
 * Where a list stands once a page showed `shown` of its rows in hand: undefined when it is read to its end. `skip`: the
 * row shown last that the pages read did not pass yet (they held only rows before it).
 */
function advanced(list: List, rows: readonly Buffered[], shown: number, end: string, skip: Place | undefined): List | undefined {
  const { pair, status } = list;
  if (!shown) return rows.length ? list : end ? { pair, status, after: end, ...(skip ? { last: skip } : {}) } : undefined;
  const last = rows[shown - 1];
  if (!last.endsPage) return { pair, status, after: last.from, last: placeOf(last.row) };
  return last.next ? { pair, status, after: last.next } : undefined;
}

/**
 * The host's list cursor: the view and each list not yet read to its end, as deflated base64url JSON (the global view
 * may hold many lists; the query must stay well under Node's 16 KiB of request head).
 */
function encodeCursor(view: QueueView, lists: readonly List[]): string {
  return deflateRawSync(JSON.stringify({ v: 1, view, lists: lists.map(({ pair, status, after, last }) =>
    [pair.profile, pair.project, status, after, ...(last ?? [])]) })).toString('base64url');
}

/** A cursor this host issued for `view`, every list of it within `pairs`; anything else is refused. */
function decodeCursor(value: string, view: QueueView, pairs: readonly Scoped[]): List[] {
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
        (after !== '' && !matches(after, pfCursor)) || (entry.length === 6 && (!timestamp(createdAt) || !matches(id, workItemId)))) {
      throw refused(400, cursorRefused);
    }
    seen.add(key);
    return { pair, status, after: after as string, ...(entry.length === 6 ? { last: [createdAt as string, id as string] as const } : {}) };
  });
}

/** A task of one of the Cell's projects in scope; a task of any other project is dropped. */
function taskRow(value: unknown, cell: Cell) {
  const row = record(value);
  const spec = record(row?.spec);
  const project = spec?.project;
  if (!row || !matches(row.id, taskId) || !isProject(project) || !cell.projects.includes(project)) return;
  const status = line(row.state, 64);
  if (!status) return;
  const analysisOf = spec?.analysis_of;
  const goal = line(spec?.title, 512)?.trim() ?? (matches(analysisOf, workItemId) ? `分析 ${analysisOf}` : `任务 ${row.id}`);
  const summary = cappedText(row.report_tail, 4096);
  const model = line(row.candidate, 256);
  const startedAt = moment(row.started_at);
  const endedAt = moment(row.ended_at);
  const wall = typeof row.wall_consumed_ns === 'number' && Number.isFinite(row.wall_consumed_ns) && row.wall_consumed_ns > 0
    ? Math.round(row.wall_consumed_ns / 1e6) : undefined;
  return { id: row.id, project, profile: cell.profile, status, goal, ...(summary ? { summary } : {}),
    ...(model ? { model } : {}), ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}),
    ...(wall ? { wallMs: wall } : {}), ...(matches(analysisOf, workItemId) ? { analysisOf } : {}) };
}

function projectRows<T extends { id: string }>(values: unknown[], project: (value: unknown) => T | undefined): T[] {
  const rows = new Map<string, T | undefined>();
  for (const value of values) {
    const row = project(value);
    if (row) rows.set(row.id, rows.has(row.id) ? undefined : row);
  }
  return [...rows.values()].filter(row => row !== undefined);
}

function watchedExecution(raw: Data | undefined, id: string, slug: string) {
  if (raw?.known !== true || raw.work_item !== id || raw.slug !== slug || raw.lock_only === true) return;
  const execution = record(raw.execution);
  const workflowStatus = line(execution?.workflow_status, 64);
  if (!execution || !workflowStatus) return;
  return { execution, workflowStatus };
}

/** The running-job face of one watch snapshot: where it is. */
export function jobState(raw: Data | undefined, id: string, slug: string) {
  const watched = watchedExecution(raw, id, slug);
  if (!watched) return;
  const currentStep = line(watched.execution.current_step);
  const context = contextUsage(record(raw?.progress)?.context);
  return { ...(currentStep ? { currentStep } : {}), ...(context ? { context } : {}) };
}

const byCodeUnit = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function watchStatus(raw: Data | undefined, item: NonNullable<ReturnType<typeof workRow>>) {
  const watched = watchedExecution(raw, item.id, item.slug);
  if (!raw || !watched) return;
  const { execution, workflowStatus } = watched;
  const rawSteps = record(execution.steps);
  if (execution.steps !== undefined && !rawSteps) return;
  const steps = Object.entries(rawSteps ?? {}).flatMap(([name, entry]) => {
    if (!line(name)) return [];
    const row = record(entry);
    const status = line(row?.status, 64);
    const startedAt = timestamp(row?.started_at);
    return status ? [{ name, status, ...(startedAt ? { startedAt } : {}) }] : [];
  // By start, unstarted last ('~' after every digit: compared by code unit, not by locale, which sorts it first).
  }).sort((a, b) => byCodeUnit(a.startedAt ?? '~', b.startedAt ?? '~') || a.name.localeCompare(b.name)).slice(0, 200);
  const currentStep = line(execution.current_step);
  const updatedAt = timestamp(execution.updated_at);
  const rawEvents = Array.isArray(raw.events) ? raw.events.slice(-eventLimit).flatMap(value => {
    const event = record(value);
    return event ? [event] : [];
  }) : [];
  const events = rawEvents.flatMap(event => {
    const at = timestamp(event.at);
    if (!at || !matches(event.kind, tokenName)) return [];
    const step = line(record(event.body)?.step);
    return [{ at, kind: event.kind, ...(step ? { step } : {}) }];
  });
  const declared = Array.isArray(execution.declared_steps) ? execution.declared_steps.slice(0, 200).flatMap(value => {
    const step = record(value);
    const id = line(step?.id);
    return id ? [{ id, skippable: step?.skippable === true }] : [];
  }) : [];
  const context = contextUsage(record(raw.progress)?.context);
  return { wi: item.id, slug: item.slug, profile: item.profile, workflowStatus, steps, events,
    declared_steps: declared.length ? declared : null, ...(currentStep ? { currentStep } : {}),
    ...(updatedAt ? { updatedAt } : {}), ...(context ? { context } : {}) };
}

/**
 * Why a well-formed `pf watch <wi> --once` answer carries no steps to show, in the owner's words: the daemon holds no job
 * or capsule of the work item (`known: false`; the AIHub status says why), it was claimed but its driver wrote no step
 * yet, or the machine running it did not answer (a lock-only relay). undefined for an answer of another
 * shape: the caller reports that as a failure.
 */
export function watchNote(raw: Data | undefined, item: WorkRow): string | undefined {
  if (raw?.work_item !== item.id || typeof raw.known !== 'boolean') return;
  if (raw.lock_only === true) {
    const code = line(raw.progress_error, 64);
    return `执行此工单的机器暂时没有回应${code ? `（${code}）` : ''}，本机看不到它的执行步骤，请稍后刷新。`;
  }
  if (raw.known) return raw.execution === undefined ? '工单已开始执行，还没有步骤记录。' : undefined;
  if (raw.queued === true) return '工单已提交到本机，等待开始执行。';
  if (!item.bundle_name) return '登记工单只作记录，不会执行，没有执行步骤。';
  if (workedBySession(item.bundle_name)) return '这张票由主会话做，没有执行步骤。';
  switch (line(raw.hub_status, 64) ?? item.status) {
    case 'draft': case 'needs_owner': case 'ready': return '还没有开始执行。';
    case 'running': case 'paused': case 'parked': case 'wrapping': return '此工单由其他机器执行，本机看不到它的执行步骤。';
    case 'canceled': return '工单已取消，本机没有它的执行记录。';
    case 'done': case 'failed': return '本机没有此工单的执行记录：它在其他机器上执行，或本机的记录已清理。';
    default: return '本机没有此工单的执行记录。';
  }
}

/** pf's refusals of a watch that mean the steps are on a machine this one cannot read them from (progresslookup.go). */
export const watchElsewhere = new Map([
  ['CORE-410', '执行此工单的机器已从 AIHub 注销，看不到它的执行步骤'],
  ['CORE-501', '执行此工单的机器不支持跨机查看，本机看不到它的执行步骤'],
]);

function overrideRow(value: unknown) {
  const row = record(value);
  const id = row?.id;
  if (!row || !matches(id, stepId)) return;
  const chain = (list: unknown) => Array.isArray(list) && list.length <= 16 && list.every(item => line(item)) ? list as string[] : undefined;
  const status = line(row.status, 64);
  const models = chain(row.models);
  const effective = chain(row.effective);
  const source = line(row.source, 256);
  const reason = line(row.model_override_reason, 1024);
  return { id, skippable: row.skippable === true, canOverrideModels: row.can_override_models === true,
    ...(status ? { status } : {}), ...(models ? { models } : {}), ...(typeof row.skip === 'boolean' ? { skip: row.skip } : {}),
    ...(effective ? { effective } : {}), ...(source ? { source } : {}),
    ...(reason ? { modelOverrideReason: reason } : {}), ...(row.pending === true ? { pending: true } : {}) };
}

/** The owner's per-step change as a pf override: one action, every value pinned to the grammar. */
function overrideChange(input: Data): { step: string; action: OverrideAction } {
  const { step, action, models } = input;
  if (!matches(step, stepId)) throw refused(400, '步骤名称无效。');
  if (action === 'clear-models' || action === 'skip' || action === 'unskip') {
    if (models !== undefined) throw refused(400, '派发设置参数无效。');
    return { step, action: action === 'clear-models' ? { clearModels: true } : action === 'skip' ? { skip: true } : { unskip: true } };
  }
  if (action !== 'models' || !Array.isArray(models) || models.length < 1 || models.length > 8) throw refused(400, '派发设置参数无效。');
  const chain = models.map(value => {
    if (!isCandidateParts(value)) throw refused(400, '模型候选无效，请检查 Harness、模型与 Effort。');
    return candidateString(value);
  });
  if (new Set(chain).size !== chain.length) throw refused(400, '模型候选重复。');
  return { step, action: { models: chain.join(',') } };
}

/** The login check once pf ran a write: a session that ended meanwhile cannot tell whether pf wrote. */
function verifyWritten(verify: Verify) {
  try { verify(); } catch (error) {
    if (!(error instanceof PfError)) throw error;
    throw failure(error.httpStatus, error.detail, { ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: 'unknown' });
  }
}

/** The override op's input: the view of `wi`, or one step's change. */
function overrideInput(wi: string, change?: { step: string; action: OverrideAction }) {
  const a = change?.action;
  return { wi, step: change?.step ?? '', models: a && 'models' in a ? a.models : '', clearModels: !!a && 'clearModels' in a,
    skip: !!a && 'skip' in a, unskip: !!a && 'unskip' in a, param: '', clearParam: '', by: '' };
}

/**
 * `pf file create` in process: placed in the routed Cell's mapping, filed, and moved to ready when its lane requires no
 * acceptance. Answers the created work item's JSON.
 */
export async function createWork(ctx: OpContext, cli: CliContext, input: CreateInput) {
  const { project, goal, bundle, content } = input;
  const created = jsonOf(await fileCreate(ctx, { req: { project, goal, content, ...(bundle ? { bundle_name: bundle } : {}) } }));
  const written = record(created);
  if (bundle && typeof written?.id === 'string' && written.id) {
    await fileReadyExempt(ctx, { ref: written.id, status: typeof written.status === 'string' ? written.status : undefined,
      requiresAcceptance: () => cli.requiresAcceptance(project, bundle, null) });
  }
  return created;
}

/** A person's decision on a ticket: `submit` confirms and submits it; `confirm` readies it, or a version ticket's release. */
export async function prepareWork(ctx: OpContext, cli: CliContext, { wi, action, approve, onReady, onClosed }: PrepInput) {
  if (action === 'submit') {
    const { raw } = await submitTicket(ctx, { wi, approve, onReady, laneRequires: (...lane) => cli.requiresAcceptance(...lane) });
    return jsonOf(raw);
  }
  if (action === 'close') return onClosed?.(await closeChecked(ctx, wi));
  if (!releasePlanOf((await ctx.hub.getWorkItem(wi)).attrs).plan) return fileAnalysisConfirm(ctx, { ref: wi, approve });
  const r = await fileReleaseConfirm(ctx, { ref: wi, now: Date.now() });
  if (r.raw !== null) return r.raw;
  throw new PfError('CORE-409', r.check.result.pass
    ? `版本票在 ${r.check.ticket.status}，不在等你确认：发版门禁交给维护者之后才能确认`
    : `发版门禁没有通过，什么都没有改：\n${renderGateSection(r.check.result, new Date().toISOString())}`);
}

/**
 * Closes a ticket that reads as `awaiting_check` as done; the AIHub decides who may. One without a workflow that is
 * done already answers as closed: the first close's answer may have been lost. The AIHub's close itself refuses a ticket
 * with a workflow, a session or open children and one that ended; it does not look at `waiting_on`, so a mark cleared
 * between the read and the close does not stop it. Answers the ticket's project.
 */
async function closeChecked({ hub }: OpContext, wi: string) {
  const changed = '这张票已经变了，不再等你核对，没有关；刷新后再看';
  const { project, status, bundle_name, waiting_on } = await hub.getWorkItem(wi);
  if (status === wistatus.StatusDone && !bundle_name) return project;
  if (status !== wistatus.StatusReady || bundle_name || waiting_on !== 'owner') {
    throw worded(new PfError('CORE-409', 'the ticket does not wait for its owner\'s check'),
      workedBySession(bundle_name) ? '这张票由主会话做，由会话收尾，不能在这里关' : bundle_name ? '这张票带着工作流，由工作流收尾，不能在这里关' : changed);
  }
  try { await hub.wrapWorkItem(wi, { note: '所有者核对通过' }); } catch (error) {
    const refusal = asPfError(error);
    if (refusal?.code === 'AUTH-403') throw worded(refusal, '只有工单的报告人、项目维护者或管理员能关这张票，请他们来点');
    if (refusal?.code === 'CORE-410') throw worded(refusal, '这张票已经结束了，刷新后再看');
    if (refusal?.code !== 'CORE-409') throw error;
    throw worded(refusal, errorReason(refusal) === 'OPEN_CHILDREN' ? '这张票还有没结束的子票，子票都结束后才能关' : changed);
  }
  return project;
}

/** A work item's name in a request path: its wi_ ID or its slug; undefined for anything else. */
function workRef(value: string): string | undefined {
  return matches(value, workItemId) || slugProject(value) ? value : undefined;
}

function pairName({ profile, project }: Readonly<{ profile: string; project: string }>): string {
  return `${profile}·${project}`;
}

/**
 * One work item looked up by findWork: found in scope (`item`, `value` pf's record), `foreign` (its project lies outside
 * the scope), `unavailable` (pf did not answer usably, `failure` why), or none of these: no such work item.
 */
type Found = { item: WorkRow; value: Data; foreign?: never; unavailable?: never; failure?: never }
  | { foreign: true; item?: never; value?: never; unavailable?: never; failure?: never }
  | { unavailable: true; failure: ReadFailure; item?: never; value?: never; foreign?: never }
  | { item?: never; value?: never; foreign?: never; unavailable?: never; failure?: never };

/** The (Cell, project) pairs once each: one workspace of a pair is enough to run its pf calls in. */
function distinctPairs(pairs: readonly Pair[]): Scoped[] {
  const seen = new Map<string, Scoped>();
  for (const { workspace, profile, project } of pairs) {
    const key = `${profile}\n${project}`;
    if (!seen.has(key)) seen.set(key, { profile, project, cwd: workspace });
  }
  return [...seen.values()];
}

function selectorParam(value: string | null, max: number): string | undefined {
  if (value === null) return;
  if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > max) throw refused(400, '步骤记录的选择参数越界。');
  return value;
}

/** A transcript text field: well-formed, capped by bytes on a code point boundary. */
function transcriptText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed()) return;
  return utf8Prefix(value, transcriptFieldCap);
}

/** One `pf watch <wi> --transcript --json` answer, its fields kept by name and checked by shape. */
function transcriptPage(raw: Data | undefined, wi: string) {
  const selection = record(raw?.selection);
  const total = count(raw?.total);
  const after = count(raw?.after);
  const nextAfter = count(raw?.next_after);
  if (!raw || raw.work_item !== wi || !Array.isArray(raw.dispatches) || !Array.isArray(raw.entries) || !selection ||
      !Array.isArray(selection.spawns) || total === undefined || after === undefined || nextAfter === undefined ||
      typeof raw.more !== 'boolean') return;
  const dispatches = raw.dispatches.slice(0, 10_000).flatMap(value => {
    const row = record(value);
    const spawn = count(row?.spawn);
    const step = line(row?.step);
    const harness = line(row?.harness, 64);
    if (!row || !spawn || !step || !harness) return [];
    const round = count(row.round);
    const startedAt = line(row.started_at, 64);
    return [{ spawn, step, harness, ...(round ? { round } : {}), ...(row.resume === true ? { resume: true } : {}),
      ...(startedAt ? { started_at: startedAt } : {}), ...(row.running === true ? { running: true } : {}),
      ...(row.missing === true ? { missing: true } : {}) }];
  });
  const entries = raw.entries.slice(0, transcriptMaxLimit).flatMap(value => {
    const row = record(value);
    const seq = count(row?.seq);
    const spawn = count(row?.spawn);
    const role = line(row?.role, 32);
    const kind = line(row?.kind, 32);
    if (!row || !seq || !spawn || !role || !kind) return [];
    const at = line(row.at, 64);
    const text = transcriptText(row.text);
    const input = transcriptText(row.input);
    const tool = line(row.tool);
    const toolCallId = line(row.tool_call_id);
    const fullChars = count(row.full_chars);
    return [{ seq, spawn, role, kind, ...(at ? { at } : {}), ...(text !== undefined ? { text } : {}),
      ...(tool ? { tool } : {}), ...(toolCallId ? { tool_call_id: toolCallId } : {}), ...(input !== undefined ? { input } : {}),
      ...(row.is_error === true ? { is_error: true } : {}), ...(row.truncated === true ? { truncated: true } : {}),
      ...(fullChars ? { full_chars: fullChars } : {}) }];
  });
  const step = line(selection.step);
  const round = count(selection.round);
  const spawn = count(selection.spawn);
  const slug = line(raw.slug);
  return { work_item: wi, ...(slug ? { slug } : {}), dispatches,
    selection: { ...(step ? { step } : {}), ...(round ? { round } : {}), ...(spawn ? { spawn } : {}),
      spawns: selection.spawns.flatMap(value => count(value) ? [value as number] : []) },
    entries, total, after, next_after: nextAfter, more: raw.more };
}

/**
 * The work-item API over the request's workspace scope. Lists merge every
 * (Cell, project) pair of the scope (or the one the query names); a single
 * item names its Cell and is refused when its project lies outside the scope.
 */
export function createWorkItemsService(source: WorkSource, scope: WorkspaceScope,
  /**
   * `listTimeoutMs`: the time limit of the queue and task-list reads (listTimeout); `jobsShareMs`: how long a Cell's ops
   * status read in flight is shared (jobsShare; 0 = never). Tests change them.
   */
  { listTimeoutMs = listTimeout, jobsShareMs = jobsShare }: { listTimeoutMs?: number; jobsShareMs?: number } = {}): Service<WorkInput, Data> {
  const overriding = new Set<string>();
  /** The Cells with a file create in flight: one at a time per Cell. */
  const creating = new Set<string>();
  /** Read cancellation drops queued work; a write already admitted must run to completion. */
  const reading = new AsyncLocalStorage<AbortSignal>();

  const at = ({ profile, cwd }: Target, timeoutMs = readTimeout): ReadAt => ({ profile, cwd, timeoutMs, signal: reading.getStore() });
  const watch = (target: Target, wi: string) => source.watch(at(target), wi);

  /**
   * One page of a pair's list: its rows in one status ('' every status), from pf's cursor `after` ('' the start), and
   * the cursor of the page after it ('' none). Every status reads the summary list except `needs_owner`, whose rows
   * read the full list for the brief lines. A pf or an AIHub that predates the summary list fails the read; it is
   * never read whole instead.
   */
  async function summaryPage(pair: Scoped, status: string, limit: number, after: string, verify: Verify, briefs = true) {
    const result = await source.queue(at(pair, listTimeoutMs), {
      project: pair.project, summary: !briefs || status !== wistatus.StatusNeedsOwner, status, limit, after,
    });
    verify();
    const raw = decoded(result);
    // Hub's Go slice can be null for an empty result, accompanied by total 0.
    const items = raw?.items === null && raw.total === 0 ? [] : raw?.items;
    const next = raw?.next_cursor;
    if (Array.isArray(items) && (next === '' || matches(next, pfCursor))) {
      return { items, next };
    }
    return { failure: readFailure(pairName(pair), '读取工单队列', 'queue', pair, listTimeoutMs, result,
      Array.isArray(items) ? '翻页游标（next_cursor）' : '工单列表（items）') };
  }

  /**
   * A list's next rows not yet shown: pf pages from its cursor (past the row an earlier page showed last) until
   * `pageSize` rows are in hand, the list ends or `pageReads` pages were read. `end` is the cursor after the last page
   * read, '' at the list's end.
   */
  async function readList(list: List, verify: Verify): Promise<{ rows: Buffered[]; end: string; skip?: Place } | { failure: ReadFailure }> {
    const rows: Buffered[] = [];
    let after = list.after;
    let skip = list.last;
    for (let reads = 0; reads < pageReads && rows.length < pageSize; reads++) {
      const page = await summaryPage(list.pair, list.status, pageSize, after, verify);
      if (page.failure) return { failure: page.failure };
      let listed = projectRows(page.items, value => workRow(value, list.pair)).filter((row): row is ListedRow => row.createdAt !== undefined);
      if (skip) {
        // The rows up to the last one shown: by its position in pf's page, or by the order itself once it left the
        // list. Rows that entered the list before it can push it past this page: then the skip goes on to the next.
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

  /**
   * One page of a paged view: every list read past its cursor, merged in the AIHub's order. A list with more pages bounds
   * the page at its last row in hand (its unread rows all come after it), so the rows shown are in their final order.
   * `next`: the lists not yet read to their end, each from where this page stopped; a list whose read failed is dropped
   * and named in `failures`.
   */
  async function pagedList(lists: readonly List[], verify: Verify) {
    const reads = await mapLimited(lists, pairConcurrency, list => readList(list, verify));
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
    // Each list shows a prefix of its own rows; the order only interleaves them.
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
      // A work item that changed status between two reads lists once.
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

  /**
   * One work item read through its Cell by its wi_ ID or its slug (pf file show takes either); foreign when its project
   * lies outside the Cell's projects in scope.
   */
  async function findWork(cell: Cell, ref: string, verify: Verify): Promise<Found> {
    const result = await source.show(at(cell), ref);
    verify();
    if (declined(result) && result.code === 'CORE-404') return {};
    const value = decoded(result);
    // `failure`: why it could not be read, for a reader that reports it (the watch).
    const unreadable = (shape: string) => ({ unavailable: true as const,
      failure: readFailure(cell.profile, '读取工单', 'file show', cell, readTimeout, result, shape) });
    if (!value || (value.id !== ref && value.slug !== ref)) return unreadable('此工单的记录（id 或 slug）');
    const project = value.project;
    if (!isProject(project) || !cell.projects.includes(project)) return { foreign: true };
    const item = workRow(value, { profile: cell.profile, project });
    if (!item) return unreadable('可读的工单记录（id、slug 与 status）');
    return { item, value };
  }

  /**
   * One work item's execution as `pf watch <wi> --once` reports it, its project checked first (findWork): `{ status }`
   * with its steps; `{ status: null, note }` when there are none to show here and why (watchNote, a machine the steps
   * cannot be read from); `{ status: null, error, reason, detail }` when pf could not be read, with pf's own cause.
   */
  async function watchRead(cell: Cell, wi: string, verify: Verify) {
    const found = await findWork(cell, wi, verify);
    if (found.foreign) throw failure(403, workOutOfScope);
    const failed = (failure: ReadFailure) => ({ status: null, error: watchUnavailable, ...failureReport([failure], watchUnavailable) });
    if (!found.item) {
      if (found.failure) return failed(found.failure);
      throw failure(404, workMissing);
    }
    const { item } = found;
    const result = await watch(cell, item.id);
    verify();
    const raw = decoded(result);
    const status = watchStatus(raw, item);
    if (status) return { status };
    // CORE-410 / CORE-501 are server-class codes: pf answers them as its refusal of a watch it cannot relay
    const note = watchNote(raw, item) ?? (result instanceof PfRefusal && result.code ? watchElsewhere.get(result.code) : undefined);
    if (note) return { status: null, note: result instanceof PfRefusal ? `${note}（${result.code}）。` : note };
    return failed(readFailure(cell.profile, '读取执行步骤', 'watch', cell, readTimeout, result, '可读的执行快照（work_item、known 与 execution）'));
  }

  /** Each Cell's ops status read in flight; `signal` is the end of the request that started it. */
  const opsReads = new Map<string, { at: number; read: Promise<Run>; signal: AbortSignal | undefined }>();

  /**
   * The Cell's `pf ops status`: a request that arrives while one started within jobsShareMs runs shares it, whatever
   * its projects in scope; once settled — answer or refusal — it is dropped, so no request ever gets a job list from
   * before it arrived and was read. The read carries the end of the request that started it (requestAborted): when
   * that request ended while the read waited for a slot, a request still waiting reads again.
   */
  async function opsStatusOf(cell: Cell): Promise<Run> {
    const mine = reading.getStore();
    for (;;) {
      const now = performance.now();
      let entry = opsReads.get(cell.profile);
      if (!entry || now - entry.at >= jobsShareMs) {
        const started = { at: now, read: source.status(at(cell)), signal: mine };
        const drop = () => { if (opsReads.get(cell.profile) === started) opsReads.delete(cell.profile); };
        started.read.then(drop, drop);
        opsReads.set(cell.profile, entry = started);
      }
      try {
        return await entry.read;
      } catch (error) {
        if (mine?.aborted || entry.signal === mine || !entry.signal?.aborted) throw error;
      }
    }
  }

  /** The Cell's daemon jobs in its projects in scope, as one `pf ops status` lists them, or why they could not be read. */
  async function daemonJobs(cell: Cell, verify: Verify) {
    const result = await opsStatusOf(cell);
    verify();
    const failure = () => readFailure(cell.profile, '读取运行状态', 'ops status', cell, readTimeout, result, '运行队列（queue 与 jobs）');
    const ops = decoded(result);
    if (!record(ops?.queue) || !Array.isArray(ops?.jobs)) return { failure: failure() };
    const submitted: { id: string; slug: string; project: string; waiting: boolean }[] = [];
    const seen = new Set<string>();
    for (const value of Array.isArray(ops.submitted) ? ops.submitted : []) {
      const row = record(value);
      const project = line(row?.project, 128);
      const slug = line(row?.slug, 512);
      if (!row || !matches(row.work_item_id, workItemId) || !project || !isProject(project) || !cell.projects.includes(project) ||
          (row.profile !== undefined && row.profile !== cell.profile) || !slug || slugProject(slug) !== project ||
          (row.waiting_for_slot !== undefined && typeof row.waiting_for_slot !== 'boolean') || seen.has(row.work_item_id)) continue;
      seen.add(row.work_item_id);
      submitted.push({ id: row.work_item_id, slug, project, waiting: row.waiting_for_slot === true });
    }
    return { jobs: projectRows(ops.jobs, value => {
      const job = record(value);
      const project = slugProject(job?.slug);
      if (!job || !matches(job.work_item_id, workItemId) || !project || !cell.projects.includes(project) ||
          (job.profile !== undefined && job.profile !== cell.profile)) return;
      const status = line(job.status, 64);
      const model = line(job.candidate, 256);
      const context = contextUsage(job.context);
      if (status) return { id: job.work_item_id, slug: job.slug as string, project, status,
        ...(model ? { model } : {}), ...(context ? { context } : {}) };
    }).slice(0, 200), submitted };
  }

  /** The Cell's daemon jobs in scope, each with its current step. */
  async function activeJobs(cell: Cell, verify: Verify) {
    const daemon = await daemonJobs(cell, verify);
    if (!daemon.jobs) return daemon;
    // One snapshot per job names its step; ops status does not.
    const states = await Promise.all(daemon.jobs.slice(0, watchedJobs).map(job =>
      watch(cell, job.id).then(result => {
        verify();
        return jobState(decoded(result), job.id, job.slug);
      })));
    return { ...daemon, jobs: daemon.jobs.map((job, index) => ({ ...job, ...states[index], context: states[index]?.context ?? job.context })) };
  }
  type ActiveJobs = Awaited<ReturnType<typeof activeJobs>>;

  async function localFacts(cell: Cell): Promise<{ facts: LocalCardFacts; error?: string }> {
    try { return { facts: await source.localCards?.(at(cell)) ?? emptyLocalCardFacts() }; }
    catch (error) {
      console.error(`[work-items] 无法读取本机状态 ${cell.profile}：${errorText(error)}`);
      return { facts: emptyLocalCardFacts(), error: errorText(error) };
    }
  }

  /**
   * The current step of a ticket a session of this host works by hand, whatever its workflow and any earlier run of it here;
   * a paused one has none. */
  const heldStep = (wi: string, project: string, facts: LocalCardFacts) =>
    facts.manual.some(row => row.wi === wi && row.project === project && row.state !== 'paused') ? { currentStep: sessionLane } : {};

  function cardFactsFor(item: { id: string; status: string; project: string; version?: string; bundle_name?: string; waitsOnOwner?: boolean; blockers?: readonly Blocker[] },
    facts: LocalCardFacts): CardStatusFacts {
    const same = (row: { wi: string; project: string }) => row.wi === item.id && row.project === item.project;
    const run = facts.runs.find(same), manual = facts.manual.find(same);
    const submitted = facts.submitted.find(same);
    const queue = facts.queues?.find(entry => entry.project === item.project), listed = queue?.tickets?.find(row => row.wi === item.id);
    const closed = facts.queues && !queue ? noWorkspace : queue?.closed;
    const ready = item.status === wistatus.StatusReady ? { workflow: Boolean(item.bundle_name), ...(item.waitsOnOwner ? { waitsOnOwner: true } : {}), auto: queue?.auto ?? false, blockers: item.blockers ?? [],
      read: Boolean(queue?.tickets), ...(closed ? { closed } : {}), ...(queue?.unread ? { unread: queue.unread } : {}),
      ...(listed ? { listed } : {}), ...(run && !run.returnedToDraft ? { ran: true } : {}) } : undefined;
    const runFacts = run && { status: run.status, awaiting: run.awaiting, returnedToDraft: run.returnedToDraft, claimed: run.claimed,
      ownerPaused: run.ownerPaused, ...(run.stuck ? { stuck: true } : {}), ...(run.parkWhy ? { parkWhy: run.parkWhy } : {}), ...(run.unmappedReason ? { unmappedReason: run.unmappedReason } : {}),
      ...(run.failWhy ? { failWhy: run.failWhy } : {}), ...(run.reworkWhy ? { reworkWhy: run.reworkWhy } : {}),
      ...(run.finishReason ? { finishReason: run.finishReason } : {}), ...(run.gated ? { gated: true } : {}), ...(run.quota ? { quota: run.quota } : {}), ...(run.butler ? { butler: run.butler } : {}) };
    return {
      aiStatus: item.status, versionTicket: Boolean(item.version), bySession: workedBySession(item.bundle_name),
      submitted, ...(ready ? { ready } : {}), hasQuestion: facts.questions.includes(item.id),
      ...(manual ? { manualState: manual.state === 'paused' ? 'paused' as const : 'executing' as const } : {}),
      ...(runFacts ? { run: runFacts } : {}),
    };
  }

  function failureReason(failure: ReadFailure) {
    if (!failure.refusal) return `pf 的输出缺少${failure.shape}`;
    if (failure.refusal.timedOut) return `pf 未在 ${failure.timeout / 1000} 秒内返回`;
    return failure.refusal.code ? `pf 返回 ${failure.refusal.code}：${failure.refusal.detail}` : failure.refusal.detail || failure.step;
  }

  async function cards(selected: Pair[], verify: Verify) {
    const cells = cellsOf(selected);
    const pairs = distinctPairs(selected);
    const workspaceOf = new Map([...selected].reverse().map(pair => [`${pair.profile}\n${pair.project}`, pair.workspace]));
    const [localReads, actives, taskLists] = await Promise.all([
      mapLimited(cells, pairConcurrency, cell => localFacts(cell)),
      mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify)),
      mapLimited(cells, pairConcurrency, async cell => {
        const result = await source.tasks(at(cell, listTimeoutMs));
        verify();
        const raw = decoded(result)?.tasks;
        return Array.isArray(raw) ? { rows: projectRows(raw, value => taskRow(value, cell)) }
          : { failure: readFailure(cell.profile, '读取任务列表', 'task list', cell, listTimeoutMs, result, '任务列表（tasks）') };
      }),
    ]);
    const failures = new Map<string, { profile: string; project?: string; reason: string }>();
    const allFailures: ReadFailure[] = [];
    const addFailure = (profile: string, project: string | undefined, failure: ReadFailure) => {
      allFailures.push(failure);
      const key = `${profile}\n${project ?? ''}`, reason = failureReason(failure), existing = failures.get(key);
      if (existing) { if (!existing.reason.includes(reason)) existing.reason = `${existing.reason}；${reason}`; }
      else failures.set(key, { profile, ...(project ? { project } : {}), reason });
    };
    const failedCells = new Set<number>();
    const factsList = localReads.map((read, index) => {
      if (read.error) {
        const key = `${cells[index].profile}\n`, reason = `无法读取本机状态：${read.error}`, existing = failures.get(key);
        if (existing) existing.reason = `${existing.reason}；${reason}`;
        else failures.set(key, { profile: cells[index].profile, reason });
      }
      return read.facts;
    });
    actives.forEach((active, index) => { if (!active.jobs && active.failure) { failedCells.add(index); addFailure(cells[index].profile, undefined, active.failure); } });
    taskLists.forEach((list, index) => { if (list.failure) addFailure(cells[index].profile, undefined, list.failure); });
    if (cells.length && failedCells.size === cells.length) {
      if (allFailures.length) failureReport(allFailures, jobsUnavailable);
      return { cards: null, error: jobsUnavailable, failures: [...failures.values()] };
    }
    const rowByKey = new Map<string, CardWorkRow>(), truncated: CardsTruncated[] = [];
    const pairPages = await mapLimited(pairs, pairConcurrency, async pair => {
      const hasLocal = factsList.some(facts => facts.runs.some(run => run.project === pair.project)
        || facts.manual.some(row => row.project === pair.project) || facts.submitted.some(row => row.project === pair.project));
      const read = await Promise.all([
        summaryPage(pair, wistatus.StatusNeedsOwner, wideLimit, '', verify),
        ...['parked', 'draft', 'ready', ...(hasLocal ? ['running', 'paused', 'wrapping'] : [])].map(async status => {
          const page = await summaryPage(pair, status, wideLimit, '', verify, false);
          if (page.next && (status === 'draft' || status === 'ready')) truncated.push({ profile: pair.profile, project: pair.project, status });
          return page;
        }),
      ]);
      return { pair, read };
    });
    for (const { pair, read } of pairPages) {
      for (const page of read) {
        if (page.failure) { addFailure(pair.profile, pair.project, page.failure); continue; }
        for (const item of projectRows(page.items, value => cardWorkRow(value, pair))) if (!rowByKey.has(`${item.profile}\n${item.id}`)) rowByKey.set(`${item.profile}\n${item.id}`, item);
      }
    }
    type CardTask = NonNullable<ReturnType<typeof taskRow>>;
    const taskRowsByCell: CardTask[][] = taskLists.map(list => (list.rows ?? []).filter((row): row is CardTask => row !== undefined));
    const out: CardRow[] = [];
    cells.forEach((cell, index) => {
      if (failedCells.has(index)) return;
      const facts = factsList[index], jobs = new Map((actives[index].jobs ?? []).map(job => [job.id, job]));
      const candidates: { wi: string; project: string; slug?: string }[] = [], seen = new Set<string>();
      const add = (wi: string, project: string, slug?: string) => {
        if (seen.has(wi)) return;
        seen.add(wi); candidates.push({ wi, project, ...(slug ? { slug } : {}) });
      };
      for (const run of facts.runs) add(run.wi, run.project, run.slug);
      for (const row of facts.manual) add(row.wi, row.project, row.slug);
      for (const row of facts.submitted) add(row.wi, row.project, row.slug);
      for (const row of rowByKey.values()) if (row.profile === cell.profile) add(row.id, row.project, row.slug);
      for (const { wi, project, slug } of candidates) {
        const row = rowByKey.get(`${cell.profile}\n${wi}`);
        const run = facts.runs.find(entry => entry.wi === wi && entry.project === project);
        const submitted = facts.submitted.find(entry => entry.wi === wi && entry.project === project);
        const state = deriveCardStatus(cardFactsFor(row ?? { id: wi, status: '', project, ...(slug ? { slug } : {}) }, facts));
        if (!state) continue;
        const job = jobs.get(wi);
        const step = heldStep(wi, project, facts).currentStep ?? job?.currentStep ?? (run && !run.returnedToDraft && state.group !== 'queue' ? run.step : undefined);
        const waiting = state.status === 'queued' && submitted ? (submitted.waiting ? 'waiting' : submitted.reason ? undefined : 'taking') : undefined;
        out.push({
          key: `wi:${cell.profile}:${wi}`, wi, profile: cell.profile, workspace: workspaceOf.get(`${cell.profile}\n${project}`) ?? cell.cwd,
          project, ...(row?.slug || slug ? { slug: row?.slug ?? slug } : {}), ...(row?.goal ? { goal: row.goal } : {}),
          status: state.status, group: state.group, ...(state.reason ? { reason: state.reason } : {}), ...(state.retry ? { retry: state.retry } : {}), ...(waiting ? { waiting } : {}),
          ...(state.quota ? { quota: state.quota } : {}),
          ...(step ? { step } : {}), ...(job?.model ? { model: job.model } : {}), ...(job?.context ? { context: job.context } : {}),
          ...(state.group === 'queue' && row ? {
            ...(row.priority ? { priority: row.priority } : {}), ...(row.createdAt ? { createdAt: row.createdAt } : {}),
            ...(row.waiting.length ? { waitingFor: row.waiting } : {}), ...(row.source === wistatus.SourceButler ? { butlerMade: true } : {}),
            ...(row.brief ? { brief: row.brief } : {}), ...(row.review ? { verdict: row.review.verdict } : {}),
            // A summary row lacks the attrs this is read from, and only this status asks for it.
            ...(row.approval && row.status === wistatus.StatusNeedsOwner ? { approval: true } : {}),
            ...((state.status === 'awaiting_analysis' || state.status === 'ready') && !row.bundle_name ? { noWorkflow: true } : {}),
          } : {}),
        });
      }
      for (const task of taskRowsByCell[index]) {
        if (task.status !== 'running' && task.status !== 'in_progress') continue;
        out.push({
          key: `task:${cell.profile}:${task.id}`, taskId: task.id, profile: cell.profile,
          workspace: workspaceOf.get(`${cell.profile}\n${task.project}`) ?? cell.cwd, project: task.project,
          goal: task.goal, status: 'running', group: 'running', ...(task.model ? { model: task.model } : {}),
        });
      }
    });
    if (allFailures.length) failureReport(allFailures, jobsUnavailable);
    const queue = queueOrder(out.filter(card => card.group === 'queue'), card => {
      const row = rowByKey.get(`${card.profile}\n${card.wi}`), named = (slug: string) => `${card.profile}\n${slug}`;
      return { status: card.status, slug: named(card.slug ?? ''), priority: row?.priority ?? '', createdAt: row?.createdAt ?? '', after: (row?.after ?? []).map(named) };
    });
    return { cards: [...out.filter(card => card.group !== 'queue'), ...queue], failures: [...failures.values()], ...(truncated.length ? { truncated } : {}) };
  }

  /** The cards build in flight is shared within jobsShareMs, so a panel and the top bar do not read twice. */
  const cardsReads = new Map<string, { at: number; read: Promise<Data>; signal: AbortSignal | undefined }>();
  async function cardsShared(selected: Pair[], verify: Verify): Promise<Data> {
    const key = distinctPairs(selected).map(pair => `${pair.profile}\n${pair.project}\n${pair.cwd}`).sort().join('|');
    const mine = reading.getStore();
    for (;;) {
      const now = performance.now();
      let entry = cardsReads.get(key);
      if (!entry || now - entry.at >= jobsShareMs) {
        const started = { at: now, read: cards(selected, verify), signal: mine };
        const drop = () => { if (cardsReads.get(key) === started) cardsReads.delete(key); };
        started.read.then(drop, drop);
        cardsReads.set(key, entry = started);
      }
      try { return await entry.read; }
      catch (error) {
        if (mine?.aborted || entry.signal === mine || !entry.signal?.aborted) throw error;
      }
    }
  }

  /**
   * One page of every pair's work items in the view, the latest by creation first, each with the current step of the
   * job its Cell's daemon runs. `cursor`: a previous page's
   * `nextCursor`, absent for the first page. `nextCursor` is absent once every list is read to its end. A list whose
   * read failed is named in `unavailable` and left out of the pages after; when every read failed there is no page.
   */
  async function listing(selected: Pair[], view: QueueView, cursor: string | null, verify: Verify) {
    const pairs = distinctPairs(selected);
    const cells = cellsOf(selected);
    const displays = viewDisplays(view) ?? [];
    const reads = viewReads(view, displays);
    const statuses = reads.statuses;
    const lists = cursor === null ? pairs.flatMap(pair => statuses.map(status => ({ pair, status, after: '' })))
      : decodeCursor(cursor, view, pairs);
    const frames = statuses.every(status => (finished as readonly string[]).includes(status));
    const [localReads, actives, page] = await Promise.all([
      mapLimited(cells, pairConcurrency, cell => localFacts(cell)),
      frames ? Promise.resolve(cells.map(() => ({ jobs: [] }))) : mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify)),
      pagedList(lists, verify),
    ]);
    verify();
    const factsByProfile = new Map(cells.map((cell, index) => [cell.profile, localReads[index].facts]));
    const jobs = new Map(cells.flatMap((cell, index) => (actives[index].jobs ?? []).map(job =>
      [JSON.stringify([cell.profile, job.id, job.slug]), job] as const)));
    const items = page.items.map(item => {
      const job = jobs.get(JSON.stringify([item.profile, item.id, item.slug]));
      const facts = factsByProfile.get(item.profile) ?? emptyLocalCardFacts();
      const { blockers: _blockers, waitsOnOwner: _waits, ...shown } = item;
      const withStep = { ...shown, ...(job?.currentStep ? { currentStep: job.currentStep } : {}), ...heldStep(item.id, item.project, facts) };
      return { ...withStep, displayStatus: deriveWorkItemState(cardFactsFor(item, facts)).status };
    }).filter(item => view === 'all' || displays.includes(item.displayStatus));
    const report = failureReport(page.failures, workUnavailable);
    if (!page.read && page.failures.length) return { items: [], unavailable: workUnavailable, ...report };
    const failed = [...new Set(page.failures.map(failure => failure.where))];
    return { items, ...(page.next.length ? { nextCursor: encodeCursor(view, page.next) } : {}),
      ...(failed.length ? { unavailable: `无法读取 ${failed.join('、')} 的工单。` } : {}), ...report };
  }

  /** Every Cell's task list (`pf task list` takes no status or limit: the whole list), or why it could not be read. */
  async function tasks(cells: Cell[], verify: Verify) {
    const lists = await mapLimited(cells, pairConcurrency, async cell => {
      const result = await source.tasks(at(cell, listTimeoutMs));
      verify();
      const raw = decoded(result)?.tasks;
      return Array.isArray(raw) ? { rows: projectRows(raw, value => taskRow(value, cell)) }
        : { failure: readFailure(cell.profile, '读取任务列表', 'task list', cell, listTimeoutMs, result, '任务列表（tasks）') };
    });
    const failures = lists.flatMap(list => list.failure ? [list.failure] : []);
    const report = failureReport(failures, taskUnavailable);
    if (failures.length === cells.length) return { tasks: [], unavailable: taskUnavailable, ...report };
    return { tasks: lists.flatMap(list => list.rows ?? []),
      ...(failures.length ? { unavailable: `无法读取 ${failures.map(failure => failure.where).join('、')} 的任务。` } : {}), ...report };
  }

  async function dispatchView(cell: Cell, wi: string, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw failure(503, dispatchUnavailable);
    if (foreign) throw failure(403, workOutOfScope);
    if (!item) throw failure(404, workMissing);
    const result = await source.override(at(cell), overrideInput(wi));
    verify();
    if (declined(result)) {
      const message = pfMessage(result);
      if (message) throw writeFailure(result, message);
    }
    const view = decoded(result);
    const posture = line(view?.posture, 64);
    if (!view || view.work_item !== wi || !posture || !Array.isArray(view.steps)) throw failure(503, dispatchUnavailable);
    return { view: { wi, posture, steps: view.steps.slice(0, 200).flatMap(row => overrideRow(row) ?? []) } };
  }

  /** The write preflight of prep and override: the item exists and its project is in scope. */
  async function writable(cell: Cell, wi: string, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw refused(503, workUnavailable);
    if (foreign) throw refused(403, workOutOfScope);
    if (!item) throw refused(404, workMissing);
  }

  async function override(cell: Cell, wi: string, change: { step: string; action: OverrideAction }, verify: Verify) {
    if (overriding.has(wi)) throw refused(409, '此工单已有派发设置正在保存。');
    overriding.add(wi);
    try {
      await writable(cell, wi, verify);
      const result = await source.override(at(cell, writeTimeout), overrideInput(wi, change));
      verifyWritten(verify);
      const answer = decoded(result);
      const step = overrideRow(answer?.step);
      const posture = line(answer?.posture, 64);
      if (answer?.work_item === wi && typeof answer.changed === 'boolean' && step && posture) {
        const note = line(answer.note, 1024);
        return { ok: true, result: { changed: answer.changed, posture, published: answer.published === true,
          ...(note ? { note } : {}), step } };
      }
      // A typed 4xx refusal or a local flag refusal wrote nothing; pf's own wording names the rule.
      const refusal = writeRefusal(result, 'override');
      if (refusal) throw refusal;
      throw failure(502, overrideUnknown, { ok: false, outcome: 'unknown' });
    } finally { overriding.delete(wi); }
  }

  /**
   * One `pf file create`: the title as --goal, the goal text (what to deliver and how to accept it) as the body.
   * A lane makes it an execution ticket the daemon can claim; without one it is only registered.
   */
  async function create(pair: Scoped, input: Data, verify: Verify) {
    const { goal, content, bundle } = input as CreateInput;
    if (creating.has(pair.profile)) throw refused(409, '已有工单正在创建，请稍候。');
    creating.add(pair.profile);
    try {
      const result = await source.create(at(pair, writeTimeout), { project: pair.project, goal: goal.trim(), bundle, content });
      verifyWritten(verify);
      const created = workRow(decoded(result), pair);
      if (created) return { ok: true, item: created };
      const refusal = writeRefusal(result, 'file create');
      if (refusal) throw refusal;
      const detail = pfMessage(result);
      throw failure(502, detail ? `${createUnknown}（pf：${detail}）` : createUnknown, { ok: false, outcome: 'unknown' });
    } finally { creating.delete(pair.profile); }
  }

  /** `pf watch <wi> --transcript`: the item's project is checked first. */
  async function transcript(cell: Cell, wi: string, selection: TranscriptSelection, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw failure(503, transcriptUnavailable);
    if (foreign) throw failure(403, workOutOfScope);
    if (!item) throw failure(404, workMissing);
    const s = selection;
    const result = await source.transcript(at(cell), {
      wi, step: s.step ?? '', round: BigInt(s.round ?? 0), spawn: BigInt(s.spawn ?? 0), after: BigInt(s.after ?? 0), limit: Number(s.limit ?? 200),
      maxChars: 4000,
    });
    verify();
    if (declined(result) && result.code === 'CORE-404') return { transcript: null, unavailable: transcriptNoCapsule };
    if (declined(result) && result.code === 'DAEMON-400') throw writeFailure(result, pfMessage(result) ?? '步骤记录的选择参数无效。');
    const page = transcriptPage(decoded(result), wi);
    if (!page) throw failure(503, transcriptUnavailable);
    return { transcript: page };
  }

  /**
   * The run detail (run-view.ts): the work item, its watch snapshot and its lane. A lane that does not read leaves the
   * capsule's declared steps; a host without the execution answers 404.
   */
  async function runRead(cell: Cell, wi: string, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (foreign) throw failure(403, workOutOfScope);
    if (!item) throw failure(unavailable ? 503 : 404, unavailable ? workUnavailable : workMissing);
    const snapshot = decoded(await watch(cell, wi));
    const lane = item.bundle_name;
    const show = lane ? decoded(await source.lane(at(cell), lane)) : undefined;
    verify();
    const view = source.runView({ id: item.id, slug: item.slug, project: item.project, goal: item.goal || undefined, bundle: lane }, cell.profile, snapshot, show);
    if (!view) throw failure(404, '本机没有此工单的运行记录。');
    return { run: view };
  }

  /** The transcript selection pf reads; a conflict or an out-of-range value is refused before any pf call. */
  function transcriptSelection(query: URLSearchParams): TranscriptSelection {
    const step = query.get('step');
    const round = selectorParam(query.get('round'), transcriptMaxSelector);
    const spawn = selectorParam(query.get('spawn'), transcriptMaxSelector);
    const after = query.get('after');
    const limit = query.get('limit');
    if (step !== null && !matches(step, stepId)) throw refused(400, '步骤名称无效。');
    if (spawn && (step !== null || round)) throw refused(400, '步骤记录只能按步骤与轮次或按派发编号选择其一。');
    if (round && step === null) throw refused(400, '按轮次选择步骤记录需要同时指定步骤。');
    if (after !== null && (!/^(?:0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > transcriptMaxAfter)) {
      throw refused(400, '步骤记录的选择参数越界。');
    }
    if (limit !== null && (!/^[1-9][0-9]{0,3}$/.test(limit) || Number(limit) > transcriptMaxLimit)) {
      throw refused(400, '步骤记录的选择参数越界。');
    }
    return { ...(step !== null ? { step } : {}), ...(round ? { round } : {}), ...(spawn ? { spawn } : {}),
      ...(after !== null ? { after } : {}), ...(limit !== null ? { limit } : {}) };
  }

  /** The Cell a single-item request names; refused when the Cell has no pair in scope. */
  async function cellFor(profile: unknown, workspace: string | undefined, verify: Verify): Promise<Cell> {
    if (!isProfile(profile)) throw refused(400, 'AIHub 名称无效。');
    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs) throw failure(503, scopeUnavailable);
    const cell = cellsOf(pairs).find(candidate => candidate.profile === profile);
    if (!cell) throw failure(403, cellOutOfScope);
    return cell;
  }

  /**
   * A person's decision on a work item waiting on them, or the close of one they checked; approve is the maintainer's
   * approval of an AI-started ticket (the AIHub decides who may give it). A refused submit says whether the ticket was
   * ready by then.
   */
  async function prep(input: Data, { wi, action, approve }: PrepInput, verify: Verify) {
    let cell: Cell;
    try {
      cell = await cellFor(input.profile, workspaceParam(input.workspace), verify);
      await writable(cell, wi, verify);
    } catch (error) {
      if (action !== 'submit' || !(error instanceof PfError)) throw error;
      throw failure(error.httpStatus, error.detail, { ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: 'refused', stage: 'before_ready' satisfies SubmitStage });
    }
    let ready = false;
    const result = await source.prep(at(cell, writeTimeout), { wi, action, approve, onReady: () => { ready = true; } });
    verifyWritten(verify);
    if (result instanceof PfRefusal) {
      const message = pageWords(result.cause) ?? pfMessage(result) ?? '准备期操作被拒绝。';
      if (action !== 'submit' || result.timedOut || (!ready && !result.declined)) throw writeFailure(result, message);
      throw failure(pfStatus(result), message.slice(0, 2_000), { ...(result.code ? { code: result.code } : {}), ok: false, outcome: 'refused',
        stage: ready ? 'after_ready' : 'before_ready' satisfies SubmitStage });
    }
    if (action !== 'submit') return { ok: true, action };
    const claimed = record(result);
    const queuedReason = line(claimed?.queued_reason, Infinity);
    return { ok: true, action, state: claimed?.state === 'claimed' ? 'claimed' : 'queued', ...(queuedReason ? { queuedReason } : {}) } satisfies SubmitReply;
  }

  async function write(kind: string, input: Data, verify: Verify) {
    if (kind === 'prep') {
      const { wi, action, approve } = input;
      if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'action', 'approve'].includes(key)) || !matches(wi, workItemId) ||
          (action !== 'confirm' && action !== 'submit' && action !== 'close') || (approve !== undefined && typeof approve !== 'boolean')) {
        throw refused(400, '工单 ID 或操作无效。');
      }
      return prep(input, { wi, action, approve }, verify);
    }
    if (kind === 'override') {
      if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'step', 'action', 'models'].includes(key)) ||
          !matches(input.wi, workItemId)) {
        throw refused(400, '派发设置参数无效。');
      }
      const change = overrideChange(input);
      return override(await cellFor(input.profile, workspaceParam(input.workspace), verify), input.wi as string, change, verify);
    }
    const { goal, content, bundle, profile, project, workspace } = input;
    if (Object.keys(input).some(key => !['goal', 'content', 'bundle', 'profile', 'project', 'workspace'].includes(key)) ||
        typeof goal !== 'string' || !goal.trim() || [...goal].length > 500 || !goal.isWellFormed() || controls.test(goal) ||
        typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > contentCap || !content.isWellFormed() ||
        textControls.test(content) || (bundle !== undefined && !matches(bundle, bundleName))) {
      throw refused(400, '工单标题、目标或执行方案无效。');
    }
    if (!isProfile(profile) || !isProject(project)) throw refused(400, '请指定工单的 AIHub 和项目。');
    const directory = workspaceParam(workspace);
    if (!directory) throw refused(400, '请指定工单所属的工作空间。');
    const pairs = await scopePairs(scope, directory);
    verify();
    if (!pairs) throw refused(503, scopeUnavailable);
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    if (!pair) throw refused(403, pairOutOfScope);
    return create({ profile, project, cwd: pair.workspace }, input, verify);
  }

  async function read({ kind, id, query, verify }: Extract<WorkInput, { query: URLSearchParams }>) {
    verify();
    const single = id || kind === 'watch' || kind === 'run' || kind === 'override' || kind === 'transcript';
    const allowed = kind === 'transcript' ? ['workspace', 'profile', 'wi', 'step', 'round', 'spawn', 'after', 'limit']
      : kind === 'watch' || kind === 'run' || kind === 'override' ? ['workspace', 'profile', 'wi']
      : id ? ['workspace', 'profile'] : kind === 'work-items' ? ['workspace', 'profile', 'project', 'status', 'cursor']
        : ['workspace', 'profile', 'project'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw refused(400, '查询参数无效。');
    }
    const view = query.get('status') ?? 'active';
    if (!viewDisplays(view)) throw refused(400, '工单状态筛选无效。');
    const cursor = query.get('cursor');
    if (cursor !== null && !listCursor.test(cursor)) throw refused(400, cursorRefused);
    const wi = query.get('wi');
    // A work item is named by its wi_ ID or, e.g. from a team message, by its slug (`<project>#<seq>`, URL-encoded).
    const ref = kind === 'work-items' && id ? workRef(id) : id;
    if ((id && !(kind === 'tasks' ? matches(id, taskId) : ref)) || (single && !id && !matches(wi, workItemId))) {
      throw refused(400, '工单或任务 ID 无效。');
    }
    const selection = kind === 'transcript' ? transcriptSelection(query) : {};
    const workspace = workspaceParam(query.get('workspace'));
    const profile = query.get('profile');
    const project = query.get('project');
    if ((profile !== null && !isProfile(profile)) || (project !== null && !isProject(project))) throw refused(400, 'AIHub 或项目名称无效。');

    if (single) {
      if (profile === null) throw refused(400, '请指定 AIHub。');
      const cell = await cellFor(profile, workspace, verify);
      if (kind === 'transcript') return transcript(cell, wi!, selection, verify);
      if (kind === 'override') return dispatchView(cell, wi!, verify);
      if (kind === 'watch') return watchRead(cell, wi!, verify);
      if (kind === 'run') return runRead(cell, wi!, verify);
      if (kind === 'tasks') {
        const result = await source.task(at(cell), id!);
        verify();
        if (declined(result) && result.code === 'DAEMON-404') throw failure(404, '未找到此任务。');
        const value = decoded(result);
        if (!value || value.id !== id) throw failure(503, taskUnavailable);
        const owner = record(value.spec)?.project;
        if (!isProject(owner) || !cell.projects.includes(owner)) throw failure(403, '任务所属项目不属于此工作空间。');
        const task = taskRow(value, cell);
        if (!task) throw failure(503, taskUnavailable);
        const content = cappedText(value.report, bodyCap);
        return { task: { ...task, ...(content ? { content } : {}) } };
      } else {
        const { item, value, unavailable, foreign } = await findWork(cell, ref as string, verify);
        if (foreign) throw failure(403, workOutOfScope);
        if (!item) throw failure(unavailable ? 503 : 404, unavailable ? workUnavailable : workMissing);
        const content = cappedText(value?.content, bodyCap);
        // Host login cookie only, as every route here: a step agent never holds one, so it cannot read these comments
        // through the host (its own AIHub reads go through the station).
        const comments = workComments(value?.comments);
        // Read only once the project is known to be in scope; a failure leaves the detail whole and says why.
        const read = await source.notes(at(cell), item.id);
        verify();
        const listed = decoded(read);
        const notes = workNotes(listed?.notes);
        const predates = read instanceof PfRefusal && (read.code === 'HTTP-404' || read.code === 'HTTP-405');
        const reason = listed ? undefined : predates ? 'AIHub 的版本还没有运行记录' : pfMessage(read);
        const noteFields = listed ? (notes ? { notes } : {}) : { notesError: reason ? `${notesUnavailable}：${reason}。` : `${notesUnavailable}。` };
        const { blockers: _blockers, waitsOnOwner: _waits, ...shown } = item;
        const { facts } = await localFacts(cell);
        const { status: displayStatus, reason: displayReason } = deriveWorkItemState(cardFactsFor(item, facts));
        return { item: { ...shown, ...heldStep(item.id, item.project, facts), ...(content !== undefined ? { content } : {}), ...(comments ? { comments } : {}), ...noteFields,
          displayStatus, ...(displayReason ? { displayReason } : {}) } };
      }
    }

    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs?.length) {
      if (kind === 'cards') {
        if (pairs) return { cards: null, unconfigured: true, failures: [] };
        return { cards: null, error: scopeUnavailable, failures: [] };
      }
      const empty = { [kind === 'tasks' ? 'tasks' : 'items']: [] };
      // `unconfigured`: the scope was read and no workspace links an AIHub · 项目 yet, an empty state rather than a failure.
      return { ...empty, pairs: pairs ?? [], unavailable: pairs ? noPairs : scopeUnavailable, ...(pairs ? { unconfigured: true } : {}) };
    }
    const selected = pairs.filter(pair => (profile === null || pair.profile === profile) && (project === null || pair.project === project));
    if (!selected.length) throw failure(403, project === null ? cellOutOfScope : pairOutOfScope);
    const cells = cellsOf(selected);
    if (kind === 'cards') {
      const body = await cardsShared(selected, verify);
      verify();
      return body;
    }
    const body = kind === 'tasks' ? await tasks(cells, verify) : await listing(selected, view, cursor, verify);
    verify();
    return { ...body, pairs };
  }

  return async (_, input, signal) => {
    if ('query' in input) return reading.run(signal, () => read(input));
    try { return await write(input.kind, input.body, input.verify); } catch (error) {
      if (!(error instanceof PfError)) throw error;
      const extra = JSON.parse(error.extra?.text ?? '{}');
      if (extra.outcome !== undefined) throw error;
      throw failure(error.httpStatus, error.detail, { ...extra, ok: false, outcome: 'refused' });
    }
  };
}
