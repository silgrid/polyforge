// answer.ts — the answer business: `pf answer` calls it with the CLI's OpContext, the station with its own
// (a check the op makes cannot be bypassed by calling the station directly). The station's pf face is reached over
// the WorkContext's `station` carrier, the AIHub client over `hub`, so the op sees no engine or CLI context.

import { socket } from '@polyforge/contract';
import { api, cli as cliT, decode, ERROR_CODES, OrderedObject, protocol, wistatus, type Op, type WorkContext } from '@polyforge/contract/host';
import { asPfError, diagnosticString, errorText, PfError, WrappedError } from '@polyforge/kernel';
import { type AihubClient } from '@polyforge/hub';
import { displayName, submitPrecheck } from '@polyforge/workitem';

type RawJSON = Buffer;

/** What the answer's ops and helpers run against: the routed Cell's AIHub client and the station's pf face. */
type AnswerCtx = WorkContext<AihubClient>;
/** One of the answer ops: it runs with the caller's WorkContext. */
type AnswerOp<I, R> = Op<I, R, AihubClient>;

/** The text of a raw body (empty for none). */
const text = (raw: Uint8Array | null | undefined): string =>
  raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';

/**
 * `_ = json.Unmarshal(raw, &v)` for a struct: the decoded value, or the
 * zero struct ({}) when the body does not decode (Go's partial fill on a
 * type mismatch is not reproduced: a mismatched body reads as empty).
 */
function decodeLoose<T>(read: (source: string) => T, raw: Uint8Array | null | undefined): Partial<T> {
  try {
    const v = read(text(raw));
    return (v ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}

/** A top-level JSON object of raw (null when raw is not one): the `_ = json.Unmarshal(raw, &struct{...})` reads of single fields. */
function objectOf(raw: Uint8Array | null | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text(raw));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Go withOrigin: the origin rides a submit-family body when the caller has a user id. */
function withOrigin(body: Record<string, unknown>, user: string): Record<string, unknown> {
  if (user !== '') body.origin = { owner: user };
  return body;
}

/** Go AnswerPayload: the POST /jobs/{id}/answer body. */
export interface AnswerPayload {
  answer_text: string;
  answered_by: string;
  /** the park whose door the caller opened ("" = none) */
  wake?: string;
}

/** Go Answer: the owner's words to the current step agent; the answerer rides the body; a wake carries the origin. */
function answerRoute(ctx: AnswerCtx, wi: string, payload: AnswerPayload, user: string): Promise<RawJSON> {
  const { answer_text, answered_by, wake } = payload;
  return ctx.station(socket.postJobsAnswer, { params: { wi }, body: new OrderedObject([
    ['answer_text', answer_text], ['answered_by', answered_by], ['wake', wake || undefined],
    ['origin', wake && user ? { owner: user } : undefined],
  ]) });
}

// ---------------------------------------------------------------------------
// answer — speak to the current step's agent (workflow contract v2 §5.2); a
// parked work item is woken by the message (workflow contract 4).
// ---------------------------------------------------------------------------

/** The answer's status for a parked work item: nothing recorded; the caller opens the park's door and asks again naming it. */
const ackParked = 'parked';

/** What `pf answer` sends. */
export interface AnswerInput {
  /** the work item (an id or <project>#<seq>) */
  wi: string;
  /** the owner's words, verbatim (required) */
  text: string;
  /** the answerer ("" = the caller, ctx.identity.user) */
  by?: string;
  /** a parked work item only: give up the work its sealing machine never pushed, so this machine continues it */
  acceptLostWork?: boolean;
}

/**
 * The answer: the station's final acknowledgement, raw and decoded (null when the words were not recorded).
 * continued says how a work item with no scene to wake here was continued first; unrecorded why the words then
 * were not.
 */
export interface AnswerResult {
  raw: RawJSON | null;
  ack: Partial<protocol.OwnerMessageAck>;
  continued?: string;
  unrecorded?: string;
}

/** A parked work item whose door (stage "door") or wake (stage "wake") failed; cause is the failure. */
export class ParkError extends Error {
  readonly wi: string;
  readonly park: string;
  readonly stage: 'door' | 'wake';
  constructor(wi: string, park: string, stage: 'door' | 'wake', cause: unknown) {
    super(stage === 'door'
      ? `answer: ${wi} is ${park}; opening its door was refused, so nothing was recorded:`
      : `answer: ${wi}'s ${park} door is open, but the wake did not complete:`, { cause });
    this.name = 'ParkError';
    this.wi = wi;
    this.park = park;
    this.stage = stage;
  }
}

/** The answer's local checks (Go: before ctx.daemon(), so a refusal sends nothing): the answerer it settles on. */
export function answerCheck(input: AnswerInput, user: string): string {
  if (input.text === '') throw new Error('answer: --text is required');
  const who = input.by || user;
  if (who === '') throw new Error('answer: answered_by identity required (--by or PF_USER_ID / user_id in config)');
  return who;
}

/**
 * The answer op: the words go to the station; a parked work item's door is
 * opened with the caller's own key (the station never reopens a park at
 * aihub on its own) and the station asked again naming the park. A failed
 * door or wake throws ParkError (its cause the refusal). A work item the
 * station holds no scene of to wake, or whose agent could not start, is
 * continued by a claim first, then the words go to its running step.
 */
export const answer: AnswerOp<AnswerInput, AnswerResult> = async (ctx, input) => {
  const who = answerCheck(input, ctx.identity.user);
  const accept = input.acceptLostWork === true;
  if (accept) {
    const wi = (await ctx.hub.getWorkItem(input.wi)) ?? ({} as api.WorkItem);
    if (wi.status !== wistatus.StatusParked) {
      throw new Error(`answer: --accept-lost-work applies only to a parked work item; ${displayName(wi.slug, input.wi)} is ${wi.status ?? ''}`);
    }
  }
  let raw: RawJSON;
  try {
    raw = await answerRoute(ctx, input.wi, { answer_text: input.text, answered_by: who }, ctx.identity.user);
  } catch (e) {
    if (!ByClaim.has(typedReason(e))) throw e;
    return continueByClaim(ctx, input, who);
  }
  let ack = decodeLoose(source => decode(protocol.OwnerMessageAck, source), raw);
  if (ack.status === ackParked) {
    const park = ack.park ?? '';
    try {
      await openParkDoor(ctx, input.wi, park, accept);
    } catch (e) {
      throw new ParkError(input.wi, park, 'door', e);
    }
    try {
      raw = await answerRoute(ctx, input.wi, { answer_text: input.text, answered_by: who, wake: park }, ctx.identity.user);
    } catch (e) {
      throw new ParkError(input.wi, park, 'wake', e);
    }
    ack = decodeLoose(source => decode(protocol.OwnerMessageAck, source), raw);
  }
  return { raw, ack };
};

/**
 * The station's typed refusals a claim answers (answer.ts): no scene here to wake, or a park whose agent could not
 * start when it parked — the claim composes the step again after the owner's fix, and parks again when it still
 * cannot run.
 */
const ByClaim = new Set(['WAKE_BY_CLAIM', 'WAKE_CANNOT_START', 'WAKE_CANNOT_START_CONTRACT']);

/** The extra reason of a typed refusal; "" for any other error. */
function typedReason(e: unknown): string {
  const extra = asPfError(e)?.extra;
  if (!extra) return '';
  try {
    const r = (JSON.parse(extra.text) as { reason?: unknown }).reason;
    return typeof r === 'string' ? r : '';
  } catch {
    return '';
  }
}

/**
 * continueByClaim: a parked work item through the hub's resume-parked door and this Cell's claim; a paused one by
 * clean_pause cleared and its holder's in-place resume. Then the words go to the running step; a step not yet
 * running after a short wait leaves them unrecorded, and the result says why.
 */
async function continueByClaim(ctx: AnswerCtx, input: AnswerInput, who: string): Promise<AnswerResult> {
  await submitPrecheck(ctx.hub, input.wi);
  const wi = (await ctx.hub.getWorkItem(input.wi)) ?? ({} as api.WorkItem);
  const name = displayName(wi.slug, input.wi);
  let continued: string;
  if (wi.status === wistatus.StatusParked) {
    const r = await resumeParkedWorkItem(ctx, input.wi, name, input.acceptLostWork === true);
    if (r.deferred) {
      return { raw: null, ack: {}, continued: `${name} continues: the hub is unreachable right now, so its claim is queued in the daemon (retried with backoff)`,
        unrecorded: 'the step does not run yet' };
    }
    continued = `${name} continues: claimed here over its parked capsule`;
  } else if (wi.status === wistatus.StatusPaused) {
    const why = await daemonExecutionDisabled(ctx);
    if (why !== '') {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `execution is disabled on this Cell: ${why}; nothing was changed — clean_pause stays set at the hub and ${name} stays paused`);
    }
    await patchCleanPause(ctx.hub, input.wi, false);
    const held = await resumePausedHere(ctx, input.wi, name);
    if (held.stop) return { raw: null, ack: {}, continued: held.line, unrecorded: held.why ?? 'the step does not run on this machine' };
    continued = held.line;
  } else {
    throw new Error(`answer: ${name} is ${wi.status ?? ''}: nothing to continue`);
  }
  let last: unknown = null;
  for (let i = 0; i < 20; i++) {
    try {
      const raw = await answerRoute(ctx, input.wi, { answer_text: input.text, answered_by: who }, ctx.identity.user);
      return { raw, ack: decodeLoose(source => decode(protocol.OwnerMessageAck, source), raw), continued };
    } catch (e) {
      last = e;
      if (asPfError(e)?.code !== ERROR_CODES.ErrDaemonConflict) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
  }
  return { raw: null, ack: {}, continued, unrecorded: errorText(last) };
}

/** A paused work item's in-place resume on this machine's holder: the line saying how it went; stop when it does not run here. */
async function resumePausedHere(ctx: AnswerCtx, id: string, name: string): Promise<{ line: string; stop: boolean; why?: string }> {
  let res: cliT.ResumePausedResponse;
  try {
    res = await resumePaused(ctx, id, ctx.identity.user);
  } catch (e) {
    const ae = asPfError(e);
    if (ae?.code === ERROR_CODES.ErrDaemonNotFound) {
      return { line: `${name}: clean_pause cleared; this machine's daemon does not hold the paused session (answer on the holder machine to continue it in place; a work item whose holder is gone moves with \`pf ops end-session <id> --reason ...\` then \`pf submit <id>\`)`, stop: true };
    }
    if (ae === null) {
      return { line: `${name}: clean_pause cleared; the daemon socket is unreachable (${(e as Error).message}) — once the holder daemon starts, its restart reconciliation attaches the paused session`, stop: true };
    }
    throw new PfError(ae.code, ae.detail + "; the hub side succeeded (clean_pause is cleared) — the daemon refused the in-place resume, so the holder daemon's next start reconciles it", ae.extra);
  }
  switch (res.outcome) {
    case 'already_live':
      return { line: `${name} is already running on this daemon`, stop: false };
    case 'parked':
      return { line: `${name}: clean_pause cleared; the paused session is re-attached, but its recovery is parked until the previous driver Run exits (\`pf watch ${id} --once\`)`, stop: true };
    case 'session_attached':
      return { line: `${name}: clean_pause cleared; the session claim holds it running again — go on in your session`, stop: true, why: 'a session claim runs no step agent' };
    case 'closed':
      return { line: `${name}: clean_pause cleared; the re-attached session's recovery closed the work item (\`pf watch ${id} --once\`)`, stop: true };
  }
  return { line: `${name} continues: the holder daemon re-attached the paused session and continues the current step in place`, stop: false };
}

/** Go openParkDoor: a park's door with the caller's key — resume-parked to ready at aihub (the lost work given up when asked), or clean_pause cleared. */
export async function openParkDoor(ctx: Pick<AnswerCtx, 'hub'>, wi: string, park: string, acceptLostWork: boolean): Promise<void> {
  if (park === wistatus.StatusParked) {
    await parkedDoor(ctx, wi, wi, acceptLostWork);
    return;
  }
  if (park === 'paused') {
    await patchCleanPause(ctx.hub, wi, false);
    return;
  }
  throw new Error(`answer: the daemon named an unknown park ${diagnosticString(park)} of ${wi}`);
}

/** Go ownerMessageLine: what was recorded, for which step and dispatch, and how far the delivery got. */
export function ownerMessageLine(a: Partial<protocol.OwnerMessageAck>): string {
  const head = `message recorded for step ${a.step ?? ''} (dispatch ${String(a.spawn_n ?? 0)}, at ${a.at ?? ''}): `;
  if (a.disposition === 'wake') return head + 'the parked work item is woken — ' + wakeLine(a.wake ?? '');
  if (a.delivered) return head + "delivered to the step's agent";
  if (a.disposition === 'failed') return head + 'the dispatch ended before delivery; the answer was not delivered';
  if (a.disposition === 'resume' && a.note) return head + 'the step process did not take it (' + a.note + "); the answer stays pending for this dispatch only";
  if (a.disposition === 'resume') return head + "no step process is alive; the answer stays pending for this dispatch only and is not sent to another generation";
  if (a.disposition === 'queued') return head + "queued by the step process (a turn is running); delivered only if this dispatch echoes it before closing";
  return head + 'accepted by the step process; delivery confirmation pending for this dispatch';
}

/** Go wakeLine: how a woken park continues. */
function wakeLine(wake: string): string {
  switch (wake) {
    case 'step_blocked':
      return 'the step that stopped resumes its session with your message';
    case 'write_failed':
      return 'its failed hub writes are replayed, then it continues';
    case 'cleanup_failed':
      return "the step-end process sweep re-runs and, once it proves clean, the lane continues the way the park's reason says (a kept hand-off settles without re-running the step; a failed dispatch retries)";
    case 'paused':
      return 'the paused step continues in place with your message';
    default:
      return 'the parked step is dispatched again with your message';
  }
}

/** Go patchCleanPause: PATCH the work item's clean_pause (the operator resume face). */
async function patchCleanPause(hub: AihubClient, wi: string, value: boolean): Promise<void> {
  await hub.patchWorkItem(wi, { clean_pause: value });
}

/** Go resumeWorkItem: the §6.4 owner move on a paused work item (POST /jobs/{id}/resume-paused). */
function resumeWorkItem(ctx: AnswerCtx, wi: string, user: string): Promise<RawJSON> {
  return ctx.station(socket.postJobsResumePaused, { params: { wi }, body: withOrigin({}, user) });
}

/** Go resumePaused: the resume-paused answer decoded (a failed decode a WrappedError). */
async function resumePaused(ctx: AnswerCtx, wi: string, user: string): Promise<cliT.ResumePausedResponse> {
  const raw = await resumeWorkItem(ctx, wi, user);
  try {
    return decode(cliT.ResumePausedResponse, text(raw)) ?? ({} as cliT.ResumePausedResponse);
  } catch (e) {
    throw new WrappedError('decode the resume-paused answer: ', e);
  }
}

/** Go daemonExecutionDisabled: the routed Cell's execution_disabled reason ("" = open, or the status is unreadable). */
async function daemonExecutionDisabled(ctx: AnswerCtx): Promise<string> {
  try {
    return decode(cliT.StatusResponse, text(await ctx.station(socket.getStatus)))?.execution_disabled ?? '';
  } catch {
    return '';
  }
}

/** The station's answer to a parked work item's resume: its raw document, and whether the claim waits for the hub. */
interface ResumeParkedResult {
  name: string;
  raw: RawJSON;
  deferred: boolean;
}

/** resumeParkedWorkItem: the parked door (parkedDoor), then the station's claim. */
async function resumeParkedWorkItem(ctx: AnswerCtx, id: string, name: string, acceptLostWork: boolean): Promise<ResumeParkedResult> {
  await parkedDoor(ctx, id, name, acceptLostWork);
  const raw = await ctx.station(socket.postJobsClaim, { params: { wi: id }, body: withOrigin({ resume: true }, ctx.identity.user) });
  return { name, raw, deferred: objectOf(raw)?.deferred === true };
}

/**
 * parkedDoor: the hub's resume-parked door (to ready) with the human's own key (reporter / maintainer / admin is
 * checked against the caller). With acceptLostWork a parked seal the hub's answer still carries is an error.
 */
async function parkedDoor(ctx: Pick<AnswerCtx, 'hub'>, id: string, name: string, acceptLostWork: boolean): Promise<void> {
  const door = await ctx.hub.resumeParkedWorkItem(id, acceptLostWork ? { to: wistatus.StatusReady, accept_lost_work: true } : { to: wistatus.StatusReady });
  if (!acceptLostWork) return;
  const attrs = objectOf(door)?.attrs;
  if (attrs !== null && typeof attrs === 'object' && !Array.isArray(attrs) && Object.hasOwn(attrs, 'parked_seal')) {
    throw new Error(`answer: aihub did not clear the parked seal of ${name}; the work item is ready again but a continue on another machine is still refused (DAEMON-518) — continue on the sealing machine`);
  }
}
