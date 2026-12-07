import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { claudeEfforts, contextUsage as readContextUsage, piEfforts } from '@polyforge/shared';
import type { ContextUsage } from '@polyforge/shared';
import { count } from './cells.ts';
import { cellOutOfScope, cellsOf, isProfile, isProject, mapLimited, noPairs, pairOutOfScope, scopePairs, scopeUnavailable,
  workspaceParam } from './data-scope.ts';
import type { Cell } from './data-scope.ts';
import { HttpError, json, readJson, record, refused, requestAborted, writeError } from './http.ts';
import type { Data } from './http.ts';
import { failureReport, jsonOf, pfHttpError, PfRefusal, readFailure, settled, wire } from './station-pf.ts';
import type { Pf, ReadFailure } from './station-pf.ts';
import type { CliContext, OpContext } from '@polyforge/pf-cli/kernel';
import { dataDir, userHomeDir } from '@polyforge/pf-core/config';
import { api, protocol, wistatus } from '@polyforge/pf-core/contract';
import { installedLanes, laneCacheRoot, parkedPredecessors, parsePrepReport, releasePlanOf, renderGateSection } from '@polyforge/pf-core/workflow';
import { PfError } from '@polyforge/pf-core/errors';
import { answer as answerOp, opsStatus, override as overrideOp, taskList, taskShow } from '@polyforge/pf-cli/verbs/exec';
import { analysisEnqueue, analysisWanted, checkPlacementProject, fileAnalysisAnswer, fileAnalysisConfirm, fileReleaseConfirm, fileCreate, fileNoteList, fileShow, fileToReady,
  laneFor, stationWorkflowsDir } from '@polyforge/pf-cli/verbs/file';
import { queue } from '@polyforge/pf-cli/verbs/queue';
import { watchOnce, watchTranscript } from '@polyforge/pf-cli/verbs/watch';
import type { Pair, RouteHandler, WorkspaceScope } from './workspace-index.ts';

const workItemId = /^wi_[A-Za-z0-9]{1,64}$/;
const taskId = /^task_[0-9a-f]{16}$/;
const questionId = /^[A-Za-z0-9._:#-]{1,80}$/;
const tokenName = /^[A-Za-z0-9_.-]{1,128}$/;
const timeStamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const bundleName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// pf candidate grammar (internal/common/harness ParseCandidate): <harness>:<model>[:<effort>].
const modelName = /^[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}$/;
const harnessEfforts: Readonly<Record<string, readonly string[]>> = { pi: piEfforts, claude: claudeEfforts };
const effortWords = new Set(harnessEfforts.pi);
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
 * The `status` of a work-item list: `active` (the default: every unfinished status), `awaiting` (the jobs this host's
 * daemons run that wait for the owner's answer), `all`, or one or more AIHub statuses, comma-separated, each once (the
 * client's status filter, e.g. `running,done`).
 */
type QueueView = string;
const namedViews: Readonly<Record<string, readonly string[]>> = { active: unfinished, awaiting: ['running', 'paused', 'parked'], all: [''] };
const aihubStatuses: readonly string[] = [...unfinished, ...finished];
/**
 * The AIHub statuses a view reads, one paged `pf queue --summary` list each, merged into one order (pagedList); `''` is
 * every status. Undefined: no view.
 */
function viewStatuses(view: string): readonly string[] | undefined {
  if (Object.hasOwn(namedViews, view)) return namedViews[view];
  const statuses = view.split(',');
  return statuses.every(status => aihubStatuses.includes(status)) && new Set(statuses).size === statuses.length ? statuses : undefined;
}
/**
 * One page of a work-item list: at most this many rows, the latest by creation first (`pf queue --summary --limit`, the
 * AIHub's created_at DESC, id DESC). Each list a view merges is read this many at a time.
 */
const pageSize = 50;
/** pf pages one list read may take per request while skipping rows an earlier page already showed. */
const pageReads = 3;
/** pf queue's largest --limit: one page of the short lists read whole (the awaiting jobs' and the cards' goals). */
const wideLimit = 200;
/** pf's next_cursor (base64url, polyforge#286; never a leading dash, so it cannot read as a flag) and this host's own. */
const pfCursor = /^[A-Za-z0-9_][A-Za-z0-9_=-]{0,511}$/;
const listCursor = /^[A-Za-z0-9_-]{1,16384}$/;
const cursorRefused = '翻页位置无效，请刷新列表。';
const answerTimeout = 120_000;
const writeTimeout = 60_000;
const bodyCap = 256 * 1024;
const answerBodyCap = 112 * 1024; // JSON escaping of Pi Web's 16,000 UTF-16 units
const createBodyCap = 768 * 1024;
const contentCap = 128 * 1024;
// The comments a detail carries: the latest this many, each body at most this long.
const commentLimit = 200;
const commentCap = 64 * 1024;
// The run notes a detail carries: AIHub keeps at most 200 per work item; each text at most this long.
const noteTextCap = 8 * 1024;
const noteKinds = new Set(['decision', 'question', 'notice', 'out_of_scope', 'risk']);
const noteStates = new Set(['open', 'handled', 'pending', 'follow_up', 'dropped', 'agreed', 'disagreed', 'deferred']);
const notesUnavailable = '无法读取此工单的运行记录';
const eventLimit = 40;
const watchedJobs = 16;
const pairConcurrency = 4;
// internal/common/protocol/transcript.go and pf watch --transcript's flag ranges.
const transcriptMaxLimit = 1000;
const transcriptMaxSelector = 2 ** 31;
const transcriptMaxAfter = 2n ** 62n;
const transcriptFieldCap = 256 * 1024;
// The jobs a person follows: running, or waiting for the owner's answer.
const activeJobStatuses = new Set(['running', 'in_progress', 'awaiting_owner', 'needs_input']);
const workOutOfScope = '工单所属项目不属于此工作空间。';
const workMissing = '未找到此工单。';
const workUnavailable = '无法读取工单。';
const taskUnavailable = '无法读取任务。';
const jobsUnavailable = '无法读取运行工单。';
const watchUnavailable = '无法读取工单运行状态。';
const dispatchUnavailable = '无法读取派发设置。';
const answerUnknown = '无法确认答复是否已记录，请刷新核对，勿重复提交。';
const overrideUnknown = '无法确认派发设置是否已保存，请刷新核对。';
const createUnknown = '无法确认工单是否已创建，请刷新核对，勿重复提交。';
const transcriptUnavailable = '无法读取步骤记录。';
const transcriptNoCapsule = '本机无此工单的步骤记录';
const wakeRefusals = new Map([
  ['WAKE_CANNOT_START', '暂停的步骤无法启动。'],
  ['WAKE_CANNOT_START_CONTRACT', '工作流不允许恢复此步骤。'],
  ['WAKE_PARK_CHANGED', '工单的暂停状态已变化，请刷新后核对。'],
]);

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

export function line(value: unknown, max = 256): string | undefined {
  return typeof value === 'string' && value.length <= max && value.isWellFormed() && value.trim() && !controls.test(value) ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  return matches(value, timeStamp) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

// Go marshals an unset time.Time as year 1.
export function moment(value: unknown): string | undefined {
  const at = timestamp(value);
  return at && !at.startsWith('0001-') ? at : undefined;
}

/**
 * A work item's comments as `pf file show` carries the AIHub's thread (api.Comment: id, author, body, reply_to,
 * created_at), in time order: the latest `commentLimit`, each body capped. One the page cannot show — no id or time, a
 * body that is no text — is left out; none at all is undefined.
 */
export function workComments(value: unknown) {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = record(entry);
    const id = line(raw?.id, 128);
    const createdAt = moment(raw?.created_at);
    const body = cappedText(raw?.body, commentCap);
    if (!raw || !id || !createdAt || body === undefined) return [];
    const replyTo = line(raw.reply_to, 128);
    return [{ id, author: line(raw.author) ?? '', body, createdAt, ...(replyTo ? { replyTo } : {}) }];
  }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return rows.length ? rows.slice(-commentLimit) : undefined;
}

/**
 * A work item's run notes as `pf file note list <wi>` carries them (api.RunNote), oldest first: what the page shows of
 * each — its kind and state, the agent's text, where it was noted, the wrap's mark and a person's conclusion. One the
 * page cannot show (no id or time, an unknown kind or state, a title that is no text) is left out; none is undefined.
 */
export function workNotes(value: unknown) {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = record(entry);
    const id = line(raw?.id, 128);
    const notedAt = moment(raw?.noted_at);
    const title = line(raw?.title, 1024);
    if (!raw || !id || !notedAt || !title || !noteKinds.has(raw.kind as string) || !noteStates.has(raw.state as string)) return [];
    const text = (key: string) => cappedText(raw[key], noteTextCap) || undefined;
    const round = Number.isSafeInteger(raw.round) && (raw.round as number) > 0 ? raw.round as number : undefined;
    const optional = { body: text('body'), evidence: text('evidence'), step: line(raw.step, 64), round, markReason: text('mark_reason'),
      resolutionReason: text('resolution_reason'), followupWi: line(raw.followup_wi, 128), deferMilestone: line(raw.defer_milestone),
      deferWi: line(raw.defer_wi, 128) };
    return [{ id, kind: raw.kind as string, state: raw.state as string, title, notedAt,
      ...Object.fromEntries(Object.entries(optional).filter(([, field]) => field !== undefined && field !== '')) }];
  }).sort((a, b) => Date.parse(a.notedAt) - Date.parse(b.notedAt));
  return rows.length ? rows : undefined;
}

/**
 * pf's protocol.ContextUsage ({tokens, window, percent, model, as_of}) in the page's one shape of context use
 * (@polyforge/shared ContextUsage): the count, the window and the model. The percent follows from the two; the
 * timestamp is not shown. An unknown value stays absent.
 */
function contextUsage(value: unknown): ContextUsage | undefined {
  const raw = record(value);
  return raw && readContextUsage({ usedTokens: raw.tokens, contextWindow: raw.window, stats: { model: raw.model } });
}

/** A write pf refused before anything was written (a typed 4xx refusal or the op's own check), as the route answers it. */
function writeRefusal(result: Run, verb: string): HttpError | undefined {
  if (!declined(result)) return;
  const refusedEarly = result.code ? /^(?:DAEMON|CORE)-4\d\d$/.test(result.code) : result.detail.startsWith(`${verb}: `);
  const message = pfMessage(result);
  return refusedEarly && message ? pfHttpError(result, message, { write: true }) : undefined;
}

/** pf's own refusal wording, one line, for a call the owner must be able to act on: pf answered a refusal (no time-out). */
function pfMessage(result: Run): string | undefined {
  return result instanceof PfRefusal && !result.timedOut ? result.reason() || undefined : undefined;
}

/** A well-formed text cut to at most `maxBytes` of UTF-8 on a code point boundary. */
function byteCapped(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const bytes = Buffer.from(value);
  let end = maxBytes;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

export function cappedText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed() || textControls.test(value)) return;
  return byteCapped(value, maxBytes);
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
  if (!row || !matches(row.id, workItemId) || row.project !== pair.project || !slugInProject(row.slug, pair.project)) return;
  const status = line(row.status, 64);
  if (!status) return;
  const bundle = line(row.bundle_name, 128);
  const updatedAt = moment(row.updated_at);
  const createdAt = moment(row.created_at);
  // A summary row's child_count (polyforge#286): a work item with children is an epic. An AIHub before it sends none.
  const children = count(row.child_count);
  // Who started it (human, ai, schedule:<name>); an AIHub before the field sends none.
  const source = line(row.source, 80);
  // filed without a lane, for the analysis to suggest one
  const suggestLane = !bundle && record(row.attrs)?.prep_lane === 'suggest';
  // a milestone's version ticket: its confirmation is a maintainer's release confirmation
  const version = line(record(record(row.attrs)?.release)?.milestone, 64);
  // the lane its analysis suggests (report item 9), read only from a detail that carries the body
  const suggestedLane = suggestLane && typeof row.content === 'string' ? line(parsePrepReport(row.content).lane, 64) : undefined;
  // the questions the analysis put to a person (item 8) on a work item waiting on them; the station's own are in a comment
  const prepAsks = status === wistatus.StatusNeedsOwner && typeof row.content === 'string'
    ? parsePrepReport(row.content).asks.slice(0, 20).flatMap(ask => {
      const trigger = line(ask.trigger, 64);
      const text = cappedText(ask.text, 2000);
      return trigger && text ? [{ trigger, text }] : [];
    }) : [];
  // 「前置被搁置」: a dependency blocker parked for a person (the work item waits on it, nothing runs it meanwhile)
  const parked = Array.isArray(row.waiting_for) ? parkedPredecessors(row.waiting_for.flatMap(entry => {
    const w = record(entry);
    const slug = line(w?.slug, 200);
    const st = line(w?.status, 64);
    return slug && st ? [{ slug, status: st, ...(line(w?.via, 32) ? { via: line(w?.via, 32)! } : {}) }] : [];
  })).slice(0, 20).map(w => w.slug) : [];
  return { id: row.id, slug: row.slug, project: pair.project, profile: pair.profile,
    status, goal: cappedText(row.goal, 16_000) ?? '', ...(bundle ? { bundle_name: bundle } : {}),
    ...(updatedAt ? { updatedAt } : {}), ...(createdAt ? { createdAt } : {}), ...(children ? { childCount: children } : {}),
    ...(source ? { source } : {}), ...(suggestLane ? { suggestLane: true } : {}), ...(version ? { version } : {}),
    ...(suggestedLane && matches(suggestedLane, bundleName) ? { suggestedLane } : {}),
    ...(prepAsks.length ? { prepAsks } : {}), ...(parked.length ? { blockerParked: parked } : {}) };
}
type WorkRow = NonNullable<ReturnType<typeof workRow>>;

/** A row of a paged list: its creation time is its place in the AIHub's order. */
type ListedRow = WorkRow & { createdAt: string };
/** A list row's place: [created_at, id]. */
type Place = readonly [string, string];
const placeOf = (row: ListedRow): Place => [row.createdAt, row.id];
/** Whether a lists before b: the AIHub's created_at DESC, id DESC, both compared as strings. */
function precedes(a: Place, b: Place): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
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
  const statuses = viewStatuses(view) ?? [];
  if (view === 'awaiting' || doc?.v !== 1 || doc.view !== view || !Array.isArray(doc.lists) || !doc.lists.length ||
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
function taskRow(value: unknown, cell: Cell, detail = false) {
  const row = record(value);
  const spec = record(row?.spec);
  const project = spec?.project;
  if (!row || !matches(row.id, taskId) || !isProject(project) || !cell.projects.includes(project)) return;
  const status = line(row.state, 64);
  if (!status) return;
  // Only task show carries the prompt. Keep its first non-empty line as the title.
  const promptLine = detail && typeof spec?.prompt === 'string'
    ? spec.prompt.split('\n').map(line => line.trim()).find(Boolean)
    : undefined;
  const goal = cappedText(row.prompt_summary ?? promptLine, 16_000) ?? '';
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

function projectRows<T extends { id: string }>(values: unknown[], project: (value: unknown) => T | undefined): T[] {
  const rows = new Map<string, T | undefined>();
  for (const value of values) {
    const row = project(value);
    if (row) rows.set(row.id, rows.has(row.id) ? undefined : row);
  }
  return [...rows.values()].filter(row => row !== undefined);
}

function pendingQuestion(value: unknown) {
  const raw = record(value);
  if (!raw || !matches(raw.id, questionId)) return;
  const question = cappedText(raw.question, 8192);
  if (!question?.trim()) return;
  const step = line(raw.step);
  const askedAt = timestamp(raw.asked_at);
  return { id: raw.id, question, ...(step ? { step } : {}), ...(askedAt ? { askedAt } : {}) };
}

function replyReceipts(events: Data[]) {
  const replies = new Map<string, { step: string; askedAt: string; recordedAt: string; deliveredAt?: string }>();
  for (const event of events) {
    const body = record(event.body);
    const step = line(body?.step);
    if (!step || body?.kind !== 'reply') continue;
    if (event.kind === 'owner_message') {
      const recordedAt = timestamp(body.at);
      const askedAt = timestamp(body.ask_at);
      if (recordedAt && askedAt) {
        const key = JSON.stringify([step, recordedAt]);
        if (!replies.has(key)) replies.set(key, { step, askedAt, recordedAt });
      }
    } else if (event.kind === 'delivered') {
      const messageAt = timestamp(body.msg_at);
      const deliveredAt = timestamp(event.at);
      const reply = messageAt && replies.get(JSON.stringify([step, messageAt]));
      if (reply && deliveredAt && !reply.deliveredAt) reply.deliveredAt = deliveredAt;
    }
  }
  return [...replies.values()];
}

function watchedExecution(raw: Data | undefined, id: string, slug: string) {
  if (raw?.known !== true || raw.work_item !== id || raw.slug !== slug || raw.lock_only === true) return;
  const execution = record(raw.execution);
  const workflowStatus = line(execution?.workflow_status, 64);
  if (!execution || !workflowStatus) return;
  return { execution, workflowStatus };
}

/** The running-job face of one watch snapshot: where it is and what it waits for. */
export function jobState(raw: Data | undefined, id: string, slug: string) {
  const watched = watchedExecution(raw, id, slug);
  if (!watched) return;
  const currentStep = line(watched.execution.current_step);
  const question = pendingQuestion(watched.execution.pending_question);
  const context = contextUsage(record(raw?.progress)?.context);
  return { ...(currentStep ? { currentStep } : {}), ...(context ? { context } : {}),
    ...(question ? { question: question.question.trim().split('\n')[0].slice(0, 200) } : {}) };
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
  const question = pendingQuestion(execution.pending_question);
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
  return { wi: item.id, slug: item.slug, profile: item.profile, workflowStatus, steps, events, replyReceipts: replyReceipts(rawEvents),
    declared_steps: declared.length ? declared : null, ...(currentStep ? { currentStep } : {}),
    ...(updatedAt ? { updatedAt } : {}), ...(question ? { pendingQuestion: question } : {}), ...(context ? { context } : {}) };
}

/**
 * Why a well-formed `pf watch <wi> --once` answer carries no steps to show, in the owner's words: the daemon holds no job
 * or capsule of the work item (`known: false`; the AIHub status says why), it was claimed but its driver wrote no step
 * yet, or the machine running it did not answer (a lock-only relay, polyforge#249 Q3). undefined for an answer of another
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
    const candidate = record(value);
    const { harness, model, effort } = candidate ?? {};
    if (!candidate || Object.keys(candidate).some(key => key !== 'harness' && key !== 'model' && key !== 'effort') ||
        typeof harness !== 'string' || !Object.hasOwn(harnessEfforts, harness) || !matches(model, modelName) ||
        // pf reads a trailing effort word as the effort, so a model ID may not end in one.
        (model.includes(':') && effortWords.has(model.slice(model.lastIndexOf(':') + 1))) ||
        (effort !== undefined && (typeof effort !== 'string' || !harnessEfforts[harness].includes(effort)))) {
      throw refused(400, '模型候选无效，请检查 Harness、模型与 Effort。');
    }
    return `${harness}:${model}${effort ? `:${effort}` : ''}`;
  });
  if (new Set(chain).size !== chain.length) throw refused(400, '模型候选重复。');
  return { step, action: { models: chain.join(',') } };
}

function ownerAck(raw: Data | undefined) {
  if (raw?.status !== 'accepted' || (raw.kind !== 'reply' && raw.kind !== 'message')) return;
  const at = timestamp(raw.at);
  if (!at) return;
  const askAt = timestamp(raw.ask_at);
  const step = line(raw.step);
  const disposition = line(raw.disposition, 64);
  const spawnN = typeof raw.spawn_n === 'number' && Number.isSafeInteger(raw.spawn_n) && raw.spawn_n >= 0 ? raw.spawn_n : undefined;
  return { kind: raw.kind, at, ...(askAt ? { askAt } : {}), ...(step ? { step } : {}),
    ...(spawnN !== undefined ? { spawnN } : {}), ...(typeof raw.delivered === 'boolean' ? { delivered: raw.delivered } : {}),
    ...(disposition ? { disposition } : {}) };
}


/** The login check once pf ran a write: a session that ended meanwhile cannot tell whether pf wrote. */
function verifyWritten(verify: Verify) {
  try { verify(); } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'unknown' });
  }
}

// DAEMON-409 also covers recorded-but-undelivered writes. Recognize only
// documented pre-recording refusals and render controlled text for the client.
function answerRefusal(result: PfRefusal, wi: string): HttpError | undefined {
  const { code, context } = result;
  const detail = line(result.detail, 8192);
  const reason = record(result.extra)?.reason;
  const refuse = (message: string, extra = {}) => pfHttpError(result, message, { write: true, extra });
  if (code === 'DAEMON-409' && typeof reason === 'string') {
    const message = wakeRefusals.get(reason);
    if (message) return refuse(`DAEMON-409: ${message}`, { reason });
  }
  if (code === 'CORE-403' && context === `answer: ${wi} is parked; opening its door was refused, so nothing was recorded:`) {
    return refuse(`${context}\nCORE-403: 当前身份无权恢复工单。`);
  }
  // A failed second wake request can follow the recording of the answer.
  if (context) return;
  if (code === 'DAEMON-400' && detail) return refuse('DAEMON-400: 工单答复参数被拒绝。');
  if (code === 'DAEMON-404' && detail === 'work item is not running on this daemon') return refuse(`DAEMON-404: ${detail}`);
  if (code !== 'DAEMON-409' || !detail) return;
  if (detail.startsWith('execution is disabled on this Cell: ')) return refuse('DAEMON-409: execution is disabled on this Cell: 当前 AIHub 禁用了运行。');
  if (/^driver: the workflow is [a-z_]+; no step agent to talk to$/.test(detail)) return refuse(`DAEMON-409: ${detail}`);
  if (detail.startsWith(`no live driver for work item ${wi}: `)) return refuse(`DAEMON-409: no live driver for work item ${wi}: 当前没有运行步骤。`);
  if (detail === `${wi} is wrapped: no step agent to talk to`) return refuse(`DAEMON-409: ${detail}`);
}

/** The override op's input: the view of `wi`, or one step's change. */
function overrideInput(wi: string, change?: { step: string; action: OverrideAction }) {
  const a = change?.action;
  return { wi, step: change?.step ?? '', models: a && 'models' in a ? a.models : '', clearModels: !!a && 'clearModels' in a,
    skip: !!a && 'skip' in a, unskip: !!a && 'unskip' in a, param: '', clearParam: '', by: '' };
}

/**
 * `pf file create` in process: placed in the routed Cell's mapping, filed, and — for a fresh execution ticket whose
 * lane wants it — its analysis asked for (the notice pf would print about it is no part of the answer). Answers the
 * created work item's JSON.
 */
async function createWork(ctx: OpContext, cli: CliContext, input: { project: string; goal: string; bundle?: string; content: string; suggest?: boolean }) {
  const { project, goal, bundle, content, suggest } = input;
  await checkPlacementProject(cli, 'file create', project);
  const req = { project, goal, content, ...(bundle ? { bundle_name: bundle } : {}), ...(suggest ? { attrs: { prep_lane: 'suggest' } } : {}) };
  const created = jsonOf(await fileCreate(ctx, { req }));
  const id = record(created)?.id;
  // no lane yet: the analysis suggests one
  if (typeof id === 'string' && id && suggest) {
    await analysisEnqueue(ctx, { wiID: id, project });
    return created;
  }
  if (typeof id !== 'string' || !id || !bundle) return created;
  const dir = await stationWorkflowsDir(cli);
  let lane = null;
  if (dir !== null) {
    try {
      const { plan } = await cli.routedCellMapping();
      lane = laneFor(dir, plan, project, bundle);
      // A lane neither built-in nor the workspace's: the AIHub's installed public workflows over this host's lane
      // cache (as pf file create reads it — a lane not cached here reads as missing, i.e. requiring acceptance).
      if (lane === null) {
        const rows = (await (await cli.aihub()).laneInstalls().catch(() => null))?.installs ?? null;
        const installed = installedLanes(rows, laneCacheRoot(dataDir(userHomeDir())));
        if (installed.length) lane = laneFor(dir, plan, project, bundle, installed);
      }
    } catch { lane = null; }
  }
  // a lane that needs no preparation readies the draft at once; one that needs it leaves that to the station
  if (analysisWanted(lane, req)) await analysisEnqueue(ctx, { wiID: id, project });
  else await fileToReady(ctx, { ref: id, status: typeof record(created)?.status === 'string' ? record(created)!.status as string : undefined }).catch(() => undefined);
  return created;
}

/** A work item's name in a request path: its wi_ ID or its slug; undefined for anything else. */
function workRef(raw: string): string | undefined {
  let value: string;
  try { value = decodeURIComponent(raw); } catch { return; }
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
  return byteCapped(value, transcriptFieldCap);
}

/** One `pf watch <wi> --transcript --json` answer (polyforge#287), its fields kept by name and checked by shape. */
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
export function createWorkItemsRoute(pf: Pf, scope: WorkspaceScope,
  /**
   * `listTimeoutMs`: the time limit of the queue and task-list reads (listTimeout); `jobsShareMs`: how long a Cell's ops
   * status read in flight is shared (jobsShare; 0 = never). Tests change them.
   */
  { listTimeoutMs = listTimeout, jobsShareMs = jobsShare }: { listTimeoutMs?: number; jobsShareMs?: number } = {}): RouteHandler {
  const answering = new Set<string>();
  const overriding = new Set<string>();
  /** The Cells with a file create in flight: one at a time per Cell. */
  const creating = new Set<string>();
  /** A GET's end (requestAborted): its pf reads still waiting for a slot leave the queue when its client is gone. */
  const reading = new AsyncLocalStorage<AbortSignal>();

  /** One pf op of the Cell `target.profile` in `target.cwd`: `body` answers the JSON the route reads; a refusal is the outcome. */
  function run(target: Target, op: string, body: (ctx: OpContext, cli: CliContext) => Promise<unknown>, timeout = readTimeout): Promise<Run> {
    if (!isAbsolute(target.cwd) || !isProfile(target.profile)) {
      return Promise.resolve(new PfRefusal(op, { detail: 'pf 的工作目录或 AIHub 无效。', declined: false }));
    }
    return settled(pf.cell(op, { profile: target.profile, cwd: target.cwd }, body, { timeoutMs: timeout, signal: reading.getStore() }));
  }

  /** `pf watch <wi> --once`: the snapshot as its JSON. */
  const watch = (target: Target, wi: string) =>
    run(target, 'watch', async ctx => wire(protocol.WatchSnapshot, await watchOnce(ctx, { wi, after: 0 })));

  /**
   * One page of a pair's summary list (`pf queue --summary`, polyforge#286): its rows in one status ('' every status),
   * from pf's cursor `after` ('' the start), and the cursor of the page after it ('' none). A pf or an AIHub that
   * predates the summary list fails the read; it is never read whole instead.
   */
  async function summaryPage(pair: Scoped, status: string, limit: number, after: string, verify: Verify) {
    // the routed Cell's file is read first: a Cell whose file is gone refuses (DAEMON-404) before any request
    const result = await run(pair, 'queue', async (ctx, cli) => {
      await cli.routedCellMapping();
      return jsonOf(await queue(ctx, { project: pair.project, summary: true, status, limit, after }));
    }, listTimeoutMs);
    verify();
    const raw = decoded(result);
    // Hub's Go slice can be null for an empty result, accompanied by total 0.
    const items = raw?.items === null && raw.total === 0 ? [] : raw?.items;
    const next = raw?.next_cursor;
    if (Array.isArray(items) && (next === '' || matches(next, pfCursor))) {
      return { rows: projectRows(items, value => workRow(value, pair)), next };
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
      let listed = page.rows.filter((row): row is ListedRow => row.createdAt !== undefined);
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
   * The awaiting view: the jobs this host's daemons run whose step waits for the owner's answer, listed from their
   * pairs' running, paused and parked summary lists (one page of `wideLimit` each). Not paged.
   */
  async function awaitingList(pairs: readonly Scoped[], cells: readonly Cell[], actives: readonly ActiveJobs[], verify: Verify) {
    const waiting = new Set(cells.flatMap((cell, index) => (actives[index].jobs ?? []).flatMap(job =>
      job.question ? [JSON.stringify([cell.profile, job.id, job.slug])] : [])));
    const failures = actives.flatMap(active => active.failure ? [active.failure] : []);
    const read = pairs.filter(pair => cells.some((cell, index) => cell.profile === pair.profile &&
      actives[index].jobs?.some(job => job.question && job.project === pair.project)));
    const pages = (await mapLimited(read, pairConcurrency, pair => Promise.all(namedViews.awaiting.map(status =>
      summaryPage(pair, status, wideLimit, '', verify))))).flat();
    const rows = new Map(pages.flatMap(page => page.rows ?? []).flatMap(row =>
      row.createdAt && waiting.has(JSON.stringify([row.profile, row.id, row.slug])) ? [[row.id, row as ListedRow] as const] : []));
    const items = [...rows.values()].sort((a, b) => precedes(placeOf(a), placeOf(b)) ? -1 : 1);
    failures.push(...pages.flatMap(page => page.failure ? [page.failure] : []));
    return { items, next: [] as List[], failures, read: actives.some(active => active.jobs) };
  }

  /**
   * One work item read through its Cell by its wi_ ID or its slug (pf file show takes either); foreign when its project
   * lies outside the Cell's projects in scope.
   */
  async function findWork(cell: Cell, ref: string, verify: Verify): Promise<Found> {
    const result = await run(cell, 'file show', async ctx => jsonOf((await fileShow(ctx, { ref, deps: false })).wi));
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
    if (found.foreign) throw new HttpError(403, workOutOfScope);
    const failed = (failure: ReadFailure) => ({ status: null, error: watchUnavailable, ...failureReport([failure], watchUnavailable) });
    if (!found.item) {
      if (found.failure) return failed(found.failure);
      throw new HttpError(404, workMissing);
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
        const started = { at: now, read: run(cell, 'ops status', async ctx => jsonOf(await opsStatus(ctx))), signal: mine };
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
    }).slice(0, 200) };
  }

  /** The Cell's daemon jobs in scope, each with its current step and open question. */
  async function activeJobs(cell: Cell, verify: Verify) {
    const daemon = await daemonJobs(cell, verify);
    if (!daemon.jobs) return daemon;
    // One snapshot per job names its step and question; ops status carries neither.
    const states = await Promise.all(daemon.jobs.slice(0, watchedJobs).map(job =>
      watch(cell, job.id).then(result => {
        verify();
        return jobState(decoded(result), job.id, job.slug);
      })));
    return { ...daemon, jobs: daemon.jobs.map((job, index) => ({ ...job, ...states[index], context: states[index]?.context ?? job.context })) };
  }
  type ActiveJobs = Awaited<ReturnType<typeof activeJobs>>;

  /** How many jobs in scope run or wait for an answer: one ops status per Cell. */
  async function running(cells: Cell[], verify: Verify) {
    const daemons = await mapLimited(cells, pairConcurrency, cell => daemonJobs(cell, verify));
    const report = failureReport(daemons.flatMap(daemon => daemon.failure ? [daemon.failure] : []), jobsUnavailable);
    const failed = cells.filter((_, index) => !daemons[index].jobs);
    if (failed.length === cells.length) return { running: null, error: jobsUnavailable, ...report };
    return { running: daemons.reduce((sum, daemon) => sum + (daemon.jobs?.filter(job => activeJobStatuses.has(job.status)).length ?? 0), 0),
      ...(failed.length ? { error: `无法读取 ${failed.map(cell => cell.profile).join('、')} 的运行工单。` } : {}), ...report };
  }

  async function cards(cells: Cell[], verify: Verify) {
    const actives = await mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify));
    const report = failureReport(actives.flatMap(active => active.failure ? [active.failure] : []), jobsUnavailable);
    const failed = cells.filter((_, index) => !actives[index].jobs);
    if (failed.length === cells.length) return { pfPresent: true, cards: null, error: jobsUnavailable, ...report };
    // Goals come from the unfinished summary lists of the pairs that have jobs only (a running job's work item is
    // unfinished): the first `wideLimit` of each status.
    const wanted = distinctPairs(cells.flatMap((cell, index) => [...new Set(actives[index].jobs?.map(job => job.project))]
      .map(project => ({ workspace: cell.cwd, profile: cell.profile, project }))));
    const pages = await mapLimited(wanted, pairConcurrency, pair => Promise.all(unfinished.map(status =>
      summaryPage(pair, status, wideLimit, '', verify))));
    verify();
    const listed = new Map(pages.flat().flatMap(page => page.rows ?? []).map(item => [`${item.profile}\n${item.id}`, item]));
    return { pfPresent: true, cards: cells.flatMap((cell, index) => (actives[index].jobs ?? []).map(
      ({ id, slug, project, status, model, context, currentStep, question }) => {
        const item = listed.get(`${cell.profile}\n${id}`);
        return { job: { wi: id, slug, status, profile: cell.profile, project },
          ...(item?.slug === slug && item.goal ? { goal: item.goal } : {}),
          ...(currentStep ? { currentStep } : {}), ...(question ? { question } : {}),
          ...(model ? { model } : {}), ...(context ? { context } : {}) };
      })),
    ...(failed.length ? { error: `无法读取 ${failed.map(cell => cell.profile).join('、')} 的运行工单。` } : {}), ...report };
  }

  /**
   * One page of every pair's work items in the view, the latest by creation first, each with the current step of the
   * job its Cell's daemon runs and `awaiting` when that job waits for the owner's answer. `cursor`: a previous page's
   * `nextCursor`, absent for the first page. `nextCursor` is absent once every list is read to its end. A list whose
   * read failed is named in `unavailable` and left out of the pages after; when every read failed there is no page.
   */
  async function listing(selected: Pair[], view: QueueView, cursor: string | null, verify: Verify) {
    const pairs = distinctPairs(selected);
    const cells = cellsOf(selected);
    const statuses = viewStatuses(view) ?? [];
    const lists = cursor === null ? pairs.flatMap(pair => statuses.map(status => ({ pair, status, after: '' })))
      : decodeCursor(cursor, view, pairs);
    // A view of ended work items has no job to show a step or a question of.
    const jobsRead = statuses.every(status => (finished as readonly string[]).includes(status)) ? Promise.resolve(cells.map(() => ({ jobs: [] })))
      : mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify));
    const [actives, page] = await Promise.all([jobsRead,
      view === 'awaiting' ? jobsRead.then(actives => awaitingList(pairs, cells, actives, verify)) : pagedList(lists, verify)]);
    verify();
    const jobs = new Map(cells.flatMap((cell, index) => (actives[index].jobs ?? []).map(job =>
      [JSON.stringify([cell.profile, job.id, job.slug]), job] as const)));
    const items = page.items.map(item => {
      const job = jobs.get(JSON.stringify([item.profile, item.id, item.slug]));
      return { ...item, ...(job?.currentStep ? { currentStep: job.currentStep } : {}), ...(job?.question ? { awaiting: true } : {}) };
    });
    const report = failureReport(page.failures, workUnavailable);
    if (!page.read && page.failures.length) return { items: [], unavailable: view === 'awaiting' ? jobsUnavailable : workUnavailable, ...report };
    const failed = [...new Set(page.failures.map(failure => failure.where))];
    return { items, ...(page.next.length ? { nextCursor: encodeCursor(view, page.next) } : {}),
      ...(failed.length ? { unavailable: `无法读取 ${failed.join('、')} 的工单。` } : {}), ...report };
  }

  /** Every Cell's task list (`pf task list` takes no status or limit: the whole list), or why it could not be read. */
  async function tasks(cells: Cell[], verify: Verify) {
    const lists = await mapLimited(cells, pairConcurrency, async cell => {
      const result = await run(cell, 'task list', async ctx => jsonOf(await taskList(ctx)), listTimeoutMs);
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
    if (unavailable) throw new HttpError(503, dispatchUnavailable);
    if (foreign) throw new HttpError(403, workOutOfScope);
    if (!item) throw new HttpError(404, workMissing);
    const result = await run(cell, 'override', async ctx => jsonOf((await overrideOp(ctx, overrideInput(wi))).raw));
    verify();
    if (declined(result)) {
      const message = pfMessage(result);
      if (message) throw pfHttpError(result, message, { write: true });
    }
    const view = decoded(result);
    const posture = line(view?.posture, 64);
    if (!view || view.work_item !== wi || !posture || !Array.isArray(view.steps)) throw new HttpError(503, dispatchUnavailable);
    return { view: { wi, posture, steps: view.steps.slice(0, 200).flatMap(row => overrideRow(row) ?? []) } };
  }

  /** The write preflight of answer and override: the item exists and its project is in scope. */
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
      const result = await run(cell, 'override write', async ctx => jsonOf((await overrideOp(ctx, overrideInput(wi, change))).raw), writeTimeout);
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
      throw new HttpError(502, overrideUnknown, { ok: false, outcome: 'unknown' });
    } finally { overriding.delete(wi); }
  }

  /**
   * One `pf file create`: the title as --goal, the goal text (what to deliver and how to accept it) as the body.
   * A lane makes it an execution ticket the daemon can claim; without one it is only registered.
   */
  async function create(pair: Scoped, input: Data, verify: Verify) {
    const { goal, content, bundle, suggest } = input as { goal: string; content: string; bundle?: string; suggest?: boolean };
    if (creating.has(pair.profile)) throw refused(409, '已有工单正在创建，请稍候。');
    creating.add(pair.profile);
    try {
      const result = await run(pair, 'file create', (ctx, cli) => createWork(ctx, cli, { project: pair.project, goal: goal.trim(), bundle, content, suggest: suggest === true }),
        writeTimeout);
      verifyWritten(verify);
      const created = workRow(decoded(result), pair);
      if (created) return { ok: true, item: created };
      const refusal = writeRefusal(result, 'file create');
      if (refusal) throw refusal;
      const detail = pfMessage(result);
      throw new HttpError(502, detail ? `${createUnknown}（pf：${detail}）` : createUnknown, { ok: false, outcome: 'unknown' });
    } finally { creating.delete(pair.profile); }
  }

  async function answer(cell: Cell, input: Data, verify: Verify) {
    const { wi, text } = input as { wi: string; text: string };
    if (answering.has(wi)) throw refused(409, '此工单已有答复正在处理。');
    answering.add(wi);
    try {
      await writable(cell, wi, verify);
      const result = await run(cell, 'answer', async ctx => jsonOf((await answerOp(ctx, { wi, text })).raw), answerTimeout);
      verifyWritten(verify);
      if (!(result instanceof PfRefusal)) {
        const ack = ownerAck(decoded(result));
        if (ack) return { ok: true, ack };
      } else if (declined(result)) {
        const refusal = answerRefusal(result, wi);
        if (refusal) throw refusal;
      }
      throw new HttpError(502, answerUnknown, { ok: false, outcome: 'unknown' });
    } finally { answering.delete(wi); }
  }

  /** `pf watch <wi> --transcript`: the item's project is checked first. */
  async function transcript(cell: Cell, wi: string, selection: TranscriptSelection, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw new HttpError(503, transcriptUnavailable);
    if (foreign) throw new HttpError(403, workOutOfScope);
    if (!item) throw new HttpError(404, workMissing);
    const s = selection;
    const result = await run(cell, 'watch transcript', async ctx => jsonOf(await watchTranscript(ctx, {
      wi, step: s.step ?? '', round: BigInt(s.round ?? 0), spawn: BigInt(s.spawn ?? 0), after: BigInt(s.after ?? 0), limit: Number(s.limit ?? 200),
      maxChars: 4000,
    })));
    verify();
    if (declined(result) && result.code === 'CORE-404') return { transcript: null, unavailable: transcriptNoCapsule };
    if (declined(result) && result.code === 'DAEMON-400') throw pfHttpError(result, pfMessage(result) ?? '步骤记录的选择参数无效。', { write: true });
    const page = transcriptPage(decoded(result), wi);
    if (!page) throw new HttpError(503, transcriptUnavailable);
    return { transcript: page };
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
    if (!pairs) throw new HttpError(503, scopeUnavailable);
    const cell = cellsOf(pairs).find(candidate => candidate.profile === profile);
    if (!cell) throw new HttpError(403, cellOutOfScope);
    return cell;
  }

  /**
   * A person's decision on a work item waiting on its answers (`pf file analysis confirm|answer` in process): confirm
   * accepts every recommendation, answer records the text and starts an update round; approve is the maintainer's
   * approval of an AI-started ticket (the AIHub decides who may give it).
   */
  async function prep(cell: Cell, input: Data, verify: Verify) {
    const { wi, action, text, approve, bundle } = input as { wi: string; action: 'confirm' | 'answer'; text?: string; approve?: boolean; bundle?: string };
    await writable(cell, wi, verify);
    const result = action === 'confirm'
      ? await run(cell, 'file analysis confirm', async ctx => {
        // a version ticket's confirm binds the release lane once the release gate holds (the AIHub lets a maintainer only)
        if (releasePlanOf((await ctx.hub.getWorkItem(wi)).attrs).plan !== null) {
          const r = await fileReleaseConfirm(ctx, { ref: wi, now: Date.now() });
          if (r.raw === null) {
            throw new PfError('CORE-409', r.check.result.pass
              ? `版本票在 ${r.check.ticket.status}，不在待人回答：发版门禁交给维护者之后才能确认`
              : `发版门禁没有通过，什么都没有改：\n${renderGateSection(r.check.result, new Date().toISOString())}`);
          }
          return jsonOf(r.raw);
        }
        return jsonOf(await fileAnalysisConfirm(ctx, { ref: wi, approve: approve === true, ...(bundle ? { bundle } : {}) }));
      }, writeTimeout)
      : await run(cell, 'file analysis answer', async ctx => {
        const r = await fileAnalysisAnswer(ctx, { ref: wi, answer: text ?? '', approve: approve === true, ...(bundle ? { bundle } : {}) });
        return { state: r.state, ...(r.taskID ? { task_id: r.taskID } : {}) };
      }, writeTimeout);
    verifyWritten(verify);
    if (result instanceof PfRefusal) throw pfHttpError(result, pfMessage(result) ?? '准备期操作被拒绝。', { write: true });
    return { ok: true, action };
  }

  async function write(kind: string, input: Data, verify: Verify) {
    if (kind === 'prep') {
      const { wi, action, text, approve, bundle } = input;
      if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'action', 'text', 'approve', 'bundle'].includes(key)) || !matches(wi, workItemId) ||
          (bundle !== undefined && !matches(bundle, bundleName)) ||
          (action !== 'confirm' && action !== 'answer') || (approve !== undefined && typeof approve !== 'boolean') ||
          (action === 'answer' && (typeof text !== 'string' || text.length > 16_000 || !text.isWellFormed() || !text.trim() || textControls.test(text))) ||
          (action === 'confirm' && text !== undefined)) {
        throw refused(400, '工单 ID、操作或回答正文无效。');
      }
      return prep(await cellFor(input.profile, workspaceParam(input.workspace), verify), input, verify);
    }
    if (kind === 'answer') {
      const { wi, profile, text } = input;
      if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'text'].includes(key)) || !matches(wi, workItemId) ||
          typeof text !== 'string' || text.length > 16_000 || !text.isWellFormed() || !text.trim() || textControls.test(text)) {
        throw refused(400, '工单 ID 或答复正文无效。');
      }
      return answer(await cellFor(profile, workspaceParam(input.workspace), verify), input, verify);
    }
    if (kind === 'override') {
      if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'step', 'action', 'models'].includes(key)) ||
          !matches(input.wi, workItemId)) {
        throw refused(400, '派发设置参数无效。');
      }
      const change = overrideChange(input);
      return override(await cellFor(input.profile, workspaceParam(input.workspace), verify), input.wi as string, change, verify);
    }
    const { goal, content, bundle, profile, project, workspace, suggest } = input;
    if (Object.keys(input).some(key => !['goal', 'content', 'bundle', 'profile', 'project', 'workspace', 'suggest'].includes(key)) ||
        (suggest !== undefined && (typeof suggest !== 'boolean' || (suggest && bundle !== undefined))) ||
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

  const handle: RouteHandler = async (req, res, url, { verify }) => {
    const route = /^\/api\/polyforge\/(work-items|tasks|cards|running|watch|answer|prep|override|transcript)(?:\/([^/]+))?$/.exec(url.pathname);
    if (!route) return false;
    const [, kind, id] = route;
    if (id && kind !== 'work-items' && kind !== 'tasks') return false;
    const writing = req.method === 'POST' && (kind === 'answer' || kind === 'prep' || kind === 'override' || (kind === 'work-items' && !id));
    if (!writing && (req.method !== 'GET' || kind === 'answer' || kind === 'prep')) throw new HttpError(405, 'Method not allowed.');
    const query = url.searchParams;
    if (writing) {
      let answered: Data;
      try {
        verify();
        if ([...query.keys()].length) throw new HttpError(400, '查询参数无效。');
        const input = await readJson(req, kind === 'answer' || kind === 'prep' ? answerBodyCap : kind === 'override' ? 4096 : createBodyCap);
        verify();
        answered = await write(kind, input, verify);
      } catch (error) { throw writeError(error); }
      json(res, 200, answered);
      return true;
    }
    verify();
    const single = id || kind === 'watch' || kind === 'override' || kind === 'transcript';
    const allowed = kind === 'transcript' ? ['workspace', 'profile', 'wi', 'step', 'round', 'spawn', 'after', 'limit']
      : kind === 'watch' || kind === 'override' ? ['workspace', 'profile', 'wi']
      : id ? ['workspace', 'profile'] : kind === 'work-items' ? ['workspace', 'profile', 'project', 'status', 'cursor']
        : ['workspace', 'profile', 'project'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw refused(400, '查询参数无效。');
    }
    const view = query.get('status') ?? 'active';
    if (!viewStatuses(view)) throw refused(400, '工单状态筛选无效。');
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
      if (kind === 'transcript') {
        json(res, 200, await transcript(cell, wi as string, selection, verify));
      } else if (kind === 'override') {
        json(res, 200, await dispatchView(cell, wi as string, verify));
      } else if (kind === 'watch') {
        json(res, 200, await watchRead(cell, wi as string, verify));
      } else if (kind === 'tasks') {
        const result = await run(cell, 'task show', async ctx => jsonOf(await taskShow(ctx, { id: id! })));
        verify();
        if (declined(result) && result.code === 'DAEMON-404') throw new HttpError(404, '未找到此任务。');
        const value = decoded(result);
        if (!value || value.id !== id) throw new HttpError(503, taskUnavailable);
        const owner = record(value.spec)?.project;
        if (!isProject(owner) || !cell.projects.includes(owner)) throw new HttpError(403, '任务所属项目不属于此工作空间。');
        const task = taskRow(value, cell, true);
        if (!task) throw new HttpError(503, taskUnavailable);
        const content = cappedText(value.report, bodyCap);
        json(res, 200, { task: { ...task, ...(content ? { content } : {}) } });
      } else {
        const { item, value, unavailable, foreign } = await findWork(cell, ref as string, verify);
        if (foreign) throw new HttpError(403, workOutOfScope);
        if (!item) throw new HttpError(unavailable ? 503 : 404, unavailable ? workUnavailable : workMissing);
        const content = cappedText(value?.content, bodyCap);
        // Host login cookie only, as every route here: a step agent never holds one, so it cannot read these comments
        // through the host (its own AIHub reads go through the station).
        const comments = workComments(value?.comments);
        // Read only once the project is known to be in scope; a failure leaves the detail whole and says why.
        const read = await run(cell, 'file note list', async ctx => wire(api.RunNotesList, await fileNoteList(ctx, { ref: item.id })));
        verify();
        const listed = decoded(read);
        const notes = workNotes(listed?.notes);
        const predates = read instanceof PfRefusal && (read.code === 'HTTP-404' || read.code === 'HTTP-405');
        const reason = listed ? undefined : predates ? 'AIHub 的版本还没有运行记录' : pfMessage(read);
        const noteFields = listed ? (notes ? { notes } : {}) : { notesError: reason ? `${notesUnavailable}：${reason}。` : `${notesUnavailable}。` };
        json(res, 200, { item: { ...item, ...(content !== undefined ? { content } : {}), ...(comments ? { comments } : {}), ...noteFields } });
      }
      return true;
    }

    const pairs = await scopePairs(scope, workspace);
    verify();
    const empty = kind === 'cards' ? { pfPresent: null, cards: null } : kind === 'running' ? { running: null }
      : { [kind === 'tasks' ? 'tasks' : 'items']: [] };
    if (!pairs?.length) {
      // `unconfigured`: the scope was read and no workspace links an AIHub · 项目 yet, an empty state rather than a failure.
      json(res, 200, { ...empty, pairs: pairs ?? [], unavailable: pairs ? noPairs : scopeUnavailable, ...(pairs ? { unconfigured: true } : {}) });
      return true;
    }
    const selected = pairs.filter(pair => (profile === null || pair.profile === profile) && (project === null || pair.project === project));
    if (!selected.length) throw new HttpError(403, project === null ? cellOutOfScope : pairOutOfScope);
    const cells = cellsOf(selected);
    const body = kind === 'cards' ? await cards(cells, verify) : kind === 'running' ? await running(cells, verify)
      : kind === 'tasks' ? await tasks(cells, verify) : await listing(selected, view, cursor, verify);
    verify();
    json(res, 200, { ...body, pairs });
    return true;
  };
  return (req, res, url, ctx) => req.method === 'GET' ? reading.run(requestAborted(res), () => handle(req, res, url, ctx)) : handle(req, res, url, ctx);
}
