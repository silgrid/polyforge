import type { AihubClient, CreateWorkItemRequest } from '@polyforge/hub';
import { api, ERROR_CODES, parseOrdered, wistatus } from '@polyforge/contract/host';
import { answerStrings } from '@polyforge/contract/host';
import { asPfError, errorText, PfError, WrappedError } from '@polyforge/kernel';
import { afterDependenciesOf, releasePlanOf } from '@polyforge/contract/host';
import type { Op, WorkContext } from '../context.ts';

type RawJSON = Buffer;
export function displayName(slug: string | undefined | null, id: string | undefined | null): string {
  return slug || id || '';
}

const terminal = new Set(wistatus.TerminalStatuses);

/** An empty answer is an empty body. */
function raw(b: Buffer | null): RawJSON {
  return b ?? Buffer.alloc(0);
}

function text(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
}

/** The refusal names pf commands, which a page cannot run, so it carries the page's own words too. */
export const worded = <E extends Error>(error: E, page: string): E => Object.assign(error, { page });

/** The refusal's own or those of the one it wraps; undefined when it has none. */
export function pageWords(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return 'page' in error ? String(error.page) : pageWords(error.cause);
}

/** The refusal's extra.reason; "" when none or unreadable. */
export function errorReason(ae: PfError): string {
  if (ae.extra === undefined || ae.extra.text.length === 0) return '';
  try {
    return answerStrings(parseOrdered(ae.extra.text), ['reason'], 'reason').reason ?? '';
  } catch {
    return '';
  }
}

/** Puts the server's reason (DEPENDENCY_CYCLE, IMMUTABLE …) in front of the detail: the envelope line would drop it. */
export function reasonErr(err: unknown): unknown {
  const ae = asPfError(err);
  if (ae === null) return err;
  const reason = errorReason(ae);
  return reason !== '' ? new PfError(ae.code, reason + ': ' + ae.detail, ae.extra) : err;
}

/** number or bigint, for comparing. */
function seqOf(w: api.WorkItem): bigint {
  const s = w.seq as number | bigint | undefined;
  return typeof s === 'bigint' ? s : BigInt(Math.trunc(s ?? 0));
}

/**
 * For AIHub's CORE-409 OPEN_ON_BUNDLE: names the open work item and its status, and how to run or drop one no machine
 * ever claimed. AIHub's own refusal stands when the open one cannot be read; any other error is answered as it is.
 */
export async function openOnBundleRefusal(hub: AihubClient, req: CreateWorkItemRequest, err: unknown): Promise<unknown> {
  const ae = asPfError(err);
  if (ae === null || ae.code !== ERROR_CODES.ErrCoreConflict || errorReason(ae) !== 'OPEN_ON_BUNDLE' || req.bundle_name === null || req.bundle_name === undefined) return err;
  let items: api.WorkItem[] | null;
  try {
    items = await hub.listWorkItems({ project: req.project ?? '', bundle: req.bundle_name, limit: 200 });
  } catch {
    return err;
  }
  let open: api.WorkItem | null = null;
  for (const it of items ?? []) {
    if (terminal.has(it.status ?? '')) continue;
    if (open === null || seqOf(it) < seqOf(open)) open = it;
  }
  if (open === null) return err;
  const name = displayName(open.slug, open.id);
  let msg = `file create: ${name} of ${req.project ?? ''} is ${open.status ?? ''} on the lane ${req.bundle_name}, which declares exclusive: true — one unfinished work item at a time, nothing was filed`;
  if (wistatus.PrepStatuses.includes(open.status ?? '') && (open.assignee === null || open.assignee === undefined)) {
    msg += `; it was filed at ${open.created_at ?? ''} and no machine has claimed it: unless its filer is submitting it right now, run it with \`pf submit ${name}\` or drop it with \`pf cancel ${name}\``;
  }
  return new PfError(ae.code, msg, ae.extra);
}

export interface FileCreateInput {
  req: CreateWorkItemRequest;
  /** the caller has judged the cutoff itself, or overrides it */
  afterCutoff?: boolean;
}

/** Past the version's cutoff: the version's next milestone (null: none). A version ticket itself is never moved. */
export async function cutoffMilestone(ctx: WorkContext, project: string, milestone: string, attrs: Record<string, unknown> | null | undefined, afterCutoff: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }> {
  if (releasePlanOf(attrs ?? null).plan !== null) return { milestone, redirected: false, cutoff_at: '' };
  return ctx.cutoff(ctx.hub, project, milestone, Date.now(), afterCutoff);
}

/** An exclusive lane's OPEN_ON_BUNDLE refusal names the open work item. */
export const fileCreate: Op<FileCreateInput, RawJSON> = async (ctx, { req, afterCutoff }) => {
  if (req.milestone && req.project) {
    const d = await cutoffMilestone(ctx, req.project, req.milestone, req.attrs, afterCutoff ?? false);
    if (d.redirected) req = { ...req, milestone: d.milestone };
  }
  let created: Buffer | null;
  try {
    created = await ctx.hub.createWorkItem(req);
  } catch (err) {
    throw await openOnBundleRefusal(ctx.hub, req, err);
  }
  return raw(created);
};

/**
 * A draft just bound to a lane that requires no acceptance has no plan to review, so it moves to ready; on any other
 * lane it waits for its review. Answers why the move failed ('' = moved, or nothing to move); the ticket stays draft
 * then.
 */
export const fileReadyExempt: Op<{ ref: string; status?: string; requiresAcceptance: () => Promise<boolean> }, string> = async (ctx, { ref, status, requiresAcceptance }) => {
  if (await requiresAcceptance()) return '';
  try {
    const from = status ?? (await ctx.hub.getWorkItem(ref)).status ?? '';
    if (from === wistatus.StatusDraft) {
      await ctx.hub.transitionWorkItem(ref, { from, to: wistatus.StatusReady, note: 'the lane needs no preparation' });
    }
    return '';
  } catch (err) {
    return errorText(err);
  }
};

/** deps: also read the dependency view. events: AIHub's event history, in attrs.events. */
export interface FileShowInput {
  ref: string;
  deps: boolean;
  events?: boolean;
}
/** deps is null unless asked for. */
export interface FileShowResult {
  wi: RawJSON;
  deps: RawJSON | null;
}

export const fileShow: Op<FileShowInput, FileShowResult> = async (ctx, { ref, deps, events }) => {
  const wi = raw(await ctx.hub.getWorkItemRaw(ref, events === true));
  return { wi, deps: deps ? raw(await ctx.hub.dependenciesRaw(ref)) : null };
};

/** body holds only the fields the caller gives; null clears milestone, waiting_on, bundle_name, parent_id. */
export interface FileEditInput {
  ref: string;
  body: Record<string, unknown>;
  /** as FileCreateInput.afterCutoff */
  afterCutoff?: boolean;
}

/** The refusal is AIHub's as it is. A lane bound to a draft needs fileReadyExempt after. */
export const fileEdit: Op<FileEditInput, RawJSON> = async (ctx, { ref, body, afterCutoff }) => {
  if (typeof body.milestone === 'string' && body.milestone !== '' && !afterCutoff) {
    const wi = await ctx.hub.getWorkItem(ref);
    if (wi.milestone !== body.milestone) {
      const d = await cutoffMilestone(ctx, wi.project, body.milestone, wi.attrs, false);
      if (d.redirected) body = { ...body, milestone: d.milestone };
    }
  }
  return raw(await ctx.hub.patchWorkItem(ref, body));
};

export interface FileCommentInput {
  ref: string;
  req: api.AddCommentRequest;
}

/** There is no edit and no delete. */
export const fileComment: Op<FileCommentInput, RawJSON> = async (ctx, { ref, req }) => raw(await ctx.hub.addComment(ref, req));

/** For kind blocks, blocking blocks blocked. */
export interface FileDepEdge {
  blocking: string;
  blocked: string;
  kind: string;
}

/** Answers blocked's dependency view. */
export const fileDepAdd: Op<FileDepEdge, RawJSON> = async (ctx, { blocking, blocked, kind }) => raw(await ctx.hub.addDependency(blocking, blocked, kind));

/** Answers blocked's dependency view. */
export const fileDepRm: Op<FileDepEdge, RawJSON> = async (ctx, { blocking, blocked, kind }) => raw(await ctx.hub.removeDependency(blocking, blocked, kind));

/** Both sides. */
export const fileDepList: Op<{ ref: string }, RawJSON> = async (ctx, { ref }) => raw(await ctx.hub.dependenciesRaw(ref));

/** For an AI-started ticket without a maintainer's approval; '' when it needs none. */
export function approvalMissing(wi: api.WorkItem, approve: boolean): string {
  const source = wi.source ?? '';
  if (approve || !wistatus.approvalNeeded(source, wi.attrs as Record<string, unknown> | null | undefined)) return '';
  return `this ticket was started by an AI (source ${source}) and needs a maintainer's approval — ` +
    'add --approve only when the owner has said so, or approve it on the work item page';
}

/**
 * Predecessors that failed or were canceled never finish, so the ticket would never be claimed. Read off its
 * dependencies: AIHub fills `waiting_for` for a ready ticket only.
 */
export async function deadPredecessors(hub: Pick<AihubClient, 'dependenciesRaw'>, id: string): Promise<{ slug: string; status: string }[]> {
  const deps = JSON.parse(text(raw(await hub.dependenciesRaw(id)))) as { blocked_by?: { slug: string; status: string; kind: string }[] | null };
  return (deps.blocked_by ?? []).filter((e) => e.kind === 'blocks' && (e.status === wistatus.StatusFailed || e.status === wistatus.StatusCanceled))
    .map(({ slug, status }) => ({ slug, status }));
}

/**
 * First the blocks edges the analysis's 依赖 line names, then the move, fenced by the ticket as it was read. A refused
 * edge throws before the move; edges already written stay, and writing them again has no effect. A dead predecessor
 * refuses the move: AIHub would answer it as done and send the ticket to needs_owner in the same write.
 */
export async function moveToReady(hub: Pick<AihubClient, 'addDependency' | 'dependenciesRaw' | 'patchWorkItem'>, wi: api.WorkItem, approve: boolean, note?: string): Promise<RawJSON> {
  for (const blocking of afterDependenciesOf(wi.content ?? '', wi.project ?? '')) {
    try {
      await hub.addDependency(blocking, wi.id, 'blocks');
    } catch (err) {
      const why = `${displayName(wi.slug, wi.id)}: the analysis's 依赖 line names ${blocking}, and the edge ${blocking} blocks this ticket was refused — the ticket was not confirmed; correct the line (pf file edit) and run the same command again: `;
      const ae = asPfError(err);
      if (ae === null) throw new WrappedError(why, err);
      const restated = new PfError(ae.code, why + ae.detail, ae.extra);
      // Only AIHub's own verdict on the edge says that the line is wrong.
      if (ae.httpStatus >= 500 || ae.code === ERROR_CODES.ErrAuthForbidden) throw restated;
      throw worded(restated, `正文「依赖」一行写的前置票 ${blocking} 加不上，先在会话里改正这一行`);
    }
  }
  const dead = await deadPredecessors(hub, wi.id);
  if (dead.length > 0) {
    const name = displayName(wi.slug, wi.id);
    throw worded(new PfError(ERROR_CODES.ErrCoreConflict, `${name} waits on ${dead.map((d) => `${d.slug} (${d.status})`).join(', ')}, which will never finish, so it was not moved to ready — ` +
      `remove the edge (${dead.map((d) => `pf file dep rm ${d.slug} ${name}`).join('; ')}) or change the plan`),
      `前置票 ${dead.map((d) => `${d.slug} ${d.status === wistatus.StatusFailed ? '已失败' : '已取消'}`).join('、')}，不会再完成；去掉这条依赖或改方案`);
  }
  const transition = { from: wi.status, to: wistatus.StatusReady, ...(note ? { note } : {}), ...(approve ? { approve: true } : {}) };
  try {
    return raw(await hub.patchWorkItem(wi.id, { expected_updated_at: wi.updated_at, transition }));
  } catch (err) {
    const ae = asPfError(err);
    if (ae?.code === ERROR_CODES.ErrAuthForbidden) {
      throw worded(ae, approve ? '这张票是 AI 建的，只有项目维护者或管理员能同意开跑，请他们来点' : '只有工单的报告人、项目维护者或管理员能确认这张票，请他们来点');
    }
    if (ae !== null && changedMeanwhile(ae)) throw worded(ae, '这张票刚被别人改过，刷新后看一眼再试');
    throw err;
  }
}

const changedMeanwhile = (ae: PfError): boolean => ae.code === ERROR_CODES.ErrCoreConflict && ['STATUS_CHANGED', 'CONTENT_STALE'].includes(errorReason(ae));

/**
 * Moves needs_owner → ready without submitting. A draft is refused: no review has passed it yet. On a refusal nothing
 * is written, save the edges before a refused one.
 */
export const fileAnalysisConfirm: Op<{ ref: string; approve?: boolean }, RawJSON> = async (ctx, { ref, approve }) => {
  const wi = await ctx.hub.getWorkItem(ref);
  const name = displayName(wi.slug, wi.id);
  if (wi.status !== wistatus.StatusNeedsOwner) {
    throw new Error(`file analysis confirm ${name}: the ticket is ${wi.status}, not waiting on a person (needs_owner)` +
      (wi.status === wistatus.StatusDraft ? ` — review its plan first: ${reviewCommand(name)}` : ''));
  }
  const missing = approvalMissing(wi, approve === true);
  if (missing !== '') throw new Error(`file analysis confirm ${name}: ${missing}`);
  try {
    return await moveToReady(ctx.hub, wi, approve === true);
  } catch (err) {
    const ae = asPfError(err);
    if (ae?.code === ERROR_CODES.ErrAuthForbidden) {
      throw new PfError(ae.code, `file analysis confirm ${name}: only its reporter, a project maintainer or an admin may decide a ticket waiting on a person — the ticket was not moved (${ae.detail})`, ae.extra, { cause: err });
    }
    if (ae !== null && changedMeanwhile(ae)) {
      throw new PfError(ae.code, `file analysis confirm ${name}: the ticket changed meanwhile — it was not moved; read it again (pf file show ${name}): ${ae.detail}`, ae.extra, { cause: err });
    }
    throw err;
  }
};

export const reviewCommand = (name: string): string => `pf file review ${name} --content @<conclusion>`;
