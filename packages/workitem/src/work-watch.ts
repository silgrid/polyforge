import { candidateString, isCandidateParts, object as record, validWorkItem, workedBySession } from '@polyforge/contract';
import { failureReport, PfRefusal, readFailure, type ReadFailure } from '@polyforge/contract/host';
import { count } from '@polyforge/hub/host';
import { failure, line, utf8Prefix } from '@polyforge/kernel';
import { isProject, type Cell } from '@polyforge/workspace';
import { refused, type Data } from './service.ts';
import { findWork, readTimeout, type WorkCtx } from './work-ctx.ts';
import {
  contextUsage, decoded, declined, matches, pfMessage, projectRows, slugProject, stepId, timestamp, tokenName,
  workMissing, workOutOfScope, workRow, writeFailure, type Verify, type WorkRow,
} from './work-rows.ts';

const eventLimit = 40;
const watchedJobs = 16;
const transcriptMaxLimit = 1000;
const transcriptMaxSelector = 2 ** 31;
const transcriptMaxAfter = 2n ** 62n;
const transcriptFieldCap = 256 * 1024;
const watchUnavailable = '无法读取工单运行状态。';
const dispatchUnavailable = '无法读取派发设置。';
const transcriptUnavailable = '无法读取步骤记录。';
const transcriptNoCapsule = '此主机无此工单的步骤记录';

export type TranscriptSelection = { step?: string; round?: string; spawn?: string; after?: string; limit?: string };
export type OverrideAction = { skip: true } | { unskip: true } | { clearModels: true } | { models: string };

function watchedExecution(raw: Data | undefined, id: string, slug: string) {
  if (raw?.known !== true || raw.work_item !== id || raw.slug !== slug || raw.lock_only === true) return;
  const execution = record(raw.execution);
  const workflowStatus = line(execution?.workflow_status, 64);
  if (!execution || !workflowStatus) return;
  return { execution, workflowStatus };
}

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
  // '~' sorts after every digit by code unit; by locale it would sort first.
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

export function watchNote(raw: Data | undefined, item: WorkRow): string | undefined {
  if (raw?.work_item !== item.id || typeof raw.known !== 'boolean') return;
  if (raw.lock_only === true) {
    const code = line(raw.progress_error, 64);
    return `执行此工单的机器暂时没有回应${code ? `（${code}）` : ''}，此主机看不到它的执行步骤，请稍后刷新。`;
  }
  if (raw.known) return raw.execution === undefined ? '工单已开始执行，还没有步骤记录。' : undefined;
  if (raw.queued === true) return '工单已提交到此主机，等待开始执行。';
  if (!item.bundle_name) return '登记工单只作记录，不会执行，没有执行步骤。';
  if (workedBySession(item.bundle_name)) return '这张工单在会话里直接做，没有执行步骤。';
  switch (line(raw.hub_status, 64) ?? item.status) {
    case 'draft': case 'needs_owner': case 'ready': return '还没有开始执行。';
    case 'running': case 'paused': case 'parked': case 'wrapping': return '此工单由其他机器执行，此主机看不到它的执行步骤。';
    case 'canceled': return '工单已取消，此主机没有它的执行记录。';
    case 'done': case 'failed': return '此主机没有此工单的执行记录：它在其他机器上执行，或此主机的记录已清理。';
    default: return '此主机没有此工单的执行记录。';
  }
}

export const watchElsewhere = new Map([
  ['CORE-410', '执行此工单的机器已从 AIHub 注销，看不到它的执行步骤'],
  ['CORE-501', '执行此工单的机器不支持跨机查看，此主机看不到它的执行步骤'],
]);

export function overrideRow(value: unknown) {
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

export function overrideChange(input: Data): { step: string; action: OverrideAction } {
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

export function overrideInput(wi: string, change?: { step: string; action: OverrideAction }) {
  const a = change?.action;
  return { wi, step: change?.step ?? '', models: a && 'models' in a ? a.models : '', clearModels: !!a && 'clearModels' in a,
    skip: !!a && 'skip' in a, unskip: !!a && 'unskip' in a, param: '', clearParam: '', by: '' };
}

function selectorParam(value: string | null, max: number): string | undefined {
  if (value === null) return;
  if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > max) throw refused(400, '步骤记录的选择参数越界。');
  return value;
}

function transcriptText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed()) return;
  return utf8Prefix(value, transcriptFieldCap);
}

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

export async function watchRead(ctx: WorkCtx, cell: Cell, wi: string, verify: Verify) {
  const { watch } = ctx;
  const found = await findWork(ctx, cell, wi, verify);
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
  const note = watchNote(raw, item) ?? (result instanceof PfRefusal && result.code ? watchElsewhere.get(result.code) : undefined);
  if (note) return { status: null, note: result instanceof PfRefusal ? `${note}（${result.code}）。` : note };
  return failed(readFailure(cell.profile, '读取执行步骤', 'watch', cell, readTimeout, result, '可读的执行快照（work_item、known 与 execution）'));
}

async function daemonJobs(ctx: WorkCtx, cell: Cell, verify: Verify) {
  const { source, at, sharedStatus } = ctx;
  const result = await sharedStatus(cell.profile, () => source.status(at(cell)));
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
    if (!row || !validWorkItem(row.work_item_id) || !project || !isProject(project) || !cell.projects.includes(project) ||
        (row.profile !== undefined && row.profile !== cell.profile) || !slug || slugProject(slug) !== project ||
        (row.waiting_for_slot !== undefined && typeof row.waiting_for_slot !== 'boolean') || seen.has(row.work_item_id)) continue;
    seen.add(row.work_item_id);
    submitted.push({ id: row.work_item_id, slug, project, waiting: row.waiting_for_slot === true });
  }
  return { jobs: projectRows(ops.jobs, value => {
    const job = record(value);
    const project = slugProject(job?.slug);
    if (!job || !validWorkItem(job.work_item_id) || !project || !cell.projects.includes(project) ||
        (job.profile !== undefined && job.profile !== cell.profile)) return;
    const status = line(job.status, 64);
    const model = line(job.candidate, 256);
    const context = contextUsage(job.context);
    if (status) return { id: job.work_item_id, slug: job.slug as string, project, status,
      ...(model ? { model } : {}), ...(context ? { context } : {}) };
  }).slice(0, 200), submitted };
}

export async function activeJobs(ctx: WorkCtx, cell: Cell, verify: Verify) {
  const { watch } = ctx;
  const daemon = await daemonJobs(ctx, cell, verify);
  if (!daemon.jobs) return daemon;
  const states = await Promise.all(daemon.jobs.slice(0, watchedJobs).map(job =>
    watch(cell, job.id).then(result => {
      verify();
      return jobState(decoded(result), job.id, job.slug);
    })));
  return { ...daemon, jobs: daemon.jobs.map((job, index) => ({ ...job, ...states[index], context: states[index]?.context ?? job.context })) };
}
type ActiveJobs = Awaited<ReturnType<typeof activeJobs>>;

export async function dispatchView(ctx: WorkCtx, cell: Cell, wi: string, verify: Verify) {
  const { source, at } = ctx;
  const { item, unavailable, foreign } = await findWork(ctx, cell, wi, verify);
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

export async function transcript(ctx: WorkCtx, cell: Cell, wi: string, selection: TranscriptSelection, verify: Verify) {
  const { source, at } = ctx;
  const { item, unavailable, foreign } = await findWork(ctx, cell, wi, verify);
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

export function transcriptSelection(query: URLSearchParams): TranscriptSelection {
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
