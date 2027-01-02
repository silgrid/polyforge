import { object as record, validWorkItem, workedBySession, type SubmitReply, type SubmitStage } from '@polyforge/contract';
import { commentAnswer, commentInput, jsonOf, pfStatus, PfRefusal, verifyWritten, wistatus, type CommentInput } from '@polyforge/contract/host';
import { asPfError, failure, line, PfError } from '@polyforge/kernel';
import { isProfile, isProject, pairOutOfScope, scopePairs, scopeUnavailable, workspaceParam, type Cell } from '@polyforge/workspace';
import { refused, type Data } from './service.ts';
import { errorReason, fileCreate, fileReadyExempt, pageWords, worded } from './verbs/file/ops.ts';
import { submitTicket, type LaneRequires } from './verbs/submit/ops.ts';
import { cellFor, findWork, type CreateInput, type PrepInput, type WorkCtx } from './work-ctx.ts';
import {
  bundleName, controls, decoded, matches, pfMessage, textControls, workMissing, workOutOfScope, workRow,
  workUnavailable, writeFailure, writeRefusal, type Scoped, type Verify,
} from './work-rows.ts';
import { overrideChange, overrideInput, overrideRow, type OverrideAction } from './work-watch.ts';

type OpContext = Parameters<typeof fileCreate>[0];
type CliContext = { requiresAcceptance: LaneRequires };

const writeTimeout = 60_000;
const contentCap = 128 * 1024;
const overrideUnknown = '无法确认派发设置是否已保存，请刷新核对。';
const createUnknown = '无法确认工单是否已创建，请刷新核对，勿重复提交。';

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

export async function prepareWork(ctx: OpContext, cli: CliContext, { wi, action, approve, onReady, onClosed }: PrepInput) {
  if (action === 'submit') {
    const { raw } = await submitTicket(ctx, { wi, approve, onReady, laneRequires: (...lane) => cli.requiresAcceptance(...lane) });
    return jsonOf(raw);
  }
  return onClosed?.(await closeChecked(ctx, wi));
}

async function closeChecked({ hub }: OpContext, wi: string) {
  const changed = '这张工单已经变了，不再等你核对，没有关；刷新后再看';
  const { project, status, bundle_name, waiting_on } = await hub.getWorkItem(wi);
  if (status === wistatus.StatusDone && !bundle_name) return project;
  if (status !== wistatus.StatusReady || bundle_name || waiting_on !== 'owner') {
    throw worded(new PfError('CORE-409', 'the ticket does not wait for its owner\'s check'),
      workedBySession(bundle_name) ? '这张工单在会话里直接做，由会话收尾，不能在这里关' : bundle_name ? '这张工单带着工作流，由工作流收尾，不能在这里关' : changed);
  }
  try { await hub.wrapWorkItem(wi, { note: '用户核对通过' }); } catch (error) {
    const refusal = asPfError(error);
    if (refusal?.code === 'AUTH-403') throw worded(refusal, '只有工单的报告人、项目维护者或管理员能关这张工单，请他们来点');
    if (refusal?.code === 'CORE-410') throw worded(refusal, '这张工单已经结束了，刷新后再看');
    if (refusal?.code !== 'CORE-409') throw error;
    throw worded(refusal, errorReason(refusal) === 'OPEN_CHILDREN' ? '这张工单还有没结束的子工单，子工单都结束后才能关' : changed);
  }
  return project;
}

async function writable(ctx: WorkCtx, cell: Cell, wi: string, verify: Verify) {
  const { item, unavailable, foreign } = await findWork(ctx, cell, wi, verify);
  if (unavailable) throw refused(503, workUnavailable);
  if (foreign) throw refused(403, workOutOfScope);
  if (!item) throw refused(404, workMissing);
}

async function override(ctx: WorkCtx, cell: Cell, wi: string, change: { step: string; action: OverrideAction }, verify: Verify) {
  const { source, at, overriding } = ctx;
  if (overriding.has(wi)) throw refused(409, '此工单已有派发设置正在保存。');
  overriding.add(wi);
  try {
    await writable(ctx, cell, wi, verify);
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
    const refusal = writeRefusal(result, 'override');
    if (refusal) throw refusal;
    throw failure(502, overrideUnknown, { ok: false, outcome: 'unknown' });
  } finally { overriding.delete(wi); }
}

async function comment(ctx: WorkCtx, cell: Cell, wi: string, input: CommentInput, verify: Verify) {
  const { source, at } = ctx;
  await writable(ctx, cell, wi, verify);
  const result = await source.comment(at(cell, writeTimeout), wi, input);
  verifyWritten(verify);
  return commentAnswer(result, '这张工单');
}

async function create(ctx: WorkCtx, pair: Scoped, input: Data, verify: Verify) {
  const { source, at, creating } = ctx;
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

async function prep(ctx: WorkCtx, input: Data, { wi, action, approve }: PrepInput, verify: Verify) {
  const { source, at } = ctx;
  let cell: Cell;
  try {
    cell = await cellFor(ctx, input.profile, workspaceParam(input.workspace), verify);
    await writable(ctx, cell, wi, verify);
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

export async function handleWrite(ctx: WorkCtx, kind: string, input: Data, verify: Verify, id?: string) {
  const { scope } = ctx;
  if (kind === 'comments') {
    const written = commentInput(input.body, input.replyTo);
    if (!written || Object.keys(input).some(key => !['profile', 'workspace', 'body', 'replyTo'].includes(key)) || !validWorkItem(id)) {
      throw refused(400, '评论参数无效。');
    }
    return comment(ctx, await cellFor(ctx, input.profile, workspaceParam(input.workspace), verify), id, written, verify);
  }
  if (kind === 'prep') {
    const { wi, action, approve } = input;
    if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'action', 'approve'].includes(key)) || !validWorkItem(wi) ||
        (action !== 'submit' && action !== 'close') || (approve !== undefined && typeof approve !== 'boolean')) {
      throw refused(400, '工单 ID 或操作无效。');
    }
    return prep(ctx, input, { wi, action, approve }, verify);
  }
  if (kind === 'override') {
    if (Object.keys(input).some(key => !['wi', 'profile', 'workspace', 'step', 'action', 'models'].includes(key)) ||
        !validWorkItem(input.wi)) {
      throw refused(400, '派发设置参数无效。');
    }
    const change = overrideChange(input);
    return override(ctx, await cellFor(ctx, input.profile, workspaceParam(input.workspace), verify), input.wi as string, change, verify);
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
  return create(ctx, { profile, project, cwd: pair.workspace }, input, verify);
}
