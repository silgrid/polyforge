import { contextUsage } from '@polyforge/shared';
import type {
  JobAnswerResult, JobCandidate, JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchStep, JobDispatchView, JobQuestion,
  JobReplyReceipt, JobRow, ListFailure, NoteKind, Output, TaskRow,
} from './contract.ts';
import { isCount, record } from './wire.ts';

export const validWorkItem = (value: unknown): value is string => typeof value === 'string' && /^wi_[A-Za-z0-9]{1,64}$/.test(value);
export const validProfile = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
const line = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(value);
const words = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
export const validOwnerText = (value: unknown): value is string => words(value, 16_000);
/** A UTC time as pf and the AIHub write it: 2026-12-04T19:15:00Z, fractions of a second allowed. */
export const isoTime = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));
export const validStep = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);

/** pf's closed harness set and the efforts each accepts (internal/common/harness). */
export const harnessEfforts: Readonly<Record<JobCandidate['harness'], readonly string[]>> = {
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
};
const modelId = /^[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}$/;

/** Parse `<harness>:<model>[:<effort>]` the way pf does: a trailing word of the harness's effort set is the effort. */
export function parseCandidate(value: string): JobCandidate | undefined {
  const [harness, ...rest] = value.trim().split(':');
  if (harness !== 'pi' && harness !== 'claude') return;
  let model = rest.join(':');
  let effort: string | undefined;
  const last = rest.at(-1);
  if (rest.length > 1 && last && harnessEfforts.pi.includes(last)) {
    if (!harnessEfforts[harness].includes(last)) return;
    effort = last;
    model = rest.slice(0, -1).join(':');
  }
  return validCandidate({ harness, model, ...(effort ? { effort } : {}) }) ? { harness, model, ...(effort ? { effort } : {}) } : undefined;
}

export function validCandidate(value: unknown): value is JobCandidate {
  const { harness, model, effort, ...rest } = record(value);
  return (harness === 'pi' || harness === 'claude') && typeof model === 'string' && modelId.test(model) && !Object.keys(rest).length &&
    !(model.includes(':') && harnessEfforts.pi.includes(model.slice(model.lastIndexOf(':') + 1))) &&
    (effort === undefined || (typeof effort === 'string' && harnessEfforts[harness].includes(effort)));
}

/** The lane's declared steps in order, each with its recorded status (`pending` before it starts). */
export function workflowSteps(detail: JobDetail): JobDetail['steps'] {
  const steps = new Map<string, JobDetail['steps'][number]>();
  for (const { id } of detail.declaredSteps ?? []) steps.set(id, { name: id, status: 'pending' });
  for (const step of detail.steps) steps.set(step.name, step);
  return [...steps.values()];
}

/**
 * The host's own reason a list (or part of it) could not be read — one line naming the AIHub·项目 and pf's cause — and
 * the detail 「复制详情」 copies after it. Undefined without a readable reason; an unreadable detail is dropped.
 */
export function listFailure(data: Record<string, unknown>): ListFailure | undefined {
  const { reason, detail } = data;
  if (!line(reason, 2_000)) return;
  return { reason, ...(words(detail, 200_000) ? { detail } : {}) };
}

/**
 * `GET /api/polyforge/cards`: the active jobs of every Cell in scope. Cells that could not be read are named by
 * `unavailable` or `error`, with the host's reason as `failure`; the rows of the others still count.
 */
export function jobList(data: Record<string, unknown>): Output<'jobs'> {
  // No workspace links an AIHub · 项目: nothing to read, which is no failure.
  if (data.unconfigured === true) return { jobs: [], unconfigured: true };
  const failure = [data.unavailable, data.error].find((value): value is string => words(value, 2_000));
  const cause = failure && listFailure(data);
  if (!Array.isArray(data.cards)) {
    return { jobs: null, reason: failure ?? (data.pfPresent === false ? '主机未安装 Polyforge。' : '无法读取工单列表。'),
      ...(cause ? { failure: cause } : {}) };
  }
  if (data.pfPresent !== true) return { jobs: null, reason: '无法读取工单列表。' };
  const rows = new Map<string, JobRow | null>();
  let ignored = false;
  for (const value of data.cards) {
    const card = record(value);
    const { wi, slug, profile, project, status } = record(card.job);
    // A row without its Cell cannot be answered or opened: it is hidden, never guessed.
    if (!validWorkItem(wi) || !validProfile(profile) || !line(slug, 512) || !line(status, 64)) {
      ignored = true;
      continue;
    }
    const key = `${profile}/${wi}`;
    if (rows.has(key)) {
      rows.set(key, null);
      ignored = true;
      continue;
    }
    const context = contextUsage(card.context);
    rows.set(key, { wi, slug, profile, status,
      ...(line(project, 128) ? { project } : {}),
      ...(words(card.goal, 16_000) ? { goal: card.goal } : {}),
      ...(line(card.currentStep) ? { currentStep: card.currentStep } : {}),
      ...(line(card.question, 512) ? { question: card.question } : {}),
      ...(line(card.model) ? { model: card.model } : {}),
      ...(context ? { context } : {}),
    });
  }
  const jobs = [...rows.values()].filter(row => row !== null);
  const notes = [failure, ignored ? '部分工单的 AIHub 或编号无法确认，已隐藏。' : undefined].filter(Boolean);
  if (!notes.length) return { jobs };
  return { jobs: jobs.length ? jobs : null, reason: notes.join(' '), ...(cause ? { failure: cause } : {}) };
}

/**
 * `GET /api/polyforge/tasks` without a workspace: the tasks of every registered workspace's Cells. A row that does not
 * name its Cell, or names a duplicate id, is hidden; `unavailable` names the Cells that could not be read.
 */
export function taskList(data: Record<string, unknown>): Output<'tasks'> {
  if (data.unconfigured === true) return { tasks: [], unconfigured: true };
  const failure = [data.unavailable, data.error].find((value): value is string => words(value, 2_000));
  const cause = failure && listFailure(data);
  if (!Array.isArray(data.tasks)) return { tasks: null, reason: failure ?? '无法读取任务列表。', ...(cause ? { failure: cause } : {}) };
  const rows = new Map<string, TaskRow | null>();
  let ignored = false;
  for (const value of data.tasks) {
    const { id, profile, project, status, goal, summary, model, startedAt, endedAt, wallMs } = record(value);
    if (!line(id, 128) || !validProfile(profile) || !line(project, 128) || !line(status, 64) || typeof goal !== 'string') {
      ignored = true;
      continue;
    }
    const key = `${profile}/${id}`;
    if (rows.has(key)) {
      rows.set(key, null);
      ignored = true;
      continue;
    }
    rows.set(key, { id, profile, project, status, goal: goal.slice(0, 16_000),
      ...(words(summary, 4096) ? { summary } : {}),
      ...(line(model) ? { model } : {}),
      ...(isoTime(startedAt) ? { startedAt } : {}),
      ...(isoTime(endedAt) ? { endedAt } : {}),
      ...(typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs > 0 ? { wallMs } : {}),
    });
  }
  const tasks = [...rows.values()].filter(row => row !== null);
  const notes = [failure, ignored ? '部分任务的 AIHub 或编号无法确认，已隐藏。' : undefined].filter(Boolean);
  if (!notes.length) return { tasks };
  return { tasks: tasks.length ? tasks : null, reason: notes.join(' '), ...(cause ? { failure: cause } : {}) };
}

/** pf's states of a task that still runs (internal/polyforge/task/task.go: running; in_progress from older hosts). */
export const runningTask = (status: string) => status === 'running' || status === 'in_progress';

/** How long a task took, or has run so far while it runs; undefined when its times do not say. */
export function taskElapsed(task: Pick<TaskRow, 'status' | 'startedAt' | 'endedAt' | 'wallMs'>, now = Date.now()): number | undefined {
  if (task.wallMs) return task.wallMs;
  if (!task.startedAt) return;
  const end = task.endedAt ? Date.parse(task.endedAt) : runningTask(task.status) ? now : undefined;
  return end === undefined ? undefined : end - Date.parse(task.startedAt);
}

/**
 * One row of the 工单 page's lists and details (`GET /api/polyforge/work-items…` and `…/tasks…` with a workspace): a work
 * item (`slug`, `bundle` its lane, `currentStep`, `awaiting`, `childCount`) or a task (`summary`, `model`, its times).
 */
export type WorkRow = {
  id: string; project: string; goal: string; status: string; profile: string; slug?: string;
  /** The work item's lane (the wire's `bundle_name`). */
  bundle?: string;
  summary?: string; content?: string; updatedAt?: string; currentStep?: string; model?: string; startedAt?: string; endedAt?: string;
  wallMs?: number;
  /** A work item whose job on this host waits for the owner's answer. */
  awaiting?: true;
  /** How many work items name it their parent (the AIHub's summary row, polyforge#286); absent: none known. */
  childCount?: number;
  /** Who started it: human, ai or schedule:<name>; absent: not sent. */
  source?: string;
  /** Filed without a lane for its analysis to suggest one; `suggestedLane` the lane the analysis named, absent: none yet. */
  suggestLane?: true;
  suggestedLane?: string;
  /** A milestone's version ticket: the milestone it releases (its confirmation is a maintainer's release confirmation). */
  version?: string;
  /** A work item waiting on a person: the questions its analysis put to them (item 8), each naming its trigger. */
  prepAsks?: { trigger: string; text: string }[];
  /** 「前置被搁置」: the dependency blockers parked for a person (the slugs). */
  blockerParked?: string[];
  /** A work item's detail: its comments in time order (the host's `comments`); absent: none. */
  comments?: WorkComment[];
  /** A work item's detail: the run notes its steps recorded, oldest first (the host's `notes`); absent: none. */
  notes?: WorkNote[];
  /** A work item's detail: why its run notes could not be read. */
  notesError?: string;
};
/**
 * One run note of a work item: what a step recorded (`kind`, `title`, `body`, `evidence`, where), the wrap's mark and a
 * person's conclusion in `state`, with their reasons and where a follow-up or deferral went.
 */
export type WorkNote = {
  id: string; kind: NoteKind; state: string; title: string; notedAt: string; body?: string; evidence?: string; step?: string; round?: number;
  markReason?: string; resolutionReason?: string; followupWi?: string; deferMilestone?: string; deferWi?: string;
};
/** One comment of a work item; `replyTo` names the comment it answers. */
export type WorkComment = { id: string; author: string; body: string; createdAt: string; replyTo?: string };

/** The host's comments of a detail; one that does not name itself and its time is left out. */
function workComments(value: unknown): WorkComment[] | undefined {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const { id, author, body, createdAt, replyTo } = record(entry);
    if (typeof id !== 'string' || !id || typeof body !== 'string' || !isoTime(createdAt)) return [];
    return [{ id, author: typeof author === 'string' ? author : '', body, createdAt,
      ...(typeof replyTo === 'string' && replyTo ? { replyTo } : {}) }];
  });
  return rows.length ? rows : undefined;
}

const optionalText = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

const workNoteKinds: readonly string[] = ['decision', 'question', 'notice', 'out_of_scope', 'risk'];
const workNoteText = ['body', 'evidence', 'step', 'markReason', 'resolutionReason', 'followupWi', 'deferMilestone', 'deferWi'] as const;

/** The host's run notes of a detail; one that does not name itself, its kind, state, title and time is left out. */
function workNotes(value: unknown): WorkNote[] | undefined {
  if (!Array.isArray(value)) return;
  const rows = value.flatMap(entry => {
    const raw = record(entry);
    const { id, kind, state, title, notedAt, round } = raw;
    if (typeof id !== 'string' || !/^win_[A-Za-z0-9]{1,64}$/.test(id) || !workNoteKinds.includes(kind as string) || typeof state !== 'string' ||
        !state.trim() || typeof title !== 'string' || !title.trim() || !isoTime(notedAt)) return [];
    const note: WorkNote = { id, kind: kind as NoteKind, state, title, notedAt };
    for (const key of workNoteText) if (optionalText(raw[key])) note[key] = raw[key] as string;
    if (Number.isSafeInteger(round) && (round as number) > 0) note.round = round as number;
    return [note];
  });
  return rows.length ? rows : undefined;
}

/** A row of the 工单 page as the host sends it; throws on one that does not name itself, its project and its Cell. */
export function workRow(value: unknown, task: boolean): WorkRow {
  const { id, project, goal, status, profile, slug, bundle_name, summary, content, updatedAt, currentStep, model, startedAt, endedAt, wallMs,
    awaiting, childCount, comments, source, notes, notesError, suggestLane, suggestedLane, prepAsks, blockerParked, version } = record(value);
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || typeof project !== 'string' || !project.trim() ||
      !validProfile(profile) || typeof goal !== 'string' || typeof status !== 'string' || !status.trim() ||
      (!task && (typeof slug !== 'string' || !slug.trim()))) throw new Error('主机返回了无效的记录。');
  const thread = workComments(comments);
  const recorded = task ? undefined : workNotes(notes);
  return {
    id, project, goal, status, profile,
    slug: !task && typeof slug === 'string' ? slug : undefined,
    bundle: !task && typeof bundle_name === 'string' ? bundle_name : undefined,
    summary: task && typeof summary === 'string' ? summary : undefined,
    content: typeof content === 'string' ? content : undefined,
    updatedAt: isoTime(updatedAt) ? updatedAt : undefined,
    currentStep: !task ? optionalText(currentStep) : undefined,
    model: task ? optionalText(model) : undefined,
    startedAt: task && isoTime(startedAt) ? startedAt : undefined,
    endedAt: task && isoTime(endedAt) ? endedAt : undefined,
    wallMs: task && typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs > 0 ? wallMs : undefined,
    ...(!task && awaiting === true ? { awaiting: true as const } : {}),
    ...(!task && typeof childCount === 'number' && Number.isSafeInteger(childCount) && childCount > 0 ? { childCount } : {}),
    ...(!task && thread ? { comments: thread } : {}),
    ...(!task && optionalText(source) ? { source: source as string } : {}),
    ...(recorded ? { notes: recorded } : {}),
    ...(!task && optionalText(notesError) ? { notesError: notesError as string } : {}),
    ...(!task && suggestLane === true ? { suggestLane: true as const } : {}),
    ...(!task && optionalText(version) ? { version: version as string } : {}),
    ...(!task && suggestLane === true && optionalText(suggestedLane) ? { suggestedLane: suggestedLane as string } : {}),
    ...(!task && Array.isArray(prepAsks) && prepAsks.length ? { prepAsks: prepAsks.flatMap(entry => {
      const { trigger, text } = record(entry);
      return typeof trigger === 'string' && trigger && typeof text === 'string' && text ? [{ trigger, text }] : [];
    }) } : {}),
    ...(!task && Array.isArray(blockerParked) && blockerParked.some(slug => typeof slug === 'string' && slug)
      ? { blockerParked: blockerParked.filter((slug): slug is string => typeof slug === 'string' && slug !== '') } : {}),
  };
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
  const { unavailable, nextCursor } = data;
  const values = task ? data.tasks : data.items;
  if (!Array.isArray(values) || (unavailable !== undefined && typeof unavailable !== 'string') ||
      (nextCursor !== undefined && (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor))) {
    throw new Error('主机返回了无效的列表。');
  }
  const rows = values.map(value => workRow(value, task));
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('主机返回了重复的记录标识。');
  const failure = unavailable !== undefined ? listFailure(data) : undefined;
  if (cursor && unavailable !== undefined && !rows.length) throw new Error(failure?.reason ?? (unavailable || '无法读取更多工单。'));
  return { rows, ...(typeof nextCursor === 'string' ? { next: nextCursor } : {}), ...(unavailable !== undefined ? { unavailable } : {}),
    ...(failure ? { failure } : {}) };
}

/** `GET /api/polyforge/running`: a count, or null when the workstation reports it cannot read its jobs. */
export function runningCount(data: Record<string, unknown>): number | null {
  const { running } = data;
  return isCount(running) ? running : null;
}

export function jobQuestion(value: unknown): JobQuestion | null {
  const { id, question, step, askedAt } = record(value);
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:#-]{1,80}$/.test(id) || !words(question, 8192)) return null;
  if ((step !== undefined && !line(step)) || (askedAt !== undefined && !line(askedAt, 80))) return null;
  return { id, question, ...(step !== undefined ? { step } : {}), ...(askedAt !== undefined ? { askedAt } : {}) };
}

export function jobDetail(data: Record<string, unknown>, wi: string, profile: string): JobDetail | null {
  const status = record(data.status);
  const { slug, workflowStatus, currentStep, pendingQuestion } = status;
  if (data.error !== undefined || status.wi !== wi || (status.profile !== undefined && status.profile !== profile) ||
      status.lockOnly === true || !line(slug, 512) || !line(workflowStatus, 64) || !Array.isArray(status.steps) ||
      (currentStep !== undefined && !line(currentStep))) return null;
  const steps: JobDetail['steps'] = [];
  for (const step of status.steps) {
    const { name, status } = record(step);
    if (!line(name) || !line(status, 64)) return null;
    steps.push({ name, status });
  }
  const question = pendingQuestion === undefined ? undefined : jobQuestion(pendingQuestion);
  if (question === null) return null;
  // The display facts below are optional: an unreadable entry is dropped, never a reason to refuse the detail.
  const declaredSteps = Array.isArray(status.declared_steps) ? status.declared_steps.slice(0, 200).flatMap(value => {
    const { id, skippable } = record(value);
    return line(id) ? [{ id, skippable: skippable === true }] : [];
  }) : [];
  const events = Array.isArray(status.events) ? status.events.slice(-40).flatMap(value => {
    const { at, kind, step } = record(value);
    return isoTime(at) && line(kind, 128) ? [{ at, kind, ...(line(step) ? { step } : {}) }] : [];
  }) : [];
  const replyReceipts = Array.isArray(status.replyReceipts) ? status.replyReceipts.slice(-40).flatMap((value): JobReplyReceipt[] => {
    const { step, askedAt, recordedAt, deliveredAt } = record(value);
    return line(step) && isoTime(askedAt) && isoTime(recordedAt) && (deliveredAt === undefined || isoTime(deliveredAt))
      ? [{ step, askedAt, recordedAt, ...(deliveredAt ? { deliveredAt } : {}) }] : [];
  }) : [];
  const context = contextUsage(status.context);
  return { wi, slug, status: workflowStatus, ...(currentStep !== undefined ? { currentStep } : {}), steps, ...(question ? { question } : {}),
    ...(declaredSteps.length ? { declaredSteps } : {}), ...(events.length ? { events } : {}),
    ...(replyReceipts.length ? { replyReceipts } : {}), ...(context ? { context } : {}),
    ...(isoTime(status.updatedAt) ? { updatedAt: status.updatedAt } : {}) };
}

function dispatchStep(value: unknown): JobDispatchStep | undefined {
  const { id, status, skippable, canOverrideModels, models, skip, effective, source, modelOverrideReason, pending } = record(value);
  const chain = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 16 && list.every(item => line(item));
  if (!validStep(id) || (status !== undefined && !line(status, 64)) || (models !== undefined && !chain(models)) ||
      (effective !== undefined && !chain(effective)) || (skip !== undefined && typeof skip !== 'boolean')) return;
  return { id, skippable: skippable === true, canOverrideModels: canOverrideModels === true,
    ...(status !== undefined ? { status } : {}), ...(models !== undefined ? { models } : {}), ...(skip !== undefined ? { skip } : {}),
    ...(effective !== undefined ? { effective } : {}), ...(line(source) ? { source } : {}),
    ...(line(modelOverrideReason, 1024) ? { modelOverrideReason } : {}), ...(pending === true ? { pending } : {}) };
}

export function jobDispatchView(data: Record<string, unknown>, wi: string): JobDispatchView | null {
  const view = record(data.view);
  if (view.wi !== wi || !line(view.posture, 64) || !Array.isArray(view.steps)) return null;
  const steps = view.steps.slice(0, 200).map(dispatchStep);
  if (steps.some(step => !step)) return null;
  return { wi, posture: view.posture, steps: steps as JobDispatchStep[] };
}

export function jobDispatchResult(data: Record<string, unknown>): JobDispatchResult | null {
  const result = record(data.result);
  const step = dispatchStep(result.step);
  if (data.ok !== true || typeof result.changed !== 'boolean' || !line(result.posture, 64) || !step) return null;
  return { changed: result.changed, posture: result.posture, published: result.published === true, step,
    ...(line(result.note, 1024) ? { note: result.note } : {}) };
}

/**
 * A work item's execution as the host read it: its steps (`reportedSlug`, the slug pf's own status names); `note`, why
 * it has none to show here (not started, run on another machine…); `failed`, why the host could not read it, with pf's
 * cause for its 详情.
 */
export type JobExecution = { watch: JobDetail & { reportedSlug?: string }; note?: never; failed?: never }
  | { note: string; watch?: never; failed?: never } | { failed: string; failure?: ListFailure; watch?: never; note?: never };

/**
 * `GET /api/polyforge/watch?wi&profile[&workspace]` for the 工单 page: `{ status }` the steps, `{ status: null, note }`
 * why there are none to show here, `{ status: null, error, reason, detail }` why the host could not read them. Null
 * for steps that are not this work item's.
 */
export function jobExecution(data: Record<string, unknown>, wi: string | null, profile: string | null): JobExecution | null {
  if (data.status === null) {
    if (typeof data.error === 'string' && data.error.trim()) {
      const failure = listFailure(data);
      return { failed: data.error.slice(0, 2000), ...(failure ? { failure } : {}) };
    }
    return { note: typeof data.note === 'string' && data.note.trim() ? data.note.slice(0, 2000) : '暂无执行步骤' };
  }
  const status = record(data.status);
  // The list already provides the identity the page shows. The watch only needs to prove the wi and execution state.
  const detail = wi && profile ? jobDetail({ status: { ...status, slug: status.slug ?? wi } }, wi, profile) : null;
  return detail ? { watch: { ...detail, reportedSlug: typeof status.slug === 'string' ? status.slug : undefined } } : null;
}

/** A change sent to pf override: one action, models only for the `models` action. */
export function jobDispatchChange(value: unknown): JobDispatchChange {
  const { action, models, ...rest } = record(value);
  if (Object.keys(rest).length) throw new Error('派发设置参数无效。');
  if ((action === 'skip' || action === 'unskip' || action === 'clear-models') && models === undefined) return { action };
  if (action === 'models' && Array.isArray(models) && models.length >= 1 && models.length <= 8 && models.every(validCandidate)) {
    return { action, models };
  }
  throw new Error('派发设置参数无效。');
}

export function jobAck(data: Record<string, unknown>): Extract<JobAnswerResult, { kind: 'ack' }> | null {
  const { kind, at, askAt, step, disposition, delivered } = record(data.ack);
  // The host substitutes { kind: 'message', delivered: false } for unreadable pf output.
  if (data.ok !== true || (kind !== 'reply' && kind !== 'message') || !isoTime(at)) return null;
  if ((askAt !== undefined && !line(askAt, 80)) || (step !== undefined && !line(step)) ||
      (disposition !== undefined && !line(disposition, 64)) || (delivered !== undefined && typeof delivered !== 'boolean')) return null;
  return { kind: 'ack', ack: { kind, at,
    ...(askAt !== undefined ? { askAt } : {}), ...(step !== undefined ? { step } : {}),
    ...(disposition !== undefined ? { disposition } : {}), ...(delivered !== undefined ? { delivered } : {}),
  } };
}

/**
 * A refused answer: the workstation marks `outcome: 'refused'` when nothing was recorded (pf's typed refusal, a work item
 * missing or out of scope, an unregistered workspace) and words why. Any other failure leaves the outcome unknown.
 */
export function jobRefusal(data: Record<string, unknown>): string | undefined {
  const { error } = data;
  return data.ok === false && data.outcome === 'refused' && words(error, 2_000) ? error : undefined;
}

/** The longest reason a receipt repeats in its own sentence; longer text stays in 「详情」. */
const shortReason = 40;

/**
 * The short Chinese reason a refusal message ends with, or undefined. The workstation words it last: the whole message
 * (`已有工单答复正在处理…`), or after pf's code and English context on the last line (`DAEMON-409: …: 当前 Cell 禁用了运行。`,
 * `<context>\nCORE-403: 当前身份无权恢复工单。`). English-only or long text carries none.
 */
export function refusalReason(message: string): string | undefined {
  const last = message.trim().split('\n').at(-1) ?? '';
  const cut = last.lastIndexOf(': ');
  const reason = (cut < 0 ? last : last.slice(cut + 2)).trim();
  return /\p{Script=Han}/u.test(reason) && [...reason].length <= shortReason ? reason : undefined;
}

/** One dispatch of a work item's step agent, as `pf watch --transcript` indexes them (polyforge#287). */
type TranscriptDispatch = {
  spawn: number; step: string; harness: string;
  /** Absent on journal lines written before pf recorded rounds. */
  round?: number;
  startedAt?: string; resume?: boolean;
  /** The work item's current dispatch with its step process alive: more entries may follow. */
  running?: boolean;
  /** This machine cannot read the dispatch's record. */
  missing?: boolean;
};
type TranscriptRole = 'user' | 'assistant' | 'tool' | 'system';
type TranscriptKind = 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'error' | 'compaction';
/** One timeline entry. `tool_call` carries its arguments in `input`; the other kinds carry `text`. */
export type TranscriptEntry = {
  seq: number; spawn: number; role: TranscriptRole; kind: TranscriptKind; at?: string;
  text?: string; tool?: string; toolCallId?: string; input?: string; isError?: boolean;
  /** pf cut `text` or `input`; `fullChars` is the original length in code points. */
  truncated?: boolean; fullChars?: number;
};
export type TranscriptPage = {
  dispatches: TranscriptDispatch[];
  /** pf's resolved selection: a step's round, or the one dispatch `spawn` names. */
  selection: { step?: string; round?: number; spawn?: number; spawns: number[] };
  entries: TranscriptEntry[];
  total: number;
  /** The `seq` to ask for the next page or, while a dispatch runs, the next increment. */
  nextAfter: number;
  more: boolean;
};
/** A page, or the reason the workstation cannot read this work item's step records. */
export type TranscriptRead = { page: TranscriptPage; unavailable?: never } | { page?: never; unavailable: string };

const transcriptRoles = new Set<unknown>(['user', 'assistant', 'tool', 'system']);
const transcriptKinds = new Set<unknown>(['text', 'thinking', 'tool_call', 'tool_result', 'error', 'compaction']);
const longText = (value: unknown): value is string => typeof value === 'string' && value.length <= 300_000;

function transcriptDispatch(value: unknown): TranscriptDispatch | undefined {
  const { spawn, step, harness, round, started_at, resume, running, missing } = record(value);
  if (!isCount(spawn) || !line(step) || !line(harness, 64) || (round !== undefined && !isCount(round))) return;
  return { spawn, step, harness, ...(round !== undefined ? { round } : {}), ...(isoTime(started_at) ? { startedAt: started_at } : {}),
    ...(resume === true ? { resume } : {}), ...(running === true ? { running } : {}), ...(missing === true ? { missing } : {}) };
}

function transcriptEntry(value: unknown): TranscriptEntry | undefined {
  const { seq, spawn, role, kind, at, text, tool, tool_call_id, input, is_error, truncated, full_chars } = record(value);
  if (!isCount(seq) || !seq || !isCount(spawn) || !transcriptRoles.has(role) || !transcriptKinds.has(kind) ||
      (text !== undefined && !longText(text)) || (input !== undefined && !longText(input))) return;
  return { seq, spawn, role: role as TranscriptRole, kind: kind as TranscriptKind,
    ...(typeof at === 'string' && Number.isFinite(Date.parse(at)) ? { at } : {}),
    ...(text !== undefined ? { text } : {}), ...(line(tool) ? { tool } : {}), ...(line(tool_call_id, 512) ? { toolCallId: tool_call_id } : {}),
    ...(input !== undefined ? { input } : {}), ...(is_error === true ? { isError: true } : {}),
    ...(truncated === true ? { truncated: true, ...(isCount(full_chars) ? { fullChars: full_chars } : {}) } : {}) };
}

/**
 * `GET /api/polyforge/transcript`: `{ transcript }` carries pf's answer as is, `{ transcript: null, unavailable }` the reason
 * pf could not read it. Null for anything else, including a page of another work item.
 */
export function jobTranscript(data: Record<string, unknown>, wi: string): TranscriptRead | null {
  // The workstation words why, e.g. no step record of the work item on this machine.
  if (data.transcript === null) return words(data.unavailable, 2_000) ? { unavailable: data.unavailable } : null;
  const { work_item, dispatches, selection, entries, total, next_after, more } = record(data.transcript);
  const { step, round, spawn, spawns } = record(selection);
  if ((work_item !== undefined && work_item !== wi) || !Array.isArray(dispatches) || !Array.isArray(entries) ||
      !Array.isArray(spawns) || !spawns.every(isCount) || !isCount(total) || !isCount(next_after) || typeof more !== 'boolean' ||
      (step !== undefined && !line(step)) || (round !== undefined && !isCount(round)) || (spawn !== undefined && !isCount(spawn))) return null;
  const rows = dispatches.slice(0, 1000).map(transcriptDispatch);
  if (rows.some(row => !row)) return null;
  // An entry this client cannot read is left out; the cursor still moves past it.
  const timeline = entries.flatMap(value => transcriptEntry(value) ?? []);
  return { page: {
    dispatches: rows as TranscriptDispatch[],
    selection: { ...(step !== undefined ? { step } : {}), ...(round !== undefined ? { round } : {}),
      ...(spawn !== undefined ? { spawn } : {}), spawns: spawns as number[] },
    entries: timeline, total, nextAfter: next_after, more,
  } };
}
