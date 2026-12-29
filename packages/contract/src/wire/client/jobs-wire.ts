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
export const isoTime = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));
export const validStep = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);

export function parseCandidate(value: string): JobCandidate | undefined {
  const read = readCandidate(value.trim());
  if (!read.ok) return;
  const candidate = { harness: read.harness, model: read.model, ...(read.effort ? { effort: read.effort } : {}) };
  return isCandidateParts(candidate) ? candidate : undefined;
}

export function workflowSteps(detail: JobDetail): JobDetail['steps'] {
  const steps = new Map<string, JobDetail['steps'][number]>();
  for (const { id } of detail.declaredSteps ?? []) steps.set(id, { name: id, status: 'pending' });
  for (const step of detail.steps) steps.set(step.name, step);
  return [...steps.values()];
}

export function listFailure(data: Record<string, unknown>): ListFailure | undefined {
  const { reason, detail } = data;
  if (!line(reason, 2_000)) return;
  return { reason, ...(words(detail, 200_000) ? { detail } : {}) };
}

export function jobList(data: Record<string, unknown>): Output<'jobs'> {
  const reply = data as CardsReply;
  return reply.cards || reply.unconfigured ? reply : { ...reply, cards: null, error: reply.error ?? '无法读取工单列表。' };
}

export const runningTask = (status: string) => status === 'running' || status === 'in_progress';

export function taskElapsed(task: Pick<TaskRow, 'status' | 'startedAt' | 'endedAt' | 'wallMs'>, now = Date.now()): number | undefined {
  if (task.wallMs) return task.wallMs;
  if (!task.startedAt) return;
  const end = task.endedAt ? Date.parse(task.endedAt) : runningTask(task.status) ? now : undefined;
  return end === undefined ? undefined : end - Date.parse(task.startedAt);
}

export type TicketBrief = { what: string; why: string; after: string };

export type ReviewVerdict = 'pass' | 'revise' | 'reject' | 'waived';
export type TicketReview = { verdict: ReviewVerdict; text: string };

export type PrepAction = 'confirm' | 'submit' | 'close';
export type SubmitReply = { ok: true; action: 'submit'; state: 'claimed' | 'queued'; queuedReason?: string };
export type SubmitStage = 'before_ready' | 'after_ready';
export type SubmitRefusal = { stage: SubmitStage; reason: string; code?: string };

export function submitRefusal(data: Record<string, unknown>): SubmitRefusal | undefined {
  const { stage, error, code } = data;
  if (data.ok !== false || data.outcome !== 'refused' || (stage !== 'before_ready' && stage !== 'after_ready') || !words(error, 2_000)) return;
  return { stage, reason: error, ...(line(code) ? { code } : {}) };
}

export type WorkRow = {
  id: string; project: string; goal: string; status: string; displayStatus?: WorkItemDisplayStatus; profile: string; slug?: string;
  bundle?: string;
  displayReason?: string;
  summary?: string; content?: string; updatedAt?: string; currentStep?: string; model?: string; startedAt?: string; endedAt?: string;
  wallMs?: number;
  childCount?: number;
  source?: string;
  approval?: true;
  version?: string;
  brief?: TicketBrief;
  review?: TicketReview;
  blockerParked?: string[];
  jira?: WorkJira;
  comments?: WorkComment[];
  thread?: ThreadComment[];
  notes?: WorkNote[];
  notesError?: string;
};
/** All empty while the issue is being filed; `error` says why it could not be filed, or with a `key` why the last change did not reach it. */
export type WorkJira = { key: string; url: string; error: string };
export type WorkNote = {
  id: string; kind: NoteKind; state: string; title: string; notedAt: string; body?: string; evidence?: string; step?: string; round?: number;
  markReason?: string;
};
export type WorkComment = { id: string; author: string; body: string; createdAt: string; replyTo?: string };
export type ThreadComment = { id: string; author: string; body: string; createdAt: string; aiDrafted?: true; replyTo?: string };

type ThreadCommentAnswer = {
  id: string; author_name: string; body: string; created_at: string; ai_drafted?: boolean; reply_to?: string;
};

export const threadComment = (row: ThreadCommentAnswer): ThreadComment => ({
  id: row.id, author: row.author_name, body: row.body, createdAt: row.created_at,
  ...(row.ai_drafted && { aiDrafted: true }), ...(row.reply_to && { replyTo: row.reply_to }),
});

export function workRow(value: unknown, task: boolean): WorkRow {
  const { id, project, goal, status, profile, content, updatedAt, summary, model, startedAt, endedAt, wallMs, bundle_name: bundle, ...item } =
    value as WorkRow & { bundle_name?: string };
  const row = { id, project, goal, status, profile, content, updatedAt };
  return task ? { ...row, summary, model, startedAt, endedAt, wallMs } : { ...row, ...item, bundle };
}

export type WorkListing = { rows: WorkRow[]; next?: string; unavailable?: string; failure?: ListFailure };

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

export function jobRefusal(data: Record<string, unknown>): string | undefined {
  const { error } = data;
  return data.ok === false && data.outcome === 'refused' && words(error, 2_000) ? error : undefined;
}
