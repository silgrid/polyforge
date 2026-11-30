import { isAbsolute } from 'node:path';
import { cellOutOfScope, cellsOf, isProfile, isProject, mapLimited, noPairs, pairOutOfScope, scopePairs, scopeUnavailable,
  workspaceParam } from './data-scope.ts';
import type { Cell } from './data-scope.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { runPf } from './pf-run.ts';
import type { PfResult } from './pf-run.ts';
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
const harnessEfforts: Readonly<Record<string, readonly string[]>> = {
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
};
const effortWords = new Set(harnessEfforts.pi);
const controls = /[\x00-\x1f\x7f-\x9f]/;
const textControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const readTimeout = 10_000;
const answerTimeout = 120_000;
const writeTimeout = 60_000;
const bodyCap = 256 * 1024;
const answerBodyCap = 112 * 1024; // JSON escaping of Pi Web's 16,000 UTF-16 units
const createBodyCap = 768 * 1024;
const contentCap = 128 * 1024;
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
const workOutOfScope = '工单所属项目不在当前工作空间范围内。';
const workMissing = '未找到此工单。';
const workUnavailable = '当前无法读取工单。';
const taskUnavailable = '当前无法读取任务。';
const jobsUnavailable = '当前无法读取运行工单。';
const watchUnavailable = '当前无法读取工单运行状态。';
const dispatchUnavailable = '当前无法读取派发设置。';
const answerUnknown = '无法确认工单答复是否已记录。请刷新工单核对，勿重复提交。';
const overrideUnknown = '无法确认派发设置是否已保存。请刷新派发设置核对。';
const createUnknown = '无法确认工单是否已创建。请刷新工单列表核对，勿重复提交。';
const transcriptUnavailable = '当前无法读取步骤记录。';
const transcriptNoCapsule = '本机无此工单的步骤记录';
const wakeRefusals = new Map([
  ['WAKE_CANNOT_START', '当前暂停的步骤无法启动。'],
  ['WAKE_CANNOT_START_CONTRACT', '当前工作流合同无法恢复此步骤。'],
  ['WAKE_PARK_CHANGED', '工单的暂停状态已变化，请刷新后核对。'],
]);

/** Where one pf call runs: its Cell, named by --profile, in a workspace directory of that Cell. */
type Target = Readonly<{ profile: string; cwd: string }>;
/** One (Cell, project) to read, with the directory its pf calls run in. */
type Scoped = Target & Readonly<{ project: string }>;
type Verify = () => void;
type Run = PfResult;
type Refused = Extract<PfResult, { kind: 'refused' }>;

/** A refusal pf itself reported: it ran, exited 1 and declined (a typed code, or a local usage error). */
function declined(result: Run): result is Refused {
  return result.kind === 'refused' && result.exit === 1;
}

function decoded(result: Run): Data | undefined {
  return result.kind === 'json' ? record(result.value) : undefined;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && !controls.test(value) && pattern.test(value);
}

function line(value: unknown, max = 256): string | undefined {
  return typeof value === 'string' && value.length <= max && value.isWellFormed() && value.trim() && !controls.test(value) ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  return matches(value, timeStamp) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

// Go marshals an unset time.Time as year 1.
function moment(value: unknown): string | undefined {
  const at = timestamp(value);
  return at && !at.startsWith('0001-') ? at : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** protocol.ContextUsage: numbers, a model id and a timestamp. An unknown value stays absent. */
function contextUsage(value: unknown) {
  const raw = record(value);
  if (!raw) return;
  const tokens = count(raw.tokens);
  const window = count(raw.window) || undefined;
  const percent = typeof raw.percent === 'number' && Number.isFinite(raw.percent) && raw.percent >= 0 && raw.percent <= 10_000
    ? raw.percent : undefined;
  const model = line(raw.model, 256);
  const asOf = timestamp(raw.as_of);
  if (tokens === undefined && window === undefined && model === undefined) return;
  return { ...(tokens !== undefined ? { tokens } : {}), ...(window !== undefined ? { window } : {}),
    ...(percent !== undefined ? { percent } : {}), ...(model ? { model } : {}), ...(asOf ? { asOf } : {}) };
}

/** A write pf refused before anything was written: a typed 4xx refusal or the verb's own flag check. */
function writeRefusal(result: Run, verb: string): string | undefined {
  if (!declined(result)) return;
  const refusedEarly = result.code ? /^(?:DAEMON|CORE)-4\d\d$/.test(result.code) : result.detail.startsWith(`${verb}: `);
  return refusedEarly ? pfMessage(result) : undefined;
}

/** pf's own refusal wording, line-capped, for a write the owner must be able to act on. */
function pfMessage(result: Run): string | undefined {
  if (result.kind !== 'refused' || result.exit === null || result.exit === 0) return;
  const detail = result.detail.isWellFormed() ? result.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 2000) : '';
  if (!detail) return;
  return result.code ? `${result.code}: ${detail}` : detail;
}

function cappedText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed() || textControls.test(value)) return;
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const bytes = Buffer.from(value);
  let end = maxBytes;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

function slugInProject(value: unknown, project: string): value is string {
  return typeof value === 'string' && value.startsWith(`${project}#`) && /^[0-9]{1,19}$/.test(value.slice(project.length + 1));
}

/** The project a work-item slug ("<project>#<seq>") names. */
function slugProject(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const project = value.slice(0, value.lastIndexOf('#'));
  return isProject(project) && slugInProject(value, project) ? project : undefined;
}

function workRow(value: unknown, pair: Readonly<{ profile: string; project: string }>) {
  const row = record(value);
  if (!row || !matches(row.id, workItemId) || row.project !== pair.project || !slugInProject(row.slug, pair.project)) return;
  const status = line(row.status, 64);
  if (!status) return;
  const bundle = line(row.bundle_name, 128);
  const updatedAt = moment(row.updated_at);
  return { id: row.id, slug: row.slug, project: pair.project, profile: pair.profile,
    status, goal: cappedText(row.goal, 16_000) ?? '', ...(bundle ? { bundle_name: bundle } : {}),
    ...(updatedAt ? { updatedAt } : {}) };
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
function jobState(raw: Data | undefined, id: string, slug: string) {
  const watched = watchedExecution(raw, id, slug);
  if (!watched) return;
  const currentStep = line(watched.execution.current_step);
  const question = pendingQuestion(watched.execution.pending_question);
  const context = contextUsage(record(raw?.progress)?.context);
  return { ...(currentStep ? { currentStep } : {}), ...(context ? { context } : {}),
    ...(question ? { question: question.question.trim().split('\n')[0].slice(0, 200) } : {}) };
}

function watchStatus(raw: Data | undefined, item: NonNullable<ReturnType<typeof workRow>>) {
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
  }).sort((a, b) => (a.startedAt ?? '~').localeCompare(b.startedAt ?? '~') || a.name.localeCompare(b.name)).slice(0, 200);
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

function overrideRow(value: unknown) {
  const row = record(value);
  const id = row?.id;
  if (!row || !matches(id, stepId)) return;
  const chain = (list: unknown) => Array.isArray(list) && list.length <= 16 && list.every(item => line(item)) ? list as string[] : undefined;
  const status = line(row.status, 64);
  const models = chain(row.models);
  const effective = chain(row.effective);
  const source = line(row.source, 256);
  const tier = line(row.tier, 64);
  const reason = line(row.model_override_reason, 1024);
  return { id, skippable: row.skippable === true, canOverrideModels: row.can_override_models === true,
    ...(status ? { status } : {}), ...(models ? { models } : {}), ...(typeof row.skip === 'boolean' ? { skip: row.skip } : {}),
    ...(tier ? { tier } : {}), ...(effective ? { effective } : {}), ...(source ? { source } : {}),
    ...(reason ? { modelOverrideReason: reason } : {}), ...(row.pending === true ? { pending: true } : {}) };
}

/** The owner's per-step change as pf override argv: one action, every value pinned to the grammar. */
function overrideArgs(input: Data): string[] {
  const { step, action, models } = input;
  if (!matches(step, stepId)) throw refused(400, '步骤名称无效。');
  if (action === 'clear-models' || action === 'skip' || action === 'unskip') {
    if (models !== undefined) throw refused(400, '派发设置参数无效。');
    return [`--step=${step}`, `--${action}`];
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
      throw refused(400, '模型候选无效：需为 pi 或 claude、模型 ID 与该 Harness 支持的 Effort。');
    }
    return `${harness}:${model}${effort ? `:${effort}` : ''}`;
  });
  if (new Set(chain).size !== chain.length) throw refused(400, '模型候选重复。');
  return [`--step=${step}`, `--models=${chain.join(',')}`];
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

function refused(status: number, error: string, reason?: string): HttpError {
  return new HttpError(status, error, { ok: false, outcome: 'refused', ...(reason ? { reason } : {}) });
}

/**
 * A write's error that names no outcome yet is a refusal: it came before pf ran the write (a request check, the scope,
 * the preflight, the login check). Errors after pf ran it name their outcome themselves.
 */
function writeError(error: unknown): unknown {
  if (!(error instanceof HttpError) || error.extra.outcome !== undefined) return error;
  return new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'refused' });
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
function answerRefusal(result: Refused, wi: string): HttpError | undefined {
  const { code, context } = result;
  const detail = line(result.detail, 8192);
  const reason = record(result.extra)?.reason;
  if (code === 'DAEMON-409' && typeof reason === 'string') {
    const message = wakeRefusals.get(reason);
    if (message) return refused(409, `DAEMON-409: ${message}`, reason);
  }
  if (code === 'CORE-403' && context === `answer: ${wi} is parked blocked; opening its door was refused, so nothing was recorded:`) {
    return refused(409, `${context}\nCORE-403: 当前身份无权恢复工单。`);
  }
  // A failed second wake request can follow the recording of the answer.
  if (context) return;
  if (code === 'DAEMON-400' && detail) return refused(409, 'DAEMON-400: 工单答复参数被拒绝。');
  if (code === 'DAEMON-404' && detail === 'work item is not running on this daemon') return refused(409, `DAEMON-404: ${detail}`);
  if (code !== 'DAEMON-409' || !detail) return;
  if (detail.startsWith('execution is disabled on this Cell: ')) return refused(409, 'DAEMON-409: execution is disabled on this Cell: 当前 Cell 禁用了运行。');
  if (/^driver: the workflow is [a-z_]+; no step agent to talk to$/.test(detail)) return refused(409, `DAEMON-409: ${detail}`);
  if (detail.startsWith(`no live driver for work item ${wi}: `)) return refused(409, `DAEMON-409: no live driver for work item ${wi}: 当前没有运行步骤。`);
  if (detail === `${wi} is wrapped: no step agent to talk to`) return refused(409, `DAEMON-409: ${detail}`);
}

function pairName({ profile, project }: Readonly<{ profile: string; project: string }>): string {
  return `${profile}·${project}`;
}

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
  if (Buffer.byteLength(value) <= transcriptFieldCap) return value;
  const bytes = Buffer.from(value);
  let end = transcriptFieldCap;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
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
export function createWorkItemsRoute(pf: string, scope: WorkspaceScope): RouteHandler {
  const answering = new Set<string>();
  const overriding = new Set<string>();
  /** The Cells with a file create in flight: one at a time per Cell. */
  const creating = new Set<string>();

  function run(target: Target, args: string[], timeout = readTimeout, input?: string): Promise<Run> {
    if (!isAbsolute(pf) || pf.includes('\0') || !isAbsolute(target.cwd) || !isProfile(target.profile)) {
      return Promise.resolve({ kind: 'missing' });
    }
    return runPf(pf, ['--profile', target.profile, '--json', ...args], { cwd: target.cwd, stdin: input, timeoutMs: timeout });
  }

  async function read(target: Target, args: string[], verify: Verify) {
    const result = await run(target, args);
    verify();
    return decoded(result);
  }

  async function queue(pair: Scoped, verify: Verify) {
    const raw = await read(pair, ['queue', '--project', pair.project], verify);
    // Hub's Go slice can be null for an empty result, accompanied by total 0.
    if (raw?.items === null && raw.total === 0) return [];
    if (Array.isArray(raw?.items)) return projectRows(raw.items, value => workRow(value, pair));
  }

  /** One work item read through its Cell; foreign when its project lies outside the Cell's projects in scope. */
  async function findWork(cell: Cell, id: string, verify: Verify) {
    const result = await run(cell, ['file', 'show', id]);
    verify();
    if (declined(result) && result.code === 'CORE-404') return {};
    const value = decoded(result);
    if (!value || value.id !== id) return { unavailable: true };
    const project = value.project;
    if (!isProject(project) || !cell.projects.includes(project)) return { foreign: true };
    const item = workRow(value, { profile: cell.profile, project });
    if (!item) return { unavailable: true };
    return { item, value };
  }

  /** The Cell's daemon jobs in its projects in scope, as one `pf ops status` lists them. */
  async function daemonJobs(cell: Cell, verify: Verify) {
    const result = await run(cell, ['ops', 'status']);
    verify();
    if (result.kind === 'missing') return { missing: true as const };
    const ops = decoded(result);
    if (!record(ops?.queue) || !Array.isArray(ops?.jobs)) return {};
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
      read(cell, ['watch', job.id, '--once'], verify).then(raw => jobState(raw, job.id, job.slug))));
    return { ...daemon, jobs: daemon.jobs.map((job, index) => ({ ...job, ...states[index], context: states[index]?.context ?? job.context })) };
  }

  /** How many jobs in scope run or wait for an answer: one ops status per Cell. */
  async function running(cells: Cell[], verify: Verify) {
    const daemons = await mapLimited(cells, pairConcurrency, cell => daemonJobs(cell, verify));
    if (daemons.every(daemon => daemon.missing)) return { running: null, unavailable: jobsUnavailable };
    const failed = cells.filter((_, index) => !daemons[index].jobs);
    if (failed.length === cells.length) return { running: null, error: jobsUnavailable };
    return { running: daemons.reduce((sum, daemon) => sum + (daemon.jobs?.filter(job => activeJobStatuses.has(job.status)).length ?? 0), 0),
      ...(failed.length ? { error: `当前无法读取 ${failed.map(cell => cell.profile).join('、')} 的运行工单。` } : {}) };
  }

  async function cards(cells: Cell[], verify: Verify) {
    const actives = await mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify));
    if (actives.every(active => active.missing)) return { pfPresent: false, cards: null, unavailable: jobsUnavailable };
    const failed = cells.filter((_, index) => !actives[index].jobs);
    if (failed.length === cells.length) return { pfPresent: true, cards: null, error: jobsUnavailable };
    // Goals come from the queue of the pairs that have jobs only.
    const wanted = distinctPairs(cells.flatMap((cell, index) => [...new Set(actives[index].jobs?.map(job => job.project))]
      .map(project => ({ workspace: cell.cwd, profile: cell.profile, project }))));
    const queues = await mapLimited(wanted, pairConcurrency, pair => queue(pair, verify));
    verify();
    const listed = new Map(queues.flatMap(items => items ?? []).map(item => [`${item.profile}\n${item.id}`, item]));
    return { pfPresent: true, cards: cells.flatMap((cell, index) => (actives[index].jobs ?? []).map(
      ({ id, slug, project, status, model, context, currentStep, question }) => {
        const item = listed.get(`${cell.profile}\n${id}`);
        return { job: { wi: id, slug, status, profile: cell.profile, project },
          ...(item?.slug === slug && item.goal ? { goal: item.goal } : {}),
          ...(currentStep ? { currentStep } : {}), ...(question ? { question } : {}),
          ...(model ? { model } : {}), ...(context ? { context } : {}) };
      })),
    ...(failed.length ? { error: `当前无法读取 ${failed.map(cell => cell.profile).join('、')} 的运行工单。` } : {}) };
  }

  /** Every pair's queue, with the current step of each item its Cell's daemon runs. */
  async function listing(selected: Pair[], verify: Verify) {
    const pairs = distinctPairs(selected);
    const cells = cellsOf(selected);
    const [queues, actives] = await Promise.all([
      mapLimited(pairs, pairConcurrency, pair => queue(pair, verify)),
      mapLimited(cells, pairConcurrency, cell => activeJobs(cell, verify)),
    ]);
    verify();
    const steps = new Map(cells.flatMap((cell, index) => (actives[index].jobs ?? []).flatMap(job =>
      job.currentStep ? [[JSON.stringify([cell.profile, job.id, job.slug]), job.currentStep]] : [])));
    const items = queues.flatMap(rows => rows ?? []).map(item => {
      const step = steps.get(JSON.stringify([item.profile, item.id, item.slug]));
      return step ? { ...item, currentStep: step } : item;
    });
    const failed = pairs.filter((_, index) => !queues[index]);
    if (failed.length === pairs.length) return { items: [], unavailable: workUnavailable };
    return { items, ...(failed.length ? { unavailable: `当前无法读取 ${failed.map(pairName).join('、')} 的工单。` } : {}) };
  }

  async function tasks(cells: Cell[], verify: Verify) {
    const lists = await mapLimited(cells, pairConcurrency, cell => read(cell, ['task', 'list'], verify));
    const failed = cells.filter((_, index) => !Array.isArray(lists[index]?.tasks));
    if (failed.length === cells.length) return { tasks: [], unavailable: taskUnavailable };
    const rows = cells.flatMap((cell, index) => {
      const raw = lists[index]?.tasks;
      return Array.isArray(raw) ? projectRows(raw, value => taskRow(value, cell)) : [];
    });
    return { tasks: rows, ...(failed.length ? { unavailable: `当前无法读取 ${failed.map(cell => cell.profile).join('、')} 的任务。` } : {}) };
  }

  async function dispatchView(cell: Cell, wi: string, verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw new HttpError(503, dispatchUnavailable);
    if (foreign) throw new HttpError(403, workOutOfScope);
    if (!item) throw new HttpError(404, workMissing);
    const result = await run(cell, ['override', wi]);
    verify();
    if (declined(result)) {
      const message = pfMessage(result);
      if (message) throw refused(409, message);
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

  async function override(cell: Cell, wi: string, args: string[], verify: Verify) {
    if (overriding.has(wi)) throw refused(409, '此工单已有派发设置正在保存。');
    overriding.add(wi);
    try {
      await writable(cell, wi, verify);
      const result = await run(cell, ['override', wi, ...args], writeTimeout);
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
      const message = writeRefusal(result, 'override');
      if (message) throw refused(409, message);
      throw new HttpError(502, overrideUnknown, { ok: false, outcome: 'unknown' });
    } finally { overriding.delete(wi); }
  }

  /**
   * One `pf file create`: the title as --goal, the goal text (what to deliver and how to accept it) as the body.
   * A lane makes it an execution ticket the daemon can claim; without one it is only registered.
   */
  async function create(pair: Scoped, input: Data, verify: Verify) {
    const { goal, content, bundle } = input as { goal: string; content: string; bundle?: string };
    if (creating.has(pair.profile)) throw refused(409, '已有工单正在创建，请稍候。');
    creating.add(pair.profile);
    try {
      // The equals form keeps a leading dash; the body rides stdin so '@path' is never read as a file.
      const result = await run(pair, ['file', 'create', `--project=${pair.project}`, `--goal=${goal.trim()}`,
        ...(bundle ? [`--bundle=${bundle}`] : []), '--content=-'], writeTimeout, content);
      verifyWritten(verify);
      const created = workRow(decoded(result), pair);
      if (created) return { ok: true, item: created };
      const message = writeRefusal(result, 'file create');
      if (message) throw refused(409, message);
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
      // The equals form preserves leading dashes and all of the original words.
      const result = await run(cell, ['answer', wi, `--text=${text}`], answerTimeout);
      verifyWritten(verify);
      if (result.kind === 'json') {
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
  async function transcript(cell: Cell, wi: string, selection: string[], verify: Verify) {
    const { item, unavailable, foreign } = await findWork(cell, wi, verify);
    if (unavailable) throw new HttpError(503, transcriptUnavailable);
    if (foreign) throw new HttpError(403, workOutOfScope);
    if (!item) throw new HttpError(404, workMissing);
    const result = await run(cell, ['watch', wi, '--transcript', ...selection]);
    verify();
    if (declined(result) && result.code === 'CORE-404') return { transcript: null, unavailable: transcriptNoCapsule };
    if (declined(result) && result.code === 'DAEMON-400') throw refused(400, pfMessage(result) ?? '步骤记录的选择参数无效。');
    const page = transcriptPage(decoded(result), wi);
    if (!page) throw new HttpError(503, transcriptUnavailable);
    return { transcript: page };
  }

  /** The transcript selection as pf flags; a conflict or an out-of-range value is refused before any pf call. */
  function transcriptSelection(query: URLSearchParams): string[] {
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
    return [...(step !== null ? ['--step', step] : []), ...(round ? ['--round', round] : []), ...(spawn ? ['--spawn', spawn] : []),
      ...(after !== null ? ['--after', after] : []), ...(limit !== null ? ['--limit', limit] : [])];
  }

  /** The Cell a single-item request names; refused when the Cell has no pair in scope. */
  async function cellFor(profile: unknown, workspace: string | undefined, verify: Verify): Promise<Cell> {
    if (!isProfile(profile)) throw refused(400, 'Cell 名称无效。');
    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs) throw new HttpError(503, scopeUnavailable);
    const cell = cellsOf(pairs).find(candidate => candidate.profile === profile);
    if (!cell) throw new HttpError(403, cellOutOfScope);
    return cell;
  }

  async function write(kind: string, input: Data, verify: Verify) {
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
      const args = overrideArgs(input);
      return override(await cellFor(input.profile, workspaceParam(input.workspace), verify), input.wi as string, args, verify);
    }
    const { goal, content, bundle, profile, project, workspace } = input;
    if (Object.keys(input).some(key => !['goal', 'content', 'bundle', 'profile', 'project', 'workspace'].includes(key)) ||
        typeof goal !== 'string' || !goal.trim() || [...goal].length > 500 || !goal.isWellFormed() || controls.test(goal) ||
        typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > contentCap || !content.isWellFormed() ||
        textControls.test(content) || (bundle !== undefined && !matches(bundle, bundleName))) {
      throw refused(400, '工单标题、目标或执行方案无效。');
    }
    if (!isProfile(profile) || !isProject(project)) throw refused(400, '请指定工单的 Cell 和项目。');
    const directory = workspaceParam(workspace);
    if (!directory) throw refused(400, '请指定工单所属的工作空间。');
    const pairs = await scopePairs(scope, directory);
    verify();
    if (!pairs) throw refused(503, scopeUnavailable);
    const pair = pairs.find(candidate => candidate.profile === profile && candidate.project === project);
    if (!pair) throw refused(403, pairOutOfScope);
    return create({ profile, project, cwd: pair.workspace }, input, verify);
  }

  return async (req, res, url, { verify }) => {
    const route = /^\/api\/polyforge\/(work-items|tasks|cards|running|watch|answer|override|transcript)(?:\/([^/]+))?$/.exec(url.pathname);
    if (!route) return false;
    const [, kind, id] = route;
    if (id && kind !== 'work-items' && kind !== 'tasks') return false;
    const writing = req.method === 'POST' && (kind === 'answer' || kind === 'override' || (kind === 'work-items' && !id));
    if (!writing && (req.method !== 'GET' || kind === 'answer')) throw new HttpError(405, 'Method not allowed.');
    const query = url.searchParams;
    if (writing) {
      let answered: Data;
      try {
        verify();
        if ([...query.keys()].length) throw new HttpError(400, '查询参数无效。');
        const input = await readJson(req, kind === 'answer' ? answerBodyCap : kind === 'override' ? 4096 : createBodyCap);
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
      : id ? ['workspace', 'profile'] : ['workspace', 'profile', 'project'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw refused(400, '查询参数无效。');
    }
    const wi = query.get('wi');
    if ((id && !matches(id, kind === 'tasks' ? taskId : workItemId)) || (single && !id && !matches(wi, workItemId))) {
      throw refused(400, '工单或任务 ID 无效。');
    }
    const selection = kind === 'transcript' ? transcriptSelection(query) : [];
    const workspace = workspaceParam(query.get('workspace'));
    const profile = query.get('profile');
    const project = query.get('project');
    if ((profile !== null && !isProfile(profile)) || (project !== null && !isProject(project))) throw refused(400, 'Cell 或项目名称无效。');

    if (single) {
      if (profile === null) throw refused(400, '请指定 Cell。');
      const cell = await cellFor(profile, workspace, verify);
      if (kind === 'transcript') {
        json(res, 200, await transcript(cell, wi as string, selection, verify));
      } else if (kind === 'override') {
        json(res, 200, await dispatchView(cell, wi as string, verify));
      } else if (kind === 'watch') {
        const { item, foreign } = await findWork(cell, wi as string, verify);
        if (foreign) throw new HttpError(403, workOutOfScope);
        // Pi Web's additional --demand flag arms background summarization.
        const raw = item && await read(cell, ['watch', item.id, '--once'], verify);
        const status = item && watchStatus(raw || undefined, item);
        json(res, 200, status ? { status } : { status: null, error: watchUnavailable });
      } else if (kind === 'tasks') {
        const result = await run(cell, ['task', 'show', id]);
        verify();
        if (declined(result) && result.code === 'DAEMON-404') throw new HttpError(404, '未找到此任务。');
        const value = decoded(result);
        if (!value || value.id !== id) throw new HttpError(503, taskUnavailable);
        const owner = record(value.spec)?.project;
        if (!isProject(owner) || !cell.projects.includes(owner)) throw new HttpError(403, '任务所属项目不在当前工作空间范围内。');
        const task = taskRow(value, cell, true);
        if (!task) throw new HttpError(503, taskUnavailable);
        const content = cappedText(value.report, bodyCap);
        json(res, 200, { task: { ...task, ...(content ? { content } : {}) } });
      } else {
        const { item, value, unavailable, foreign } = await findWork(cell, id, verify);
        if (foreign) throw new HttpError(403, workOutOfScope);
        if (!item) throw new HttpError(unavailable ? 503 : 404, unavailable ? workUnavailable : workMissing);
        const content = cappedText(value?.content, bodyCap);
        json(res, 200, { item: { ...item, ...(content !== undefined ? { content } : {}) } });
      }
      return true;
    }

    const pairs = await scopePairs(scope, workspace);
    verify();
    const empty = kind === 'cards' ? { pfPresent: null, cards: null } : kind === 'running' ? { running: null }
      : { [kind === 'tasks' ? 'tasks' : 'items']: [] };
    if (!pairs?.length) {
      json(res, 200, { ...empty, pairs: pairs ?? [], unavailable: pairs ? noPairs : scopeUnavailable });
      return true;
    }
    const selected = pairs.filter(pair => (profile === null || pair.profile === profile) && (project === null || pair.project === project));
    if (!selected.length) throw new HttpError(403, project === null ? cellOutOfScope : pairOutOfScope);
    const cells = cellsOf(selected);
    const body = kind === 'cards' ? await cards(cells, verify) : kind === 'running' ? await running(cells, verify)
      : kind === 'tasks' ? await tasks(cells, verify) : await listing(selected, verify);
    verify();
    json(res, 200, { ...body, pairs });
    return true;
  };
}
