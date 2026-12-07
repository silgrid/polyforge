// ops.ts — the business of `pf file` as ops (polyforge#286 dev.29 C1; Go:
// internal/polyforge/cli/verbs_aihub.go fileCreate's create and
// openOnBundleRefusal, fileShow, fileEdit, fileComment, fileDep,
// fileAnalysisConfirm, fileAnalysisRedo, scheduleAnalysisNotice's request,
// errorReason, reasonErr). Each op talks only to the OpContext's AIHub
// client and station face, so the station (F1) calls the same function the
// CLI does; argv, the Cell routing, the local checks and the rendering stay
// in the CLI (cli.ts, create.ts). An op answers the server's body raw
// (`--json` hands it through byte for byte) and throws the server's refusal
// as the PfError it is.

import type { AihubClient, CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import { api, decode, ERROR_CODES, go, type GoType, wistatus } from '@polyforge/pf-core/contract';
import { asPfError, PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import { confirmAnalysisSection, releasePlanOf } from '@polyforge/pf-core/workflow';
import { milestoneAfterCutoff } from '@polyforge/pf-core/release';
import { trimSpace } from '@polyforge/pf-core/gostd';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';
import { displayName } from '../../shared/wi.ts';
import { decodeLoose } from '../exec/shared.ts';

/** The work-item states that end a work item. */
const terminal = new Set(wistatus.TerminalStatuses);

/** A server body as RawJSON (an empty answer is an empty body). */
function raw(b: Buffer | null): RawJSON {
  return b ?? Buffer.alloc(0);
}

/** A body's text. */
function text(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
}

const Reason: GoType<{ reason?: string }> = go.struct('cli.reason', () => [go.field('reason', go.string)]);

/** Go errorReason: a typed refusal's machine-readable sub-reason (extra.reason; "" when none or unreadable). */
export function errorReason(ae: PfError): string {
  if (ae.extra === undefined || ae.extra.text.length === 0) return '';
  try {
    return decode(Reason, ae.extra.text)?.reason ?? '';
  } catch {
    return '';
  }
}

/**
 * Go reasonErr: a write refusal (DEPENDENCY_CYCLE, CHILD_RUNNING,
 * IMMUTABLE …) with the server's reason in front of its detail, which the
 * plain envelope line would otherwise drop; any other error as it is.
 */
export function reasonErr(err: unknown): unknown {
  const ae = asPfError(err);
  if (ae === null) return err;
  const reason = errorReason(ae);
  return reason !== '' ? new PfError(ae.code, reason + ': ' + ae.detail, ae.extra) : err;
}

/** int64 Seq as decoded (number or bigint), for comparing. */
function seqOf(w: api.WorkItem): bigint {
  const s = w.seq as number | bigint | undefined;
  return typeof s === 'bigint' ? s : BigInt(Math.trunc(s ?? 0));
}

/**
 * Go openOnBundleRefusal: err, the create's failure, except AIHub's
 * CORE-409 OPEN_ON_BUNDLE (the work item was filed exclusive and another of
 * the project's work items on the lane is unfinished): that refusal keeps
 * its code and extra and names the open work item and its status — one
 * still in preparation that no machine ever claimed says when it was filed and how
 * to run or drop it. When the open one cannot be read back, AIHub's own
 * refusal stands.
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

/** fileCreate's input: the create body as the CLI built it (flags or --stdin, project placed, attrs built). */
export interface FileCreateInput {
  req: CreateWorkItemRequest;
  /** keep the milestone past its version's cutoff (the caller has judged the cutoff itself, or overrides it) */
  afterCutoff?: boolean;
}

/**
 * The milestone a create or an edit files a work item into, past the version's cutoff: the version's next milestone
 * (null: none). A version ticket itself is never moved.
 */
export async function cutoffMilestone(ctx: { hub: AihubClient }, project: string, milestone: string, attrs: Record<string, unknown> | null | undefined, afterCutoff: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }> {
  if (releasePlanOf(attrs ?? null).plan !== null) return { milestone, redirected: false, cutoff_at: '' };
  return milestoneAfterCutoff(ctx.hub, project, milestone, Date.now(), afterCutoff);
}

/** Files one work item (POST /work-items); an exclusive lane's OPEN_ON_BUNDLE refusal names the open work item. */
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
  // Filing on a lane is the move to ready as well (until the preparation
  // flow decides it from the analysis): the draft AIHub files is moved now.
  if (!req.bundle_name || req.status) return raw(created);
  const wi = decodeLoose(api.WorkItem, raw(created));
  if (wi?.status !== wistatus.StatusDraft) return raw(created);
  try {
    return raw(await ctx.hub.transitionWorkItem(wi.id ?? '', { from: wistatus.StatusDraft, to: wistatus.StatusReady }));
  } catch (err) {
    throw new WrappedError(`file create: ${displayName(wi.slug, wi.id)} is filed but stays draft — moving it to ready failed (\`pf submit\` still runs it): `, err);
  }
};

/** fileShow's input: deps = also read the dependency view (the human face shows it; --json does not); events = AIHub's event history in attrs.events. */
export interface FileShowInput {
  ref: string;
  deps: boolean;
  events?: boolean;
}
/** The work item's body, and its dependency view when asked (null otherwise). */
export interface FileShowResult {
  wi: RawJSON;
  deps: RawJSON | null;
}

/** Reads one work item by id or slug (its waiting_for included), then its dependency view when asked. */
export const fileShow: Op<FileShowInput, FileShowResult> = async (ctx, { ref, deps, events }) => {
  const wi = raw(await ctx.hub.getWorkItemRaw(ref, events === true));
  return { wi, deps: deps ? raw(await ctx.hub.dependenciesRaw(ref)) : null };
};

/** fileEdit's input: the PATCH body, only the fields the caller gives (null clears milestone, waiting_on, bundle_name, parent_id). */
export interface FileEditInput {
  ref: string;
  body: Record<string, unknown>;
  /** keep a milestone moved into past its version's cutoff (see FileCreateInput) */
  afterCutoff?: boolean;
}

/**
 * PATCHes one work item's whitelisted fields; the refusal is AIHub's as it is (the CLI's human face adds the reason).
 * Binding a lane to a draft moves it to ready in the same write, as filing on a lane does.
 */
export const fileEdit: Op<FileEditInput, RawJSON> = async (ctx, { ref, body, afterCutoff }) => {
  if (typeof body.milestone === 'string' && body.milestone !== '' && !afterCutoff) {
    const wi = await ctx.hub.getWorkItem(ref);
    if (wi.milestone !== body.milestone) {
      const d = await cutoffMilestone(ctx, wi.project, body.milestone, wi.attrs, false);
      if (d.redirected) body = { ...body, milestone: d.milestone };
    }
  }
  if (typeof body.bundle_name === 'string' && body.bundle_name !== '' && body.transition === undefined) {
    const wi = await ctx.hub.getWorkItem(ref);
    if (wi?.status === wistatus.StatusDraft) body = { ...body, transition: { from: wistatus.StatusDraft, to: wistatus.StatusReady } };
  }
  return raw(await ctx.hub.patchWorkItem(ref, body));
};

/** fileComment's input. */
export interface FileCommentInput {
  ref: string;
  req: api.AddCommentRequest;
}

/** Appends one comment (there is no edit and no delete). */
export const fileComment: Op<FileCommentInput, RawJSON> = async (ctx, { ref, req }) => raw(await ctx.hub.addComment(ref, req));

/** A dependency edge (blocking, blocked, kind): for blocks, blocking blocks blocked. */
export interface FileDepEdge {
  blocking: string;
  blocked: string;
  kind: string;
}

/** Adds the edge; answers blocked's dependency view. */
export const fileDepAdd: Op<FileDepEdge, RawJSON> = async (ctx, { blocking, blocked, kind }) => raw(await ctx.hub.addDependency(blocking, blocked, kind));

/** Removes the edge; answers blocked's dependency view. */
export const fileDepRm: Op<FileDepEdge, RawJSON> = async (ctx, { blocking, blocked, kind }) => raw(await ctx.hub.removeDependency(blocking, blocked, kind));

/** One work item's two-sided dependency view. */
export const fileDepList: Op<{ ref: string }, RawJSON> = async (ctx, { ref }) => raw(await ctx.hub.dependenciesRaw(ref));

/**
 * `pf file analysis confirm`: removes the unconfirmed auto-analysis marker
 * (the auto-pull wave may claim the ticket again), the draft untouched, the
 * write fenced by the content CAS (expected_updated_at); a needs_owner
 * ticket moves to ready in the same write (the owner's confirmation is the
 * answer it waited for). No marker is a local refusal; nothing is written.
 */
export const fileAnalysisConfirm: Op<{ ref: string }, RawJSON> = async (ctx, { ref }) => {
  const wi = await ctx.hub.getWorkItem(ref);
  const { content, changed } = confirmAnalysisSection(wi.content ?? '');
  if (!changed) {
    throw new Error(`file analysis confirm ${displayName(wi.slug, wi.id)}: no unconfirmed auto-analysis marker on the ticket — nothing to confirm (\`pf file show ${ref}\` to read the section)`);
  }
  const body: Record<string, unknown> = { content, expected_updated_at: wi.updated_at ?? '' };
  if (wi.status === wistatus.StatusNeedsOwner) body.transition = { from: wistatus.StatusNeedsOwner, to: wistatus.StatusReady };
  return raw(await ctx.hub.patchWorkItem(wi.id ?? '', body));
};

interface RedoAnswer {
  state?: string;
  task_id?: string;
  request_id?: string;
  detail?: string;
}
const RedoAnswer: GoType<RedoAnswer> = go.struct('cli.redoAnswer', () => [
  go.field('state', go.string),
  go.field('task_id', go.string),
  go.field('request_id', go.string),
  go.field('detail', go.string),
]);

/** What a redo request came to: scheduled (taskID) or queued (requestID); display names the ticket. */
export interface FileAnalysisRedoResult {
  display: string;
  state: 'scheduled' | 'queued';
  taskID: string;
  requestID: string;
}

/**
 * `pf file analysis redo`: asks the routed Cell's station to re-schedule a
 * queued or blocked ticket's pre-submit analysis (POST /analysis/redo); the
 * station owns the eligibility checks, the archive and the scheduling. A
 * refusal (the station's detail, or its typed error) is thrown naming the
 * ticket.
 */
export const fileAnalysisRedo: Op<{ ref: string }, FileAnalysisRedoResult> = async (ctx, { ref }) => {
  const wi = await ctx.hub.getWorkItem(ref);
  const display = displayName(wi.slug, wi.id);
  let out: Buffer;
  try {
    out = await callEngine(ctx.engine, 'POST', '/analysis/redo', { body: { work_item_id: wi.id ?? '', project: wi.project ?? '' } });
  } catch (err) {
    throw new WrappedError(`file analysis redo ${display}: `, err);
  }
  let res: RedoAnswer;
  try {
    res = decode(RedoAnswer, text(out)) ?? {};
  } catch (e) {
    throw new WrappedError(`file analysis redo ${display}: the daemon's answer is unreadable: `, e);
  }
  if (res.state === 'scheduled' || res.state === 'queued') return { display, state: res.state, taskID: res.task_id ?? '', requestID: res.request_id ?? '' };
  const detail = trimSpace(res.detail ?? '');
  throw new Error(`file analysis redo ${display}: ${detail === '' ? 'the daemon refused the request' : detail}`);
};

interface EnqueueAnswer {
  state?: string;
  task_id?: string;
  detail?: string;
}
const EnqueueAnswer: GoType<EnqueueAnswer> = go.struct('cli.enqueueAnswer', () => [
  go.field('state', go.string),
  go.field('task_id', go.string),
  go.field('detail', go.string),
]);

/** What scheduling a fresh ticket's analysis came to: scheduled, queued, not_needed, or failed with the reason. */
export interface AnalysisEnqueueResult {
  state: string;
  taskID: string;
  detail: string;
}

/**
 * The analysis request `pf file create` makes for a fresh execution ticket
 * whose lane requires acceptance and whose body carries no analysis
 * (polyforge#72, POST /analysis/enqueue on the routed Cell). Never throws:
 * an unreachable or refusing station is state "failed" with its reason.
 */
export const analysisEnqueue: Op<{ wiID: string; project: string }, AnalysisEnqueueResult> = async (ctx, { wiID, project }) => {
  let out: Buffer;
  try {
    out = await callEngine(ctx.engine, 'POST', '/analysis/enqueue', { body: { work_item_id: wiID, project } });
  } catch (err) {
    return { state: 'failed', taskID: '', detail: errorText(err) };
  }
  try {
    const res = decode(EnqueueAnswer, text(out)) ?? {};
    return { state: res.state ?? '', taskID: res.task_id ?? '', detail: res.detail ?? '' };
  } catch (e) {
    return { state: 'failed', taskID: '', detail: "the daemon's answer is unreadable: " + (e as Error).message };
  }
};
