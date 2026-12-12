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

import type { AihubClient, CreateWorkItemRequest } from '@polyforge/hub';
import { api, decode, ERROR_CODES, go, type GoType, wistatus } from '../../../../contract/index.ts';
import { asPfError, PfError, WrappedError, errorText } from '@polyforge/kernel';
import { afterDependenciesOf } from '@polyforge/pf-core/workflow';
import { appendDecided, confirmAnalysisSection, parsePrepReport, recommendationsAsDecided, releasePlanOf, SuggestLaneAttr, SuggestLaneValue } from '../../../../contract/index.ts';
import { milestoneAfterCutoff } from '../../../../host/src/release/index.ts';
import { trimSpace } from '@polyforge/pf-core/gostd';
import type { Op, RawJSON } from '../../../../../apps/pf/src/kernel/op.ts';
import { callEngine } from '../../../../../apps/pf/src/transport/index.ts';
import { displayName } from '../../../../../apps/pf/src/shared/wi.ts';
import { decodeLoose } from '../../../../../apps/pf/src/verbs/exec/shared.ts';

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
  return raw(created);
};

/**
 * A draft on a lane that needs no preparation (the lane declares `acceptance: none`) moves to ready; a lane that needs
 * one leaves the move to the station's decision over the analysis. A ticket no longer in draft is left as it is.
 */
export const fileToReady: Op<{ ref: string; status?: string }, void> = async (ctx, { ref, status }) => {
  const from = status ?? (await ctx.hub.getWorkItem(ref)).status ?? '';
  if (from !== wistatus.StatusDraft) return;
  await ctx.hub.transitionWorkItem(ref, { from: wistatus.StatusDraft, to: wistatus.StatusReady, note: 'the lane needs no preparation' });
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
 * A lane bound to a draft is prepared like a fresh one: the CLI asks for its analysis or its move to ready after.
 */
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

/** The fields of a ticket the preparation verbs read. */
interface PrepFields {
  id: string;
  slug: string;
  project: string;
  bundle: string;
  /** the ticket was filed for the analysis to suggest its lane */
  suggest: boolean;
  status: string;
  content: string;
  updated_at: string;
  source: string;
  /** a person must approve it before it runs */
  approval: boolean;
}

async function prepFields(hub: AihubClient, ref: string): Promise<PrepFields> {
  const wi = await hub.getWorkItem(ref);
  return { id: wi.id ?? '', slug: wi.slug ?? '', project: wi.project ?? '', bundle: wi.bundle_name ?? '', suggest: (wi.attrs as Record<string, unknown> | null | undefined)?.[SuggestLaneAttr] === SuggestLaneValue, status: wi.status ?? '', content: wi.content ?? '', updated_at: wi.updated_at ?? '', source: wi.source ?? '',
    approval: wistatus.approvalNeeded(wi.source ?? '', wi.attrs as Record<string, unknown> | null | undefined) };
}

/** The refusal of a person's decision on an AI-started ticket without the maintainer's approval flag. */
function approvalRefusal(verb: string, wi: PrepFields): Error {
  return new Error(`file analysis ${verb} ${displayName(wi.slug, wi.id)}: this ticket was started by an AI (source ${wi.source}) and needs a maintainer's approval — ` +
    `add --approve only when the owner has said so, or approve it on the work item page`);
}

/**
 * A person's decision the AIHub refused, in words the person acts on: only the reporter, a maintainer or an admin
 * moves a ticket on from waiting on a person (CORE-403), and a ticket another write moved first (STATUS_CHANGED) is
 * read again. The code stays; any other error as it is.
 */
function decisionRefusal(verb: string, wi: PrepFields, err: unknown): unknown {
  const ae = asPfError(err);
  if (ae === null) return err;
  const name = displayName(wi.slug, wi.id);
  if (ae.code === ERROR_CODES.ErrCoreForbidden) {
    return new PfError(ae.code, `file analysis ${verb} ${name}: only its reporter, a project maintainer or an admin may decide a ticket waiting on a person — nothing was written (${ae.detail})`, ae.extra);
  }
  if (ae.code === ERROR_CODES.ErrCoreConflict && errorReason(ae) === 'STATUS_CHANGED') {
    return new PfError(ae.code, `file analysis ${verb} ${name}: the ticket moved on meanwhile — nothing was written; read it again (pf file show ${name}): ${ae.detail}`, ae.extra);
  }
  return err;
}

/** The person a decided line names: the caller's user id, else "owner". */
function who(ctx: { identity: { user: string } }): string {
  return ctx.identity.user !== '' ? ctx.identity.user : 'owner';
}

/**
 * `pf file analysis confirm`: the person accepts the analysis as it stands — the
 * unconfirmed marker goes, each question's recommendation is written into `## 已定`,
 * and a ticket waiting on its answers moves needs_owner → ready in the same write
 * (fenced by the content CAS). An AI-started ticket needs approve (a maintainer's).
 * A draft is refused: its analysis is still being written, or no decision has
 * followed it yet, and a half-written analysis must not be accepted. No marker is
 * a local refusal; nothing is written either way.
 */
export const fileAnalysisConfirm: Op<{ ref: string; approve?: boolean; bundle?: string }, RawJSON> = async (ctx, { ref, approve, bundle }) => {
  const wi = await prepFields(ctx.hub, ref);
  if (wi.status === wistatus.StatusDraft) {
    const name = displayName(wi.slug, wi.id);
    throw new Error(`file analysis confirm ${name}: the ticket is draft — its analysis is still running or not decided yet, so there is nothing finished to confirm; ` +
      `confirm once it waits on you (needs_owner). An analysis that stopped says why in a comment; run \`pf file analysis redo ${name}\` for a new one`);
  }
  const { content: stripped, changed } = confirmAnalysisSection(wi.content);
  // a ticket waiting on a person is confirmed whatever wrote its analysis (a session's report, a waiver, the cascade)
  if (!changed && wi.status !== wistatus.StatusNeedsOwner) {
    throw new Error(`file analysis confirm ${displayName(wi.slug, wi.id)}: no unconfirmed auto-analysis marker on the ticket — nothing to confirm (\`pf file show ${ref}\` to read the section)`);
  }
  if (wi.approval && approve !== true) throw approvalRefusal('confirm', wi);
  const decided = recommendationsAsDecided(parsePrepReport(wi.content), ctx.now().toISOString().slice(0, 10), who(ctx));
  const body: Record<string, unknown> = { content: appendDecided(stripped, decided), expected_updated_at: wi.updated_at };
  // the lane: the one named, else (a ticket filed without one) the analysis's suggestion — bound in the same write
  const lane = bundle !== undefined && bundle !== '' ? bundle : wi.bundle === '' && wi.suggest ? parsePrepReport(wi.content).lane : '';
  if (wi.bundle === '' && wi.suggest && lane === '') throw new Error(`file analysis confirm ${displayName(wi.slug, wi.id)}: the ticket has no lane and its analysis suggests none — name one with --bundle`);
  if (lane !== '' && lane !== wi.bundle) body['bundle_name'] = lane;
  if (wi.status === wistatus.StatusNeedsOwner) body['transition'] = { from: wistatus.StatusNeedsOwner, to: wistatus.StatusReady, ...(approve === true ? { approve: true } : {}) };
  // the edges before the ready move: a ready ticket is claimable at once, and only its blocks edges hold the claim back
  for (const blocking of afterDependenciesOf(wi.content, wi.project)) {
    try {
      await ctx.hub.addDependency(blocking, wi.id, 'blocks');
    } catch (err) {
      const why = `file analysis confirm ${displayName(wi.slug, wi.id)}: the analysis's 依赖 line names ${blocking}, and the edge ${blocking} blocks this ticket was refused — the ticket was not confirmed; correct the line (pf file edit) and confirm again: `;
      const ae = asPfError(err);
      throw ae !== null ? new PfError(ae.code, why + ae.detail, ae.extra) : new WrappedError(why, err);
    }
  }
  try {
    return raw(await ctx.hub.patchWorkItem(wi.id, body));
  } catch (err) {
    throw decisionRefusal('confirm', wi, err);
  }
};

/** What an answer came to: the update round's state at the station (scheduled, queued) and its task. */
export interface FileAnalysisAnswerResult {
  display: string;
  state: string;
  taskID: string;
}

/**
 * `pf file analysis answer`: the person's answers go into `## 已定` (dated, named), the
 * ticket moves needs_owner → draft in the same write, and the routed Cell's station runs
 * an update round over the analysis (POST /analysis/redo, mode update). A ticket not
 * waiting on answers is refused before anything is written.
 */
export const fileAnalysisAnswer: Op<{ ref: string; answer: string; approve?: boolean; bundle?: string }, FileAnalysisAnswerResult> = async (ctx, { ref, answer, approve, bundle }) => {
  const wi = await prepFields(ctx.hub, ref);
  const display = displayName(wi.slug, wi.id);
  if (trimSpace(answer) === '') throw new Error(`file analysis answer ${display}: --content is required (text, @file or -)`);
  if (wi.status !== wistatus.StatusNeedsOwner) throw new Error(`file analysis answer ${display}: the ticket is ${wi.status}, not waiting on answers (needs_owner)`);
  const stamp = ctx.now().toISOString().slice(0, 10);
  const lines = trimSpace(answer).split('\n').map((l) => (l.startsWith('- ') ? l : '- ' + l));
  lines[0] = lines[0]!.replace(/^- /, `- 回答（${stamp}，${who(ctx)}）：`);
  try {
    await ctx.hub.patchWorkItem(wi.id, {
      content: appendDecided(wi.content, lines.join('\n')),
      expected_updated_at: wi.updated_at,
      ...(bundle !== undefined && bundle !== '' && bundle !== wi.bundle ? { bundle_name: bundle } : {}),
      transition: { from: wistatus.StatusNeedsOwner, to: wistatus.StatusDraft, ...(approve === true ? { approve: true } : {}) },
    });
  } catch (err) {
    throw decisionRefusal('answer', wi, err);
  }
  let out: Buffer;
  try {
    out = await callEngine(ctx.engine, 'POST', '/analysis/redo', { body: { work_item_id: wi.id, project: wi.project, mode: 'update' } });
  } catch (err) {
    throw new WrappedError(`file analysis answer ${display}: the answers are recorded and the ticket is back in draft, but the update round was not scheduled (run \`pf file analysis redo ${display}\`): `, err);
  }
  const res = decode(RedoAnswer, text(out)) ?? {};
  return { display, state: res.state ?? '', taskID: res.task_id ?? '' };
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
  outcome?: string;
}
const EnqueueAnswer: GoType<EnqueueAnswer> = go.struct('cli.enqueueAnswer', () => [
  go.field('state', go.string),
  go.field('task_id', go.string),
  go.field('detail', go.string),
  go.field('outcome', go.string),
]);

/**
 * What scheduling a fresh ticket's analysis came to: scheduled, queued, not_needed, decided (the body carried its
 * analysis; outcome ready, needs_owner or plan_review), or failed with the reason.
 */
export interface AnalysisEnqueueResult {
  state: string;
  taskID: string;
  detail: string;
  outcome?: string;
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
    return { state: res.state ?? '', taskID: res.task_id ?? '', detail: res.detail ?? '', ...(res.outcome ? { outcome: res.outcome } : {}) };
  } catch (e) {
    return { state: 'failed', taskID: '', detail: "the daemon's answer is unreadable: " + (e as Error).message };
  }
};
