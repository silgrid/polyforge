import type { AihubClient, CreateWorkItemRequest } from '@polyforge/hub';
import { api, ERROR_CODES, parseOrdered, wistatus } from '@polyforge/contract/host';
import { answerStrings } from '@polyforge/contract/host';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import { appendDecided, confirmAnalysisSection, parsePrepReport, recommendationsAsDecided, releasePlanOf, SuggestLaneAttr, SuggestLaneValue } from '@polyforge/contract/host';
import { afterDependenciesOf } from '@polyforge/contract/host';
import type { Op, WorkContext } from '../context.ts';

type RawJSON = Buffer;
export function displayName(slug: string | undefined | null, id: string | undefined | null): string {
  return slug || id || '';
}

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

/** Go errorReason: a typed refusal's machine-readable sub-reason (extra.reason; "" when none or unreadable). */
export function errorReason(ae: PfError): string {
  if (ae.extra === undefined || ae.extra.text.length === 0) return '';
  try {
    return answerStrings(parseOrdered(ae.extra.text), ['reason'], 'reason').reason ?? '';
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
export async function cutoffMilestone(ctx: WorkContext, project: string, milestone: string, attrs: Record<string, unknown> | null | undefined, afterCutoff: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }> {
  if (releasePlanOf(attrs ?? null).plan !== null) return { milestone, redirected: false, cutoff_at: '' };
  return ctx.cutoff(ctx.hub, project, milestone, Date.now(), afterCutoff);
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
 * one leaves the move to the station's decision over the analysis. A ticket out of draft is left as it is.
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
 * Accepts a ticket's analysis: strips the unconfirmed marker, writes each question's recommendation into `## 已定`
 * and writes the blocks edges item 4's 依赖 line names. Returns the new content (unchanged when there was nothing to
 * accept). A refused edge throws before any caller writes the ticket.
 */
export async function acceptAnalysis(
  hub: Pick<AihubClient, 'addDependency'>,
  wi: { id: string; slug: string; project: string; content: string },
  stamp: string,
  who: string,
): Promise<string> {
  const { content: stripped } = confirmAnalysisSection(wi.content);
  const decided = recommendationsAsDecided(parsePrepReport(wi.content), stamp, who);
  const content = appendDecided(stripped, decided);
  for (const blocking of afterDependenciesOf(wi.content, wi.project)) {
    try {
      await hub.addDependency(blocking, wi.id, 'blocks');
    } catch (err) {
      const why = `accept analysis ${displayName(wi.slug, wi.id)}: the analysis's 依赖 line names ${blocking}, and the edge ${blocking} blocks this ticket was refused — the ticket was not confirmed; correct the line (pf file edit) and run the same command again: `;
      const ae = asPfError(err);
      throw ae !== null ? new PfError(ae.code, why + ae.detail, ae.extra) : new WrappedError(why, err);
    }
  }
  return content;
}

/**
 * `pf file analysis confirm`: the person accepts the analysis as it stands — the
 * unconfirmed marker goes, each question's recommendation is written into `## 已定`,
 * and a ticket waiting on its answers moves needs_owner → ready in the same write
 * (fenced by the content CAS). An AI-started ticket needs approve (a maintainer's).
 * A draft is refused: no review has passed it yet. No marker is
 * a local refusal; nothing is written either way.
 */
export const fileAnalysisConfirm: Op<{ ref: string; approve?: boolean; bundle?: string }, RawJSON> = async (ctx, { ref, approve, bundle }) => {
  const wi = await prepFields(ctx.hub, ref);
  if (wi.status === wistatus.StatusDraft) {
    const name = displayName(wi.slug, wi.id);
    throw new Error(`file analysis confirm ${name}: the ticket is draft — there is no review of it to confirm yet; confirm once it waits on you (needs_owner)`);
  }
  const { changed } = confirmAnalysisSection(wi.content);
  // a ticket waiting on a person is confirmed whatever wrote its analysis (a session's report, a waiver, the cascade)
  if (!changed && wi.status !== wistatus.StatusNeedsOwner) {
    throw new Error(`file analysis confirm ${displayName(wi.slug, wi.id)}: no unconfirmed auto-analysis marker on the ticket — nothing to confirm (\`pf file show ${ref}\` to read the section)`);
  }
  if (wi.approval && approve !== true) throw approvalRefusal('confirm', wi);
  // the lane: the one named, else (a ticket filed without one) the analysis's suggestion — bound in the same write
  const lane = bundle !== undefined && bundle !== '' ? bundle : wi.bundle === '' && wi.suggest ? parsePrepReport(wi.content).lane : '';
  if (wi.bundle === '' && wi.suggest && lane === '') throw new Error(`file analysis confirm ${displayName(wi.slug, wi.id)}: the ticket has no lane and its analysis suggests none — name one with --bundle`);
  const content = await acceptAnalysis(ctx.hub, wi, ctx.now().toISOString().slice(0, 10), who(ctx));
  const body: Record<string, unknown> = { content, expected_updated_at: wi.updated_at };
  if (lane !== '' && lane !== wi.bundle) body['bundle_name'] = lane;
  if (wi.status === wistatus.StatusNeedsOwner) body['transition'] = { from: wistatus.StatusNeedsOwner, to: wistatus.StatusReady, ...(approve === true ? { approve: true } : {}) };
  try {
    return raw(await ctx.hub.patchWorkItem(wi.id, body));
  } catch (err) {
    throw decisionRefusal('confirm', wi, err);
  }
};
