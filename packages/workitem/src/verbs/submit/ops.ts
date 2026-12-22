// submit/ops.ts — the submit business every claim runs first (Go: internal/polyforge/cli/
// verbs_daemon.go submitPrecheck/submitReady/submitRefusal/submitBlockedGuidance/submitAcceptanceCheck/
// submitAnalysisCheck/wiHasReleaseProgress/wiDisplayName and render.go waitingText/waitingSplit): `pf submit`
// and `pf submit --session` call them with the CLI's OpContext, the station with its own. The lane rule is injected
// as `laneRequires` (the caller reads its own lane set; workitem sees no workflow), and the checks throw before
// anything is claimed, so a refusal sends nothing.

import { type AihubClient } from '@polyforge/hub';
import { api, cli as cliT, decode, ERROR_CODES, hasAcceptance, hasAnalysis, trimSpace, wistatus } from '@polyforge/contract/host';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import { acceptAnalysis, displayName, errorReason } from '../file/ops.ts';

/** A body's text. */
const text = (raw: Uint8Array | null | undefined): string =>
  raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';

/** The lane rule the submit checks ask with: does the ticket's lane require acceptance (a missing lane does). */
export type LaneRequires = (project: string, bundle: string, pin: api.LanePin | null) => Promise<boolean>;

/**
 * submitReady: a submit is the owner's explicit confirmation, so a draft or needs_owner work item accepts its
 * analysis (marker gone, recommendations decided, dependency edges written) and moves to ready in one write (the
 * claim takes ready only) once the submit's own checks passed; a ready one is left as it is. Read with the caller's
 * key.
 */
export async function submitReady(hub: AihubClient, id: string, name: string, approve = false): Promise<void> {
  let wi: api.WorkItem | null;
  try {
    wi = await hub.getWorkItem(id);
  } catch {
    return; // the claim answers for an unreadable work item
  }
  const from = wi?.status ?? '';
  if (from !== wistatus.StatusDraft && from !== wistatus.StatusNeedsOwner) return;
  let content: string;
  try {
    content = await acceptAnalysis(hub, { id: wi.id ?? id, slug: wi.slug ?? '', project: wi.project ?? '', content: wi.content ?? '' }, new Date().toISOString().slice(0, 10), 'owner');
  } catch (e) {
    throw new WrappedError(`submit: ${name} is ${from} and accepting its analysis failed, so it was not submitted: `, e);
  }
  const changed = content !== (wi.content ?? '');
  try {
    // a maintainer's approval of an AI-started ticket rides the move (the PATCH door carries the approve flag)
    const transition = { from, to: wistatus.StatusReady, note: 'pf submit', ...(approve ? { approve: true } : {}) };
    if (changed) await hub.patchWorkItem(id, { content, expected_updated_at: wi.updated_at, transition });
    else if (approve) await hub.patchWorkItem(id, { transition });
    else await hub.transitionWorkItem(id, { from, to: wistatus.StatusReady, note: 'pf submit' });
  } catch (e) {
    throw new WrappedError(`submit: ${name} is ${from} and moving it to ready failed, so it was not submitted: `, e);
  }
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
    throw new Error(`submit: ${name} is terminal (${wi.status}); no claim or resume can start`);
  }
  return { name, wi };
}

/**
 * Go submitRefusal: aihub's typed claim refusal (a CORE- code passed
 * through) restated — same code and extra, a detail saying nothing was
 * submitted, and for DEPENDENCY_BLOCKED the blockers and what to do. Any
 * other error as is.
 */
export async function submitRefusal(hub: AihubClient, name: string, err: unknown): Promise<unknown> {
  const ae = asPfError(err);
  if (ae === null || !ae.code.startsWith('CORE-')) return err;
  let detail = `${name} was not submitted — aihub refused the claim; nothing stays queued: ${ae.detail}`;
  if (ae.extra && errorReason(ae) === 'DEPENDENCY_BLOCKED') {
    detail += '; ' + (await submitBlockedGuidance(hub, name));
  }
  return new PfError(ae.code, detail, ae.extra);
}

/** Go submitBlockedGuidance: the unmerged blockers (the caller's read of waiting_for) and how to clear each kind. */
async function submitBlockedGuidance(hub: AihubClient, name: string): Promise<string> {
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
  return `${waiting}wait until the blocker is merged (wrapped), then pf submit ${name} again, or ${ways.join(', or ')}`;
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
  throw new Error(`submit: ${name} has no acceptance section (no criterion listed under \`## Acceptance\` or \`## 验收\`), ` +
    'and its lane requires one (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    'This ticket needs interaction first: settle its acceptance in the session and write it into the ticket ' +
    `(pf file edit ${name} --content @file), then submit.\n` +
    `To submit it without acceptance anyway: pf submit ${name} --allow-no-acceptance`);
}

/**
 * Go submitAnalysisCheck: an execution ticket with no `## 分析` content on
 * a lane that requires acceptance is refused — unless it already made
 * release progress.
 */
export async function submitAnalysisCheck(hub: AihubClient, wi: api.WorkItem, name: string, laneRequires: LaneRequires): Promise<void> {
  const bundle = bundleOf(wi);
  if (bundle === '') return;
  if (hasAnalysis(wi.content ?? '') || !(await laneRequires(wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  if (await wiHasReleaseProgress(hub, name)) return;
  throw new Error(`submit: ${name} has no analysis section (no content under \`## 分析\` or \`## Analysis\`), ` +
    'and its lane requires acceptance (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    "This ticket needs interaction first: analyze it (a read-only subagent of your own session; the report format in the routing skill's submit fragment) " +
    `and write the report into its \`## 分析\` section (pf file edit ${name} --content @file), ` +
    'or have the owner explicitly waive it (「免分析」 with its date, written the same way).\n' +
    `To submit it without analysis anyway: pf submit ${name} --allow-no-analysis`);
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
