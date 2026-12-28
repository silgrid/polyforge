import { isCandidateParts, readCandidate } from '../../index.ts';
import type { WorkItemDisplayStatus } from '../../card-status.ts';
import type {
  CardsReply, JobCandidate, JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchView, ListFailure, NoteKind, Output, TaskRow,
} from './contract.ts';
import { record } from './wire.ts';

export const validWorkItem = (value: unknown): value is string => typeof value === 'string' && /^wi_[A-Za-z0-9]{1,64}$/.test(value);
const line = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(value);
const words = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
/** A UTC time as pf and the AIHub write it: 2026-12-04T19:15:00Z, fractions of a second allowed. */
export const isoTime = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));
export const validStep = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);

export function parseCandidate(value: string): JobCandidate | undefined {
  const read = readCandidate(value.trim());
  if (!read.ok) return;
  const candidate = { harness: read.harness, model: read.model, ...(read.effort ? { effort: read.effort } : {}) };
  return isCandidateParts(candidate) ? candidate : undefined;
}

/** The lane's declared steps in order, each with its recorded status (`pending` before it starts). */
export function workflowSteps(detail: JobDetail): JobDetail['steps'] {
  const steps = new Map<string, JobDetail['steps'][number]>();
  for (const { id } of detail.declaredSteps ?? []) steps.set(id, { name: id, status: 'pending' });
  for (const step of detail.steps) steps.set(step.name, step);
  return [...steps.values()];
}

/** undefined without a readable reason; an unreadable detail is dropped. */
export function listFailure(data: Record<string, unknown>): ListFailure | undefined {
  const { reason, detail } = data;
  if (!line(reason, 2_000)) return;
  return { reason, ...(words(detail, 200_000) ? { detail } : {}) };
}

export function jobList(data: Record<string, unknown>): Output<'jobs'> {
  const reply = data as CardsReply;
  return reply.cards || reply.unconfigured ? reply : { ...reply, cards: null, error: reply.error ?? '无法读取工单列表。' };
}

/** `in_progress` comes from older hosts. */
export const runningTask = (status: string) => status === 'running' || status === 'in_progress';

/** How long a task took, or has run so far while it runs; undefined when its times do not say. */
export function taskElapsed(task: Pick<TaskRow, 'status' | 'startedAt' | 'endedAt' | 'wallMs'>, now = Date.now()): number | undefined {
  if (task.wallMs) return task.wallMs;
  if (!task.startedAt) return;
  const end = task.endedAt ? Date.parse(task.endedAt) : runningTask(task.status) ? now : undefined;
  return end === undefined ? undefined : end - Date.parse(task.startedAt);
}

export type TicketBrief = { what: string; why: string; after: string };

/** 通过, 改后通过, 退回, or waived by the owner (免审查). */
export type ReviewVerdict = 'pass' | 'revise' | 'reject' | 'waived';
/** A ticket's `## 方案审查` section: its verdict and its text as written (for waived, the owner's words). */
export type TicketReview = { verdict: ReviewVerdict; text: string };

/**
 * `POST /api/polyforge/prep {wi, profile, workspace?, action, approve?}`: submit confirms a ticket and submits it in
 * one call (again: a retry, from ready too); confirm is a version ticket's release confirmation, or a confirmation
 * that does not submit; close closes a ticket in `awaiting_check` as done. approve is sent only for a ticket that needs
 * a maintainer's approval (`WorkRow.approval`).
 */
export type PrepAction = 'confirm' | 'submit' | 'close';
export type SubmitReply = { ok: true; action: 'submit'; state: 'claimed' | 'queued'; queuedReason?: string };
/**
 * Where a submit was refused: `before_ready`, the ticket is unchanged (no acceptance, no permission, edited meanwhile);
 * `after_ready`, the ticket is ready and only the claim was refused (an unfinished predecessor, the engine down).
 */
export type SubmitStage = 'before_ready' | 'after_ready';
export type SubmitRefusal = { stage: SubmitStage; reason: string; code?: string };

/** undefined for any other failure: its outcome is unknown. */
export function submitRefusal(data: Record<string, unknown>): SubmitRefusal | undefined {
  const { stage, error, code } = data;
  if (data.ok !== false || data.outcome !== 'refused' || (stage !== 'before_ready' && stage !== 'after_ready') || !words(error, 2_000)) return;
  return { stage, reason: error, ...(line(code) ? { code } : {}) };
}

/** A work item (`slug`, `bundle` its lane, `currentStep`, `childCount`) or a task (`summary`, `model`, its times). */
export type WorkRow = {
  id: string; project: string; goal: string; status: string; displayStatus?: WorkItemDisplayStatus; profile: string; slug?: string;
  /** The wire's `bundle_name`. */
  bundle?: string;
  /** A work item's detail: why it is in its display status, as its card says it. */
  displayReason?: string;
  summary?: string; content?: string; updatedAt?: string; currentStep?: string; model?: string; startedAt?: string; endedAt?: string;
  wallMs?: number;
  /** How many work items name it their parent (the AIHub's summary row); absent: none known. */
  childCount?: number;
  /** Who started it: human, ai or butler; absent: not sent. */
  source?: string;
  /** Its confirm needs a maintainer's approval (the host applies pf's rule to its source and executor). */
  approval?: true;
  /** A milestone's version ticket: the milestone it releases (its confirmation is a maintainer's release confirmation). */
  version?: string;
  /** A work item waiting on a person: the three plain-language lines its body carries. */
  brief?: TicketBrief;
  review?: TicketReview;
  /** 「前置被搁置」: the dependency blockers parked for a person (the slugs). */
  blockerParked?: string[];
  /** A work item's detail: in time order; absent: none. */
  comments?: WorkComment[];
  /** A work item's detail: oldest first; absent: none. */
  notes?: WorkNote[];
  /** A work item's detail: why its run notes could not be read. */
  notesError?: string;
};
/** `state` is the wrap's mark, `markReason` its reason. */
export type WorkNote = {
  id: string; kind: NoteKind; state: string; title: string; notedAt: string; body?: string; evidence?: string; step?: string; round?: number;
  markReason?: string;
};
export type WorkComment = { id: string; author: string; body: string; createdAt: string; replyTo?: string };

export function workRow(value: unknown, task: boolean): WorkRow {
  const { id, project, goal, status, profile, content, updatedAt, summary, model, startedAt, endedAt, wallMs, bundle_name: bundle, ...item } =
    value as WorkRow & { bundle_name?: string };
  const row = { id, project, goal, status, profile, content, updatedAt };
  return task ? { ...row, summary, model, startedAt, endedAt, wallMs } : { ...row, ...item, bundle };
}

/**
 * One page of a list. `unavailable` names the pairs (or Cells) that could not be read, `failure` the host's reason; the
 * rows of the others are listed. `next`: the cursor of the page after it (work items only; none at the end).
 */
export type WorkListing = { rows: WorkRow[]; next?: string; unavailable?: string; failure?: ListFailure };

/**
 * A page of `GET /api/polyforge/(work-items|tasks)`, read after `cursor`. A later page no list could read is no page: it
 * fails with the host's reason, so reading it again retries.
 */
export function workListing(data: Record<string, unknown>, task: boolean, cursor?: string): WorkListing {
  const { items, tasks, unavailable, nextCursor } = data as { items: unknown[]; tasks: unknown[]; unavailable?: string; nextCursor?: string };
  if (cursor && nextCursor === cursor) throw new Error('主机返回了无效的列表。');
  const rows = (task ? tasks : items).map(value => workRow(value, task));
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('主机返回了重复的记录标识。');
  const failure = unavailable !== undefined ? listFailure(data) : undefined;
  if (cursor && unavailable !== undefined && !rows.length) throw new Error(failure?.reason ?? (unavailable || '无法读取更多工单。'));
  return { rows, ...(nextCursor ? { next: nextCursor } : {}), ...(unavailable !== undefined ? { unavailable } : {}),
    ...(failure ? { failure } : {}) };
}

type WatchStatus = Omit<JobDetail, 'status' | 'declaredSteps'> & {
  profile?: string; lockOnly?: boolean; workflowStatus: string; declared_steps?: JobDetail['declaredSteps'] | null;
};

export function jobDetail(data: Record<string, unknown>, wi: string, profile: string): JobDetail | null {
  const { profile: cell, lockOnly, workflowStatus, declared_steps: declaredSteps, events, ...detail } = record(data.status) as WatchStatus;
  if (data.error !== undefined || detail.wi !== wi || (cell !== undefined && cell !== profile) || lockOnly) return null;
  return { ...detail, status: workflowStatus, ...(declaredSteps ? { declaredSteps } : {}), ...(events ? { events: events.slice(-40) } : {}) };
}

export function jobDispatchView(data: Record<string, unknown>, wi: string): JobDispatchView | null {
  const view = data.view as JobDispatchView | undefined;
  return view?.wi === wi ? view : null;
}

export function jobDispatchResult(data: Record<string, unknown>): JobDispatchResult | null {
  return data.ok === true && data.result ? data.result as JobDispatchResult : null;
}

export function jobDispatchChange(value: unknown): JobDispatchChange {
  const { action, models, ...rest } = record(value);
  if (Object.keys(rest).length) throw new Error('派发设置参数无效。');
  if ((action === 'skip' || action === 'unskip' || action === 'clear-models') && models === undefined) return { action };
  if (action === 'models' && Array.isArray(models) && models.length >= 1 && models.length <= 8 && models.every(isCandidateParts)) {
    return { action, models };
  }
  throw new Error('派发设置参数无效。');
}

/**
 * The workstation marks `outcome: 'refused'` only when nothing was recorded, and words why. Any other failure leaves
 * the outcome unknown.
 */
export function jobRefusal(data: Record<string, unknown>): string | undefined {
  const { error } = data;
  return data.ok === false && data.outcome === 'refused' && words(error, 2_000) ? error : undefined;
}
