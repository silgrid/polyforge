// submit/ops.ts — a submit from its checks to its claim, one order for `pf submit` and the page's 「确认并开跑」
// (submitTicket), with the pieces `--session` and `--adopt-capsule` share. The lane rule is injected as `laneRequires`
// (the caller reads its own lane set; workitem sees no workflow).

import { type AihubClient } from '@polyforge/hub';
import { socket as routes, workedBySession } from '@polyforge/contract';
import { api, cli as cliT, decode, ERROR_CODES, hasAcceptance, hasAnalysis, releasePlanOf, trimSpace, wistatus } from '@polyforge/contract/host';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import type { WorkContext } from '../context.ts';
import { approvalMissing, displayName, errorReason, moveToReady, reviewCommand, worded } from '../file/ops.ts';

/** A body's text. */
const text = (raw: Uint8Array | null | undefined): string =>
  raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';

/** The lane rule the submit checks ask with: does the ticket's lane require acceptance (a missing lane does). */
export type LaneRequires = (project: string, bundle: string, pin: api.LanePin | null) => Promise<boolean>;

/**
 * A submit counts as the owner's confirmation: a draft or needs_owner work item moves to ready (the claim takes ready
 * only) once the submit's own checks passed; any other is left as it is.
 */
export async function submitReady(hub: AihubClient, wi: api.WorkItem, name: string, approve = false): Promise<void> {
  if (wi.status !== wistatus.StatusDraft && wi.status !== wistatus.StatusNeedsOwner) return;
  try {
    await moveToReady(hub, wi, approve, 'pf submit');
  } catch (e) {
    throw new WrappedError(`submit: ${name} is ${wi.status} and moving it to ready failed, so it was not submitted: `, e);
  }
}

/** What the claim is asked with. */
export interface ClaimOptions {
  priority?: string;
  /** null or empty = the default chain */
  models?: readonly string[] | null;
}

/** The host's claim of a ready ticket; a refusal is restated (submitRefusal). */
export async function claimTicket(ctx: WorkContext, wi: string, name: string, { priority, models }: ClaimOptions): Promise<Buffer> {
  const body = { priority: priority || 'normal', ...(models?.length ? { models: [...models] } : {}),
    ...(ctx.identity.user !== '' ? { origin: { owner: ctx.identity.user } } : {}) };
  try {
    return await ctx.station(routes.postJobsClaim, { params: { wi }, body });
  } catch (e) {
    throw await submitRefusal(ctx.hub, name, e);
  }
}

export interface SubmitInput extends ClaimOptions {
  wi: string;
  laneRequires: LaneRequires;
  approve?: boolean;
  allowNoAcceptance?: boolean;
  /** called once the ticket is ready: a later refusal leaves it so */
  onReady?(): void;
}

/** One whole submit: the checks, the move to ready, the claim. A refusal before onReady left the ticket as it was. */
export async function submitTicket(ctx: WorkContext, input: SubmitInput): Promise<{ name: string; raw: Buffer }> {
  const { wi: id, laneRequires, approve = false } = input;
  const { name, wi } = await submitPrecheck(ctx.hub, id);
  if (wi !== null) {
    if (workedBySession(wi.bundle_name)) {
      throw worded(new Error(`submit: ${name} was not submitted: 这张票由主会话做，请用 --session (pf submit ${name} --session)`), '这张票由主会话做，在会话里说一声就开始');
    }
    await submitReviewCheck(wi, name, laneRequires);
    if (!input.allowNoAcceptance) await submitAcceptanceCheck(wi, name, laneRequires);
    await submitAnalysisCheck(ctx.hub, wi, name, laneRequires);
    const missing = wi.status === wistatus.StatusNeedsOwner ? approvalMissing(wi, approve) : '';
    if (missing !== '') throw worded(new Error(`submit: ${name}: ${missing}`), '这张票是 AI 建的，要维护者同意；刷新后点「确认并开跑」');
    await submitReady(ctx.hub, wi, name, approve);
    if (wistatus.PrepStatuses.includes(wi.status)) input.onReady?.();
  }
  return { name, raw: await claimTicket(ctx, id, name, input) };
}

const reviewFirst = (name: string): string => `Review its plan first: ${reviewCommand(name)}\n` +
  `or, when the owner said to skip the review: pf file review ${name} --skip '<the owner's words>'`;

/**
 * A ticket in preparation with no workflow, or a draft on a lane that requires acceptance, was not reviewed: a passed
 * review binds the workflow and moves the ticket on. A version ticket has its own confirmation.
 */
async function submitReviewCheck(wi: api.WorkItem, name: string, laneRequires: LaneRequires): Promise<void> {
  if (!wistatus.PrepStatuses.includes(wi.status)) return;
  const bundle = bundleOf(wi);
  if (bundle === '') {
    const [why, next, page] = releasePlanOf(wi.attrs).plan !== null
      ? ['it is a version ticket', `Confirm its release: pf file release confirm ${name}`, '这是版本票，要维护者先在工单页点「确认发版」']
      : ['a passed review binds one', reviewFirst(name), '这张票还没有工作流，先在会话里审查一次，审查通过时会绑上'];
    throw worded(new Error(`submit: ${name} names no workflow (${why}), so it was not submitted.\n${next}`), page);
  }
  if (wi.status !== wistatus.StatusDraft || !(await laneRequires(wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  throw worded(new Error(`submit: ${name} is a draft whose plan is not reviewed yet, so it was not submitted.\n${reviewFirst(name)}`),
    '这张票的方案还没审过，先在会话里审查一次再开跑');
}

/**
 * Go submitPrecheck: the caller's own read of the work item before the
 * station is involved — CORE-404 and a terminal status refuse; any other
 * read failure defers to the claim. Answers the display name and the work
 * item read (null when the read failed).
 */
export async function submitPrecheck(hub: AihubClient, wiID: string): Promise<{ name: string; wi: api.WorkItem | null }> {
  let wi: api.WorkItem;
  try {
    wi = await hub.getWorkItem(wiID);
  } catch (e) {
    if (asPfError(e)?.code === ERROR_CODES.ErrCoreNotFound) throw e;
    return { name: wiID, wi: null };
  }
  wi ??= {} as api.WorkItem;
  const name = displayName(wi.slug, wiID);
  if (wistatus.isTerminal(wi.status ?? '')) {
    throw worded(new Error(`submit: ${name} is terminal (${wi.status}); no claim or resume can start`), '这张票已经结束，不能再开跑；要接着做就新建一张票');
  }
  return { name, wi };
}

export const noWorkspace = '这台主机上没有这个项目的工作空间，或它已停用；到「设置 › 工作空间」处理后才能开跑';
/** Refusals of a claim, told apart by their code and `<reason> <detail>` (most of this host's own carry no reason). */
const claimWords: [code: string, match: RegExp, words: string][] = [
  ['CORE-409', /^ALREADY_HELD /, '这张票已经在跑，不用再开'],
  ['CORE-409', /^DEPENDENCY_BLOCKED /, '前置票还没完成，等它做完再开跑'],
  ['DAEMON-409', /^ Host is paused/, '主机已暂停，到「管理主机」恢复后才能开跑'],
  ['DAEMON-409', /^ this Cell is draining/, '主机正在换 AIHub 地址，换好后才能开跑'],
  ['DAEMON-409', /^ execution is disabled on this Cell/, '这台主机现在不接新票，先到「设置 › 工作空间」给它添加工作空间'],
  ['DAEMON-409', /^ Workspace is disabled/, noWorkspace],
  ['DAEMON-412', /^/, noWorkspace],
  ['DAEMON-414', /^ (WFC-123|lane_pin) /, '这台主机没有这张票的工作流，先装上它，或在会话里给票换一个工作流'],
  ['DAEMON-409', / is (parked|paused), not ready$/, '这张票停着等人，先答复它'],
  ['DAEMON-409', / is (running|wrapping), not ready$/, '这张票已经在跑，不用再开'],
];
/** AIHub's hold on a ready ticket (`held_by`, as internal/aihub/core/claimhold.go words it) in the page's words; one it does not know as it is. */
function holdWords(held: string): string {
  const [, component, holder] = /^component (?:[^\s:]+:)?(\S+) is taken by (\S+) \(\w+\)$/.exec(held) ?? [];
  if (holder) return `等 ${holder} 做完：都改 ${component}`;
  const first = /^foundational (\S+) goes first on component /.exec(held)?.[1];
  if (first) return `等 ${first} 做完：它是底层改动，先跑`;
  const max = /^project \S+ runs (\d+) work items, its max_running$/.exec(held)?.[1];
  if (max) return `项目同时最多跑 ${max} 张，等空位`;
  return held.startsWith('waits for the primary host ') ? `这张票只能在执行人的主力主机上跑，到那台主机上开跑（${held}）` : held;
}
/** The page's words for what refuses a claim, on this host or at AIHub; undefined for a refusal it does not know. */
export function refusalWords(err: unknown): string | undefined {
  const ae = asPfError(err);
  if (ae === null) return undefined;
  const reason = errorReason(ae);
  if (reason === 'CLAIM_HELD') return holdWords(ae.detail);
  return claimWords.find(([code, match]) => code === ae.code && match.test(`${reason} ${ae.detail}`))?.[2];
}

/**
 * Go submitRefusal: aihub's typed claim refusal (a CORE- code passed
 * through) restated — same code and extra, a detail saying nothing was
 * submitted, and for DEPENDENCY_BLOCKED the blockers and what to do. Any
 * other error as is.
 */
export async function submitRefusal(hub: AihubClient, name: string, err: unknown): Promise<unknown> {
  const ae = asPfError(err);
  const words = refusalWords(err);
  const say = <E extends Error>(error: E): E => words === undefined ? error : worded(error, words);
  if (ae === null || !ae.code.startsWith('CORE-')) return err instanceof Error ? say(err) : err;
  const detail = `${name} was not submitted — aihub refused the claim; nothing stays queued: ${ae.detail}`;
  if (!ae.extra || errorReason(ae) !== 'DEPENDENCY_BLOCKED') return say(new PfError(ae.code, detail, ae.extra));
  const { guidance, blockers } = await submitBlockedGuidance(hub, name);
  const named = blockers.length > 0 ? ` ${blockers.join('、')} ` : '';
  return worded(new PfError(ae.code, `${detail}; ${guidance}`, ae.extra), `前置票${named}还没完成，等它做完再开跑`);
}

/** Go submitBlockedGuidance: the unmerged blockers (the caller's read of waiting_for) and how to clear each kind. */
async function submitBlockedGuidance(hub: AihubClient, name: string): Promise<{ guidance: string; blockers: string[] }> {
  let waiting = '';
  let edges: string[] = [];
  let children: string[] = [];
  try {
    const v = decode(cliT.WIView, text(await hub.getWorkItemRaw(name)));
    if (v?.waiting_for && v.waiting_for.length > 0) {
      waiting = 'waiting for ' + waitingText(v.waiting_for) + ' — ';
      ({ edges, children } = waitingSplit(v.waiting_for));
    }
  } catch {
    // the generic guidance
  }
  const one = (slugs: string[], placeholder: string): string => (slugs.length === 1 ? slugs[0]! : placeholder);
  const ways: string[] = [];
  if (edges.length > 0 || children.length === 0) ways.push(`remove the edge: pf file dep rm ${one(edges, '<blocker>')} ${name}`);
  if (children.length > 0) ways.push(`detach the child: pf file edit ${one(children, '<child>')} --parent ""`);
  return { guidance: `${waiting}wait until the blocker is merged (wrapped), then pf submit ${name} again, or ${ways.join(', or ')}`, blockers: [...edges, ...children] };
}

/** waiting_for's via for a child of a bundle-bound parent (render.go waitingViaChild). */
export const waitingViaChild = 'child';

/** render.go waitingText: "<ref> (running), <ref> (child, failed)". */
export function waitingText(list: readonly api.WaitingBlocker[]): string {
  return list.map((b) => (b.via === waitingViaChild ? `${b.slug ?? ''} (child, ${b.status ?? ''})` : `${b.slug ?? ''} (${b.status ?? ''})`)).join(', ');
}

/** render.go waitingSplit: the slugs of the `blocks` blockers and of the children, each in list order. */
export function waitingSplit(list: readonly api.WaitingBlocker[]): { edges: string[]; children: string[] } {
  const edges: string[] = [];
  const children: string[] = [];
  for (const b of list) (b.via === waitingViaChild ? children : edges).push(b.slug ?? '');
  return { edges, children };
}

/** An execution ticket's bundle ("" = a registration ticket: the checks leave it to the station). */
const bundleOf = (wi: api.WorkItem): string => (wi.bundle_name === null || wi.bundle_name === undefined || trimSpace(wi.bundle_name) === '' ? '' : wi.bundle_name);

/** Go submitAcceptanceCheck: an execution ticket listing no acceptance criterion on a lane that requires one is refused. */
export async function submitAcceptanceCheck(wi: api.WorkItem, name: string, laneRequires: LaneRequires): Promise<void> {
  const bundle = bundleOf(wi);
  if (bundle === '') return;
  if (hasAcceptance(wi.content ?? '') || !(await laneRequires(wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  throw worded(new Error(`submit: ${name} has no acceptance section (no criterion listed under \`## Acceptance\` or \`## 验收\`), ` +
    'and its lane requires one (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    'This ticket needs interaction first: settle its acceptance in the session and write it into the ticket ' +
    `(pf file edit ${name} --content @file), then submit.\n` +
    `To submit it without acceptance anyway: pf submit ${name} --allow-no-acceptance`), '票里没有验收，先在会话里补上');
}

/**
 * Go submitAnalysisCheck: an execution ticket with no `## 分析` content on
 * a lane that requires acceptance is refused, as the claim refuses it —
 * unless it already made release progress.
 */
export async function submitAnalysisCheck(hub: AihubClient, wi: api.WorkItem, name: string, laneRequires: LaneRequires): Promise<void> {
  const bundle = bundleOf(wi);
  if (bundle === '') return;
  if (hasAnalysis(wi.content ?? '') || !(await laneRequires(wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  if (await wiHasReleaseProgress(hub, name)) return;
  throw worded(new Error(`submit: ${name} has no analysis section (no content under \`## 分析\` or \`## Analysis\`), ` +
    'and its lane requires acceptance (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    `Write the section, then review its plan: ${reviewCommand(name)}`), '票里没有「分析」，先在会话里补上，再审查一次方案');
}

const PROGRESS_EVENTS = new Set(['session_claimed', 'session_attached', 'session_paused', 'session_ended', 'session_superseded', 'wi_resumed']);

/** Go wiHasReleaseProgress: a session lifecycle event or a resume in the history; an unreadable history counts as progress. */
async function wiHasReleaseProgress(hub: AihubClient, name: string): Promise<boolean> {
  let events;
  try {
    events = await hub.getWorkItemEvents(name);
  } catch {
    return true;
  }
  return (events ?? []).some((e) => PROGRESS_EVENTS.has(e.type ?? ''));
}

/** Go wiDisplayName: the work item's slug read with the caller's key; the given spelling when the read fails. */
export async function wiDisplayName(hub: AihubClient, idOrSlug: string): Promise<string> {
  try {
    const wi = await hub.getWorkItem(idOrSlug);
    return wi ? displayName(wi.slug, idOrSlug) : idOrSlug;
  } catch {
    return idOrSlug;
  }
}
