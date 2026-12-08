// verbs_daemon.ts — `pf submit`, `pf answer`, `pf pause`, `pf resume`,
// `pf wrap` and `pf ops` (polyforge#286 dev.29 C5; Go:
// internal/polyforge/cli/verbs_daemon.go). Exit codes, DAEMON-* refusals and
// guidance text are Go's.
//
// Ops (CLI and station share them; F1 calls them directly): answer,
// opsStatus. The verbs resolve the Cell (cli.opContext(), Go's ctx.aihub()/
// ctx.daemon()) where Go first builds a client, so a local refusal sends
// nothing and the request sequence matches the recording.
//
// Not ported: `ops role` (D3), `ops models`/`ops unclassified` (Y1/Y2,
// deferred), `ops shutdown` (R2: no caller left — tools/install.sh is the
// bare-metal installer, V refuses the argv, E0 deleted POST /shutdown), the
// `daemon` help verb (cut-list §1.5).

import { resolve } from 'node:path';
import { registryAbsent, type AihubClient } from '@polyforge/pf-core/aihub';
import { normalizeModels } from '@polyforge/pf-core/config';
import { api, cli as cliT, decode, ERROR_CODES, go, GoRawJSON, marshal, protocol, wistatus, type GoType } from '@polyforge/pf-core/contract';
import { asPfError, errorText, PfError, WrappedError } from '@polyforge/pf-core/errors';
import { hasAcceptance, hasAnalysis, pinText, requiresAcceptance } from '@polyforge/pf-core/workflow';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { parseCommandArgs, FlagSet } from '../../kernel/flag.ts';
import { goQuote, trimSpace, parseInt as goParseInt } from '@polyforge/pf-core/gostd';
import type { EngineTransport, Op, OpContext, RawJSON } from '../../kernel/op.ts';
import { stepModeNote } from '../../kernel/stepctx.ts';
import { finish, finishAs, finishLine, finishOrRaw, printJSON } from '../../render/index.ts';
import * as d from './daemon.ts';
import { envsUsage, opsEnvs } from './envs.ts';
import { renderStatus } from './render.ts';
import { laneOf } from '../../shared/lanes.ts';
import { displayName, waitingSplit, waitingText } from '../../shared/wi.ts';
import { closeName, decodeLoose, goV, objectOf, stringField, text } from './shared.ts';
import { callEngine } from '../../transport/index.ts';

const str = (fs: FlagSet, name: string): string => fs.lookup(name)!.value.string();
const flagOn = (fs: FlagSet, name: string): boolean => fs.lookup(name)!.value.string() === 'true';

// ---------------------------------------------------------------------------
// submit — interactive submit of one WI (a plain claim).
// ---------------------------------------------------------------------------

export const submitVerb: Verb = {
  usage: 'pf submit <id> [--priority low|normal|high|urgent] [--models <harness>:<model>[:<effort>],...] [--allow-no-acceptance] [--allow-no-analysis] [--approve] [--adopt-capsule <chain.bundle>] [--session]',
  setup(fs) {
    fs.bool('session', false, 'take the work item to running for this session to work by hand: this host holds the claim and runs no lane; close it with pf wrap <id>, write its run notes with pf step note --wi <id>');
    fs.string('adopt-capsule', '', "continue the exported capsule chain <chain.bundle> (a git bundle create --all of a work item's hub repo) as this queued registration ticket: the local daemon stages it, the ticket is bound to the chain's lane when it has none, and the claim grafts the chain in and resumes where it stopped (the acceptance and analysis checks do not apply)");
    fs.bool('allow-no-acceptance', false, 'submit an execution ticket whose content lists no acceptance criterion (under `## Acceptance` or `## 验收`) on a lane that requires acceptance; without it such a ticket is refused');
    fs.bool('approve', false, "record a maintainer's approval of an AI-started ticket (source ai) on its move to ready — only when the owner has said so");
    fs.bool('allow-no-analysis', false, 'submit an execution ticket whose content carries no analysis section (under `## 分析` or `## Analysis`) on a lane that requires acceptance; without it such a ticket is refused');
    fs.string('priority', 'normal', 'queue priority (low|normal|high|urgent)');
    fs.string('models', '', 'manual model candidates for EVERY step of this WI, comma-separated, in order; ' +
      'each is <harness>:<model>[:<effort>] with harness pi or claude, e.g. claude:claude-opus-5-5:high,pi:example-gateway/model-a ' +
      '(the prefix is mandatory; a candidate on another harness than the previous one starts a fresh session; ' +
      'effort is pi off|minimal|low|medium|high|xhigh|max (--thinking) or claude low|medium|high|xhigh|max (--effort), omitted = the harness default) ' +
      '(precedence: --models > workspace yaml steps.<project>.<step-id>.models > bundle step model_candidates > ' +
      'yaml steps.<project>.default.models > bundle defaults.model_candidates)');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('submit: expected exactly one work item id');
    const id = args[0]!;
    cli.bindRef(id); // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
    let models: string[] | null = null;
    if (str(fs, 'models') !== '') {
      try {
        models = normalizeModels(str(fs, 'models').split(','));
      } catch (e) {
        throw new WrappedError('submit: --models: ', e);
      }
    }
    const bundle = str(fs, 'adopt-capsule');
    if (flagOn(fs, 'session')) {
      if (bundle !== '' || models !== null) throw new Error('submit: --session takes no --adopt-capsule or --models: no lane runs a session claim');
      return submitSession(cli, id, flagOn(fs, 'allow-no-acceptance'), flagOn(fs, 'allow-no-analysis'), flagOn(fs, 'approve'));
    }
    if (bundle !== '') return submitAdopt(cli, id, bundle, str(fs, 'priority'), models);
    const ctx = await cli.opContext();
    const { name, wi } = await submitPrecheck(ctx.hub, id);
    if (wi !== null && !flagOn(fs, 'allow-no-acceptance')) await submitAcceptanceCheck(cli, wi, name);
    if (wi !== null && !flagOn(fs, 'allow-no-analysis')) await submitAnalysisCheck(cli, ctx.hub, wi, name);
    await submitReady(ctx.hub, id, name, flagOn(fs, 'approve'));
    let raw: RawJSON;
    try {
      raw = await d.claim(ctx.engine, id, str(fs, 'priority'), models, ctx.identity.user);
    } catch (e) {
      throw await submitRefusal(ctx.hub, name, e);
    }
    finishOrRaw(cli, raw, cliT.SubmitResponse, (sr) => printSubmitted(cli, name, sr));
  },
};

/** The session claim routes' answer. */
const SessionClaimAnswer: GoType<{ work_item_id?: string; slug?: string; state?: string; machine_id?: string }> = go.struct('cli.sessionClaimAnswer', () => [
  go.field('work_item_id', go.string),
  go.field('slug', go.string),
  go.field('state', go.string),
  go.field('machine_id', go.string),
]);

/**
 * `pf submit <id> --session`: the owner's session works the work item by hand. The same checks as a submit, then
 * the station moves it to ready when it is still in preparation and claims it; nothing runs a lane for it.
 */
async function submitSession(cli: CliContext, id: string, noAcceptance: boolean, noAnalysis: boolean, approve: boolean): Promise<void> {
  if (cli.step !== '') {
    throw new PfError(ERROR_CODES.ErrDaemonForbidden, `pf submit --session refused inside a workflow step: a session claim is the owner's move (${stepModeNote(cli.env)})`);
  }
  const ctx = await cli.opContext();
  const { name, wi } = await submitPrecheck(ctx.hub, id);
  if (wi !== null && !noAcceptance) await submitAcceptanceCheck(cli, wi, name);
  if (wi !== null && !noAnalysis) await submitAnalysisCheck(cli, ctx.hub, wi, name);
  let raw: RawJSON;
  try {
    raw = await d.sessionClaim(ctx.engine, id, ctx.identity.user, approve);
  } catch (e) {
    throw await submitRefusal(ctx.hub, name, e);
  }
  finishAs(cli, raw, SessionClaimAnswer, (a) => {
    const n = displayName(a.slug ?? '', name);
    cli.stdout.write(
      `claimed ${n} for this session: it is running, held by machine ${a.machine_id ?? ''}, and no lane runs it\n` +
        `work it here; record run notes with pf step note --wi ${n}; name ${n} in the landing commit's message; close it with pf wrap ${n}\n`,
    );
  });
}

/**
 * Go printSubmitted: the acceptance line, the placement when the station
 * resolved it, why a queued claim waits, the repos the claim clones fresh.
 * false: not an accepted answer (the caller prints it raw).
 */
function printSubmitted(cli: CliContext, name: string, sr: cliT.SubmitResponse): boolean {
  if (!sr.accepted) return false;
  let b = `submitted ${name} (accepted by the local daemon)\n`;
  if (sr.machine_id && sr.capsule_path) b += `placement: claimed by machine ${sr.machine_id}, capsule ${sr.capsule_path}\n`;
  if (sr.state === 'queued') b += `queued: ${sr.queued_reason ?? ''} — nothing is claimed yet; follow it, and any later refusal, with \`pf watch ${name}\`\n`;
  if (sr.missing_repos && sr.missing_repos.length > 0) b += `warning: no local clone under .repo/ for repo(s) ${sr.missing_repos.join(', ')} — the claim clones fresh\n`;
  cli.stdout.write(b);
  return true;
}

/** Go adoptOutput: the `adopt` object of `pf submit --adopt-capsule --json`. */
interface AdoptOutput {
  work_item_id: string;
  source_work_item: string;
  lane: string;
  head: string;
  current_step: string;
  workflow_status: string;
  steps_done: string[] | null;
  task_refs: string[] | null;
  wip_refs: string[] | null;
  lane_bound: boolean;
}
const AdoptOutput: GoType<AdoptOutput> = go.struct<AdoptOutput>('cli.adoptOutput', () => [
  go.field('work_item_id', go.string),
  go.field('source_work_item', go.string),
  go.field('lane', go.string),
  go.field('head', go.string),
  go.field('current_step', go.string),
  go.field('workflow_status', go.string),
  go.field('steps_done', go.slice(go.string)),
  go.field('task_refs', go.slice(go.string)),
  go.field('wip_refs', go.slice(go.string)),
  go.field('lane_bound', go.bool),
]);

/**
 * Go submitAdopt: `pf submit <id> --adopt-capsule <bundle>` — refused in a
 * step; the caller-key precheck; the station stages the bundle; the ticket
 * is bound to the chain's lane when it has none; the plain claim. The
 * acceptance and analysis prechecks do not apply.
 */
async function submitAdopt(cli: CliContext, id: string, bundle: string, priority: string, models: string[] | null): Promise<void> {
  if (cli.step !== '') {
    throw new PfError(ERROR_CODES.ErrDaemonForbidden, `pf submit --adopt-capsule refused inside a workflow step: adopting a capsule chain is the owner's move (${stepModeNote(cli.env)})`);
  }
  const abs = resolve(cli.cwd, bundle);
  const ctx = await cli.opContext();
  const { name } = await submitPrecheck(ctx.hub, id);
  const raw = await d.adoptCapsule(ctx.engine, id, abs);
  let ad: Partial<cliT.AdoptResponse> = {};
  let decodeErr = '<nil>';
  try {
    ad = decode(cliT.AdoptResponse, text(raw)) ?? {};
  } catch (e) {
    decodeErr = (e as Error).message;
  }
  if (decodeErr !== '<nil>' || !ad.lane) throw new Error(`submit: the daemon's adopt answer is not one (${decodeErr}): ${text(raw)}`);
  const out: AdoptOutput = {
    work_item_id: ad.work_item_id ?? '', source_work_item: ad.source_work_item ?? '', lane: ad.lane, head: ad.head ?? '',
    current_step: ad.current_step ?? '', workflow_status: ad.workflow_status ?? '',
    steps_done: ad.steps_done ?? null, task_refs: ad.task_refs ?? null, wip_refs: ad.wip_refs ?? null, lane_bound: false,
  };
  if ((ad.bound_lane ?? '') === '') {
    await ctx.hub.patchWorkItem(id, { bundle_name: ad.lane });
    out.lane_bound = true;
  }
  await submitReady(ctx.hub, id, name);
  let sraw: RawJSON;
  try {
    sraw = await d.claim(ctx.engine, id, priority, models, ctx.identity.user);
  } catch (e) {
    throw await submitRefusal(ctx.hub, name, e);
  }
  // map[string]json.RawMessage: the claim answer's members, plus "adopt"; marshalled with sorted keys
  let doc: Record<string, GoRawJSON>;
  try {
    doc = (decode(go.map(go.raw), text(sraw)) as Record<string, GoRawJSON> | null) ?? {};
  } catch {
    doc = {};
  }
  doc.adopt = new GoRawJSON(marshal(AdoptOutput, out));
  const combined = Buffer.from(marshal(go.map(go.raw), doc), 'utf8');
  finishOrRaw(cli, combined, cliT.SubmitResponse, (sr) => {
    if (!sr.accepted) return false;
    cli.stdout.write(adoptLine(name, ad) + '\n');
    return printSubmitted(cli, name, sr);
  });
}

/** Go adoptLine: the chain head, its source, the lane and where it resumes, the finished steps and carried task repos. */
function adoptLine(name: string, ad: Partial<cliT.AdoptResponse>): string {
  let head = ad.head ?? '';
  if (Buffer.byteLength(head, 'utf8') > 12) head = Buffer.from(head, 'utf8').subarray(0, 12).toString('utf8');
  const at = ad.current_step ? 'resumes at step ' + ad.current_step : 'resumes at the first step';
  let line = `adopted capsule ${head} of ${ad.source_work_item ?? ''} into ${name}: lane ${ad.lane ?? ''}, ${at}`;
  for (const [label, names] of [['done', ad.steps_done], ['task repos', ad.task_refs], ['uncommitted work', ad.wip_refs]] as const) {
    if (names && names.length > 0) line += `, ${label}: ${names.join(', ')}`;
  }
  return line;
}

/**
 * submitReady: a submit is the owner's explicit go, so a draft or needs_owner work item is moved to ready (the claim
 * takes ready only) once the submit's own checks passed; a ready one is left as it is. Read with the caller's key.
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
  try {
    // a maintainer's approval of an AI-started ticket rides the move (the PATCH door carries the approve flag)
    if (approve) await hub.patchWorkItem(id, { transition: { from, to: wistatus.StatusReady, note: 'pf submit', approve: true } });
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
async function submitRefusal(hub: AihubClient, name: string, err: unknown): Promise<unknown> {
  const ae = asPfError(err);
  if (ae === null || !ae.code.startsWith('CORE-')) return err;
  let detail = `${name} was not submitted — aihub refused the claim; nothing stays queued: ${ae.detail}`;
  if (ae.extra && stringField(objectOf(Buffer.from(ae.extra.text, 'utf8')), 'reason') === 'DEPENDENCY_BLOCKED') {
    detail += '; ' + (await submitBlockedGuidance(hub, name));
  }
  return new PfError(ae.code, detail, ae.extra);
}

/** Go submitBlockedGuidance: the unmerged blockers (the caller's read of waiting_for) and how to clear each kind (polyforge#77). */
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

/** An execution ticket's bundle ("" = a registration ticket: the checks leave it to the station). */
const bundleOf = (wi: api.WorkItem): string => (wi.bundle_name === null || wi.bundle_name === undefined || trimSpace(wi.bundle_name) === '' ? '' : wi.bundle_name);

/** Go submitAcceptanceCheck: an execution ticket listing no acceptance criterion on a lane that requires one is refused. */
async function submitAcceptanceCheck(cli: CliContext, wi: api.WorkItem, name: string): Promise<void> {
  const bundle = bundleOf(wi);
  if (bundle === '') return;
  if (hasAcceptance(wi.content ?? '') || !requiresAcceptance(await laneOf(cli, wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  throw new Error(`submit: ${name} has no acceptance section (no criterion listed under \`## Acceptance\` or \`## 验收\`), ` +
    'and its lane requires one (workflow.yaml `acceptance`, default required), so it was not submitted.\n' +
    'This ticket needs interaction first: settle its acceptance in the session and write it into the ticket ' +
    `(pf file edit ${name} --content @file), then submit.\n` +
    `To submit it without acceptance anyway: pf submit ${name} --allow-no-acceptance`);
}

/**
 * Go submitAnalysisCheck: an execution ticket with no `## 分析` content on
 * a lane that requires acceptance is refused — unless it already made
 * release progress (polyforge#47 AC6).
 */
async function submitAnalysisCheck(cli: CliContext, hub: AihubClient, wi: api.WorkItem, name: string): Promise<void> {
  const bundle = bundleOf(wi);
  if (bundle === '') return;
  if (hasAnalysis(wi.content ?? '') || !requiresAcceptance(await laneOf(cli, wi.project ?? '', bundle, wi.lane_pin ?? null))) return;
  if (await wiHasReleaseProgress(hub, name)) return;
  throw new Error(`submit: ${name} has no analysis section (no content under \`## 分析\` or \`## Analysis\`), ` +
    'and its lane requires acceptance (workflow.yaml `acceptance`, default required), so it was not submitted.\n' +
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
async function wiDisplayName(hub: AihubClient, idOrSlug: string): Promise<string> {
  try {
    const wi = await hub.getWorkItem(idOrSlug);
    return wi ? displayName(wi.slug, idOrSlug) : idOrSlug;
  } catch {
    return idOrSlug;
  }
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
}

/** The answer: the station's final acknowledgement, raw and decoded. */
export interface AnswerResult {
  raw: RawJSON;
  ack: Partial<protocol.OwnerMessageAck>;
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
 * door or wake throws ParkError (its cause the refusal).
 */
export const answer: Op<AnswerInput, AnswerResult> = async (ctx, input) => {
  const who = answerCheck(input, ctx.identity.user);
  let raw = await d.answerRoute(ctx.engine, input.wi, { answer_text: input.text, answered_by: who }, ctx.identity.user);
  let ack = decodeLoose(protocol.OwnerMessageAck, raw);
  if (ack.status === ackParked) {
    const park = ack.park ?? '';
    try {
      await openParkDoor(ctx.hub, input.wi, park);
    } catch (e) {
      throw new ParkError(input.wi, park, 'door', e);
    }
    try {
      raw = await d.answerRoute(ctx.engine, input.wi, { answer_text: input.text, answered_by: who, wake: park }, ctx.identity.user);
    } catch (e) {
      throw new ParkError(input.wi, park, 'wake', e);
    }
    ack = decodeLoose(protocol.OwnerMessageAck, raw);
  }
  return { raw, ack };
};

/** Go openParkDoor: the door `pf resume` opens, with the caller's key — resume-parked to ready at aihub, or clean_pause cleared. */
async function openParkDoor(hub: AihubClient, wi: string, park: string): Promise<void> {
  if (park === wistatus.StatusParked) {
    await hub.resumeParkedWorkItem(wi, { to: wistatus.StatusReady });
    return;
  }
  if (park === 'paused') {
    await patchCleanPause(hub, wi, false);
    return;
  }
  throw new Error(`answer: the daemon named an unknown park ${goQuote(park)} of ${wi}`);
}

/** Go ownerMessageLine: what was recorded, for which step and dispatch, and how far the delivery got. */
export function ownerMessageLine(a: Partial<protocol.OwnerMessageAck>): string {
  const head = `message recorded for step ${a.step ?? ''} (dispatch ${String(a.spawn_n ?? 0)}, at ${a.at ?? ''}): `;
  if (a.disposition === 'wake') return head + 'the parked work item is woken — ' + wakeLine(a.wake ?? '');
  if (a.delivered) return head + "delivered to the step's agent";
  if (a.disposition === 'resume' && a.note) return head + 'the step process did not take it (' + a.note + "); the step's next dispatch carries it";
  if (a.disposition === 'resume') return head + "no step process is alive; the step's next dispatch carries it";
  if (a.disposition === 'queued') return head + "queued by the step process (a turn is running); delivered at the turn's next boundary";
  return head + 'accepted by the step process; delivery confirmation pending';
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

export const answerVerb: Verb = {
  usage: 'pf answer <id> --text "..." [--by user]',
  setup(fs) {
    fs.string('text', '', 'your words, verbatim (required)');
    fs.string('by', '', 'answerer user id (default: config user_id / PF_USER_ID)');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('answer: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const input: AnswerInput = { wi: args[0]!, text: str(fs, 'text'), by: str(fs, 'by') };
    answerCheck(input, cli.cfg.userID);
    let res: AnswerResult;
    try {
      res = await answer(await cli.opContext(), input);
    } catch (e) {
      if (!(e instanceof ParkError)) throw e;
      cli.stderr.write(e.message + '\n');
      throw e.cause;
    }
    finishLine(cli, res.raw, ownerMessageLine(res.ack) + '\n');
  },
};

// ---------------------------------------------------------------------------
// pause — operator pause of a running WI (the station's close carries
// clean_pause=true on the same SessionEnd).
// ---------------------------------------------------------------------------

export const pauseVerb: Verb = {
  usage: 'pf pause <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 1) throw new Error('pause: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const raw = await d.pause(await cli.engine(), args[0]!);
    finishLine(cli, raw, `pause requested for ${closeName(raw, args[0]!)} (clean_pause set on the hub; restart will not auto-resume it)\n`);
  },
};

/** Go patchCleanPause: PATCH the work item's clean_pause (the operator resume face). */
async function patchCleanPause(hub: AihubClient, wi: string, value: boolean): Promise<void> {
  await hub.patchWorkItem(wi, { clean_pause: value });
}

// ---------------------------------------------------------------------------
// resume — one verb, two doors: a PARKED work item gets the
// §6.4 owner move (the hub's resume-parked door with the human's key — to
// ready, then the station's claim; or with --replan to draft, nothing
// claimed); any other status clears clean_pause at the hub and tells the
// station, whose live holder continues in place.
// ---------------------------------------------------------------------------

/** Go daemonExecutionDisabled: the routed Cell's execution_disabled reason ("" = open, or the status is unreadable). */
async function daemonExecutionDisabled(engine: EngineTransport): Promise<string> {
  try {
    return decode(cliT.StatusResponse, text(await d.status(engine)))?.execution_disabled ?? '';
  } catch {
    return '';
  }
}

export const resumeVerb: Verb = {
  usage: 'pf resume <id> [--accept-lost-work] [--lane-version vN] [--replan]',
  setup(fs) {
    fs.bool('accept-lost-work', false, "parked WI only: accept losing the work the sealing machine never pushed, so any machine continues from aihub's chain (clears the parked seal; recorded as a parked_seal_abandoned event)");
    fs.string('lane-version', '', 'parked WI on a public workflow only: re-pin its lane to version vN of that workflow first (recorded as a lane_repinned event, old version to new), then resume');
    fs.bool('replan', false, 'parked WI only: a new direction — back to draft for its plan to be rewritten (the parked seal is cleared, the branch stays); nothing is claimed');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('resume: expected exactly one work item id');
    const id = args[0]!;
    cli.bindRef(id);
    const ctx = await cli.opContext();
    await submitPrecheck(ctx.hub, id);
    const wi = (await ctx.hub.getWorkItem(id)) ?? ({} as api.WorkItem);
    const name = displayName(wi.slug, id);
    const acceptLostWork = flagOn(fs, 'accept-lost-work');
    const replan = flagOn(fs, 'replan');
    const parked = wi.status === wistatus.StatusParked;
    if (acceptLostWork && !parked) throw new Error(`resume: --accept-lost-work applies only to a parked work item; ${name} is ${wi.status ?? ''}`);
    if (replan && !parked) throw new Error(`resume: --replan applies only to a parked work item; ${name} is ${wi.status ?? ''}`);
    if (replan && acceptLostWork) throw new Error('resume: --replan clears the parked seal itself; --accept-lost-work goes with another round only');
    const laneVersion = str(fs, 'lane-version');
    if (laneVersion !== '') {
      const v = parseLaneVersion(laneVersion);
      if (!parked) throw new Error(`resume: --lane-version applies only to a parked work item; ${name} is ${wi.status ?? ''}, its pin unchanged`);
      await repinLane(cli, ctx.hub, id, name, wi, v);
    }
    if (parked && replan) {
      const door = await ctx.hub.resumeParkedWorkItem(id, { to: wistatus.StatusDraft });
      finishAs(cli, door, api.WorkItem, () => cli.stdout.write(`replanned ${name}: back to draft for a new plan (the parked seal is cleared; its branch stays as the next round's input); nothing was claimed\n`));
      // the new plan is the preparation's: this machine's station analyzes the work item again (warn only)
      try {
        await callEngine(ctx.engine, 'POST', '/analysis/redo', { body: { work_item_id: wi.id ?? id, project: wi.project ?? '', mode: 'replan' } });
      } catch (err) {
        cli.stderr.write(`resume: ${name} is back in draft, but its new analysis was not scheduled (run \`pf file analysis redo ${name}\`): ${errorText(err)}\n`);
      }
      return;
    }
    if (parked) {
      const r = await resumeParkedWorkItem(ctx, id, name, wi, acceptLostWork, (line) => cli.stderr.write(line));
      finish(cli, r.raw, () => cli.stdout.write(resumedParkedLine(name, r.deferred)));
      return;
    }
    // an execution-disabled Cell refuses before the hub flag is touched
    const why = await daemonExecutionDisabled(ctx.engine);
    if (why !== '') {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `execution is disabled on this Cell: ${why}; nothing was changed — clean_pause stays set at the hub and ${name} stays paused; run pf resume again once this Cell admits it`);
    }
    await patchCleanPause(ctx.hub, id, false);
    let res: cliT.ResumePausedResponse;
    try {
      res = await d.resumePaused(ctx.engine, id, ctx.identity.user);
    } catch (e) {
      const ae = asPfError(e);
      if (ae?.code === ERROR_CODES.ErrDaemonNotFound) {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; this machine's daemon does not hold the paused session\n` +
          "(resume it on the holder machine's daemon to continue in place; a work item whose holder is gone moves with `pf ops end-session <id> --reason ...` then `pf submit <id>`)\n");
        return;
      }
      if (ae === null) {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; the daemon socket is unreachable (${(e as Error).message})\n` +
          "(once the holder daemon starts, its restart reconciliation attaches the paused session — unless its Cell's execution is disabled, which keeps it paused until pf resume is run again once the Cell admits it; to continue without it use `pf ops end-session <id> --reason ...` then `pf submit <id>`)\n");
        return;
      }
      throw new PfError(ae.code, ae.detail + "; the hub side succeeded (clean_pause is cleared) — the daemon refused the in-place resume, so the holder daemon's next start reconciles it (it resumes, unless the refusal above blocked the work item or names a pending close, which is replayed instead)", ae.extra);
    }
    const raw = Buffer.from(marshal(cliT.ResumePausedResponse, res), 'utf8');
    finish(cli, raw, () => {
      if (res.outcome === 'already_live') {
        cli.stdout.write(`resumed ${name}: the work item is already running on this daemon\n`);
      } else if (res.outcome === 'parked') {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; the holder daemon re-attached the paused session, but its recovery is parked — the previous driver Run did not stop within its teardown bound, so nothing continues next to it yet; it continues by itself once that Run exits\n` +
          `(\`pf watch ${id} --once\` shows recovery_parked or close_parked; a daemon restart also continues it)\n`);
      } else if (res.outcome === 'session_attached') {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; the session claim holds it running again — go on in your session\n`);
      } else if (res.outcome === 'closed') {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; the holder daemon re-attached the paused session, but its recovery closed the work item (terminal verdict or exhausted relaunch) — it does not continue in place\n` +
          `(see \`pf watch ${id} --once\` for the close)\n`);
      } else {
        cli.stdout.write(`resumed ${name}: clean_pause cleared; the holder daemon re-attached the paused session and continues the current step in place\n` +
          `(watch it with \`pf watch ${id} --once\`)\n`);
      }
    });
  },
};

/** parseLaneVersion: --lane-version's vN (or N), a positive version number. */
export function parseLaneVersion(v: string): number {
  const m = /^v?([1-9][0-9]{0,8})$/.exec(trimSpace(v));
  if (m === null) throw new Error(`resume: --lane-version ${goQuote(v)} is not a version (vN, N ≥ 1)`);
  return Number(m[1]);
}

/**
 * repinLane (dev.31 REG-HOST, OD-WD5): a parked work item's public lane pin moved to version v of its workflow with
 * the caller's own key, before the resume — AIHub refuses a work item that is not parked, a pin that is not
 * public or a version that does not exist, and records lane_repinned (old → new); a pin already at v is left as it
 * is (a rerun: idempotent). Reach: a step agent never gets here — the repin goes through the station's /aihub
 * proxy, which refuses a step or task token (DAEMON-403).
 */
export async function repinLane(cli: CliContext, hub: AihubClient, id: string, name: string, wi: api.WorkItem, v: number): Promise<void> {
  // a rerun after a resume that failed past the repin: the pin already names vN — nothing to move (review S3)
  if (wi.lane_pin?.source === 'public' && Number(wi.lane_pin.version ?? 0) === v) {
    cli.stderr.write(`${name} is already pinned to ${pinText(wi.lane_pin)}: nothing re-pinned\n`);
    return;
  }
  let after: api.WorkItem;
  try {
    after = await hub.repinWorkItem(id, { version: v });
  } catch (e) {
    if (registryAbsent(e)) {
      // loaded only here: the registry module stays off resume's start-up path
      const { registryAbsence, registryAbsentTexts } = await import('../workflows/registry.ts');
      throw new Error(`resume: --lane-version needs public workflows, and ${registryAbsentTexts[await registryAbsence(hub)]}; ${name} is unchanged`);
    }
    throw e;
  }
  cli.stderr.write(`re-pinned ${name}: ${pinText(wi.lane_pin)} → ${pinText(after.lane_pin)}\n`);
}

/** The station's answer to a parked work item's resume: its raw document, and whether the claim waits for the hub. */
export interface ResumeParkedResult {
  name: string;
  raw: RawJSON;
  deferred: boolean;
}

/** The line pf resume prints for a parked work item's resume. */
function resumedParkedLine(name: string, deferred: boolean): string {
  if (deferred) {
    return `resumed ${name}: the hub is unreachable right now; the claim is queued in the daemon and will run when the hub is reachable (retried with backoff; watch it with \`pf watch <id> --once\`)\n`;
  }
  return `resumed ${name}: the work item was parked — the §6.4 owner move re-established execution over the parked capsule\n` +
    '(the frozen current step re-dispatches in place as a fresh derivation; watch it with `pf watch <id> --once`)\n';
}

/**
 * resume: the §6.4 owner move on a PARKED work item without argv — the hub's resume-parked door (to ready) with the
 * caller's own key, then the station's claim (the host service's 确认并继续 after it recorded this host's confirmation
 * of a pinned version's looser access; pf resume's parked door is the same function). A work item that is not parked
 * is refused (a local check): resuming a paused one stays pf resume's. Reach: the operator's pf and the host service;
 * a step agent is refused like every management verb (stepctx).
 */
export async function resume(ctx: OpContext, input: { id: string; acceptLostWork?: boolean }): Promise<ResumeParkedResult> {
  await submitPrecheck(ctx.hub, input.id);
  const wi = (await ctx.hub.getWorkItem(input.id)) ?? ({} as api.WorkItem);
  const name = displayName(wi.slug, input.id);
  if (wi.status !== wistatus.StatusParked) throw new Error(`resume: ${name} is ${wi.status ?? ''}, not parked: nothing was changed`);
  return resumeParkedWorkItem(ctx, input.id, name, wi, input.acceptLostWork === true, () => {});
}

/**
 * resumeParkedWorkItem: the hub's resume-parked door (to ready) with the
 * human's own key (reporter / maintainer / admin is checked against the
 * caller), then the station's claim. --accept-lost-work is judged by the
 * hub's answer: a seal still standing is an error; `notice` takes the line
 * about the seal it cleared.
 */
async function resumeParkedWorkItem(ctx: OpContext, id: string, name: string, wi: api.WorkItem, acceptLostWork: boolean,
  notice: (line: string) => void): Promise<ResumeParkedResult> {
  const door = await ctx.hub.resumeParkedWorkItem(id, acceptLostWork ? { to: wistatus.StatusReady, accept_lost_work: true } : { to: wistatus.StatusReady });
  if (acceptLostWork) {
    const attrs = objectOf(door)?.attrs;
    if (attrs !== null && typeof attrs === 'object' && !Array.isArray(attrs) && Object.hasOwn(attrs, 'parked_seal')) {
      throw new Error(`resume: aihub did not clear the parked seal of ${name}; the work item is ready again but a continue on another machine is still refused (DAEMON-518) — continue on the sealing machine`);
    }
    const seal = wi.attrs?.parked_seal;
    if (seal !== null && typeof seal === 'object' && !Array.isArray(seal)) {
      const s = seal as Record<string, unknown>;
      if (typeof s.head === 'string' && s.head !== '') {
        notice(`accepted lost work on ${name}: the parked seal (capsule head ${s.head} on machine ${goV(s.machine)}) is cleared; the work it never pushed is abandoned\n`);
      }
    }
  }
  const raw = await d.resumeParked(ctx.engine, id, ctx.identity.user);
  return { name, raw, deferred: objectOf(raw)?.deferred === true };
}

// ---------------------------------------------------------------------------
// wrap — wrap a running WI via the station; a WI with no bundle is closed
// at aihub instead.
// ---------------------------------------------------------------------------

export const wrapVerb: Verb = {
  usage: 'pf wrap <id> [--note TEXT]',
  setup(fs) {
    fs.string('note', '', 'why it is done; recorded by aihub when it wraps a work item with no bundle');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('wrap: expected exactly one work item id');
    const id = args[0]!;
    cli.bindRef(id);
    const reason = 'wrap';
    const note = str(fs, 'note');
    let raw: RawJSON;
    try {
      raw = await d.wrap(await cli.engine(), id, reason);
    } catch (err) {
      const ae = asPfError(err);
      // no station here, or no local job: the work item may be a ticket with no bundle
      if (ae === null || ae.code === ERROR_CODES.ErrDaemonNotFound) {
        const r = await hubWrapNoBundle(cli, id, note);
        if (r.done) {
          if (r.err !== undefined) throw r.err;
          return;
        }
      }
      throw err;
    }
    if (stringField(objectOf(raw), 'outcome') === 'session_closed') {
      finishLine(cli, raw, `wrapped ${closeName(raw, id)}: the session claim closed — wrapping, its open run notes marked, done\n`);
    } else {
      finishLine(cli, raw, `${reason} requested for ${closeName(raw, id)}\n`);
    }
    if (note !== '') cli.stderr.write('note not recorded: --note is kept only when aihub wraps a work item with no bundle; this wrap went through the daemon\n');
  },
};

/**
 * Go hubWrapNoBundle: an open work item with no bundle never has a station
 * job, so aihub records the verdict. done=false leaves the station's error
 * standing (an execution ticket, a failed read, a step — step agents hold no
 * aihub access).
 */
async function hubWrapNoBundle(cli: CliContext, id: string, note: string): Promise<{ done: boolean; err?: unknown }> {
  if (cli.step !== '') return { done: false };
  const hub = await cli.aihub();
  let wi: api.WorkItem;
  try {
    wi = (await hub.getWorkItem(id)) ?? ({} as api.WorkItem);
  } catch {
    return { done: false };
  }
  if (wi.bundle_name !== null && wi.bundle_name !== undefined && wi.bundle_name !== '') return { done: false };
  if (!wistatus.PrepStatuses.includes(wi.status ?? '') && wi.status !== wistatus.StatusParked) return { done: false };
  let raw: Buffer | null;
  try {
    raw = await hub.wrapWorkItem(id, { note });
  } catch (e) {
    const ae = asPfError(e);
    if (ae?.code === 'HTTP-404') {
      return { done: true, err: new PfError(ae.code, `${displayName(wi.slug, id)} has no bundle, so aihub wraps it, but this aihub has no wrap route for it (older than this pf) — upgrade aihub first, then retry`) };
    }
    return { done: true, err: e };
  }
  finishAs(cli, raw, api.WorkItem, (w) => cli.stdout.write(`${displayName(w.slug, id)} closed at aihub (no bundle): status ${w.status ?? ''}\n`));
  return { done: true };
}

// ---------------------------------------------------------------------------
// ops — the station ops face: status / pull / max / drain; end-session.
// ---------------------------------------------------------------------------

/** The opsStatus op: GET /status on ctx.engine (the CLI routes it to the Host aggregate, or --profile's Cell). */
export const opsStatus: Op<void, RawJSON> = async (ctx) => d.status(ctx.engine);

export const opsVerb: Verb = {
  usage: 'pf ops status\n' +
    'pf ops pull [--project P]  # pull the ready queue onto this host once now (the butler runs it every few seconds; nothing else pulls): what was enqueued and what waits for another host\n' +
    'pf ops max [N]          # max concurrent jobs on this machine, N >= 1; lasts until the daemon restarts, and a `pf config set` that changes [daemon] max_concurrent_jobs overrides it (last action wins); bare = show\n' +
    'pf ops drain --upgrade [--force]  # the Host-level upgrade drain (polyforge#160): from here on new submits, automatic claims and task spawns are refused (DAEMON-409) while running work goes on; an idle Host answers and it is safe to upgrade, a busy one refuses until --force (in-flight sessions are interrupted and resume after the restart); the refusal ends with the daemon restart — Host-level, takes no --profile\n' +
    'pf ops end-session <wi> --reason <text>  # admin/maintainer, or a project writer operating the holder\'s machine: force-end a stuck holder\'s session (WI -> ready; then `pf submit <wi>` anywhere)\n' +
    envsUsage,
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('ops: expected status|pull|max|drain|end-session|envs');
    if (args[0] === 'end-session') return opsEndSession(cli, args.slice(1));
    // Host-scoped: status/max/drain address the Host aggregate unless --profile names a Cell; pull is the Cell's
    if (args[0] === 'drain' && cli.flagProfile !== '') {
      throw new Error(`ops drain: the upgrade drain is Host-level — it stops every Cell of this Host from taking new work and takes no --profile (got ${goQuote(cli.flagProfile)}); run \`pf ops drain --upgrade\` alone`);
    }
    // Go ctx.daemon(): the client resolves the Cell (GET /profiles) like every Cell-scoped one, then --profile alone routes
    const ctx: OpContext = { ...(await cli.opContext()), engine: cli.engineFor(cli.flagProfile), profile: cli.flagProfile };
    switch (args[0]) {
      case 'status': {
        const raw = await opsStatus(ctx);
        finishOrRaw(cli, raw, cliT.StatusResponse, (s) => {
          renderStatus(cli.stdout, s);
          return true;
        });
        return;
      }
      case 'pull':
        return opsPull(cli, ctx.engine, args.slice(1));
      case 'max':
        return opsMax(cli, ctx.engine, args.slice(1));
      case 'drain':
        return opsDrain(cli, ctx.engine, args.slice(1));
      case 'envs':
        return opsEnvs(cli, ctx.engine, args.slice(1));
      default:
        throw new Error(`ops: unknown action ${goQuote(args[0]!)}`);
    }
  },
};

/** Go opsShow: a bare `pf ops max` from GET /status. */
async function opsShow(cli: CliContext, engine: EngineTransport, render: (s: cliT.StatusResponse) => string): Promise<void> {
  const raw = await d.status(engine);
  finishOrRaw(cli, raw, cliT.StatusResponse, (s) => {
    cli.stdout.write(render(s) + '\n');
    return true;
  });
}

/** Go opsApply: one POST /ops/config, the answer pretty-printed. */
async function opsApply(cli: CliContext, engine: EngineTransport, req: d.OpsConfigRequest): Promise<void> {
  const raw = await d.opsConfig(engine, req);
  finish(cli, raw, () => printJSON(cli.stdout, raw));
}

/** POST /ops/pull's answer. */
const PullAnswer: GoType<{ enqueued: string[] | null; held: { work_item: string; reason: string }[] | null }> = go.struct('cli.PullAnswer', () => [
  go.field('enqueued', go.slice(go.string)),
  go.field('held', go.slice(go.struct<{ work_item: string; reason: string }>('cli.PullHeld', () => [go.field('work_item', go.string), go.field('reason', go.string)]))),
]);

/** `pf ops pull [--project P]`: one pull now; one line per work item enqueued or left to another host. */
async function opsPull(cli: CliContext, engine: EngineTransport, args: string[]): Promise<void> {
  let project = '';
  for (let i = 0; i < args.length; i++) {
    const m = /^--?project(?:=(.*))?$/.exec(args[i]!);
    if (m === null) throw new Error(`ops pull: unexpected argument ${goQuote(args[i]!)} (expected [--project P])`);
    project = m[1] ?? args[++i] ?? '';
    if (project === '') throw new Error('ops pull: --project needs a value');
  }
  const raw = await d.pull(engine, project);
  finishAs(cli, raw, PullAnswer, (a) => {
    const enq = a.enqueued ?? [];
    const held = a.held ?? [];
    for (const wi of enq) cli.stdout.write(`enqueued ${wi}\n`);
    for (const h of held) cli.stdout.write(`held ${h.work_item}: ${h.reason}\n`);
    if (enq.length === 0 && held.length === 0) cli.stdout.write('nothing to pull\n');
  });
}

/** Go opsMax: `pf ops max [N]`. */
async function opsMax(cli: CliContext, engine: EngineTransport, args: string[]): Promise<void> {
  if (args.length === 0) return opsShow(cli, engine, (s) => `max: ${String(s.queue?.max_concurrent ?? 0)}`);
  if (args.length === 1) {
    if (args[0] === '--reset') throw new Error("ops max: --reset was removed; the cap returns to cli.toml's [daemon] max_concurrent_jobs on daemon restart");
    const r = goParseInt(args[0]!, 10, 64); // strconv.Atoi
    if (r.err !== null || r.v < 1n) throw new Error('ops max: N must be an integer >= 1');
    return opsApply(cli, engine, { max: Number(r.v) });
  }
  throw new Error('ops max: expected a single N');
}

/** Go opsDrain: `pf ops drain --upgrade [--force]` (polyforge#160). */
async function opsDrain(cli: CliContext, engine: EngineTransport, args: string[]): Promise<void> {
  let force = false;
  const rest: string[] = [];
  for (const a of args) {
    if (a === '--force') force = true;
    else rest.push(a);
  }
  if (rest.length !== 1 || rest[0] !== '--upgrade') {
    throw new Error('ops drain: expected --upgrade [--force] — the upgrade drain is the one drain it sets (a bare `pf ops drain` sets nothing); it is Host-level and refuses new work on every Cell until the daemon restarts');
  }
  const resp = await d.drain(engine, { upgrade: true, force });
  finishAs(cli, resp, cliT.DrainResponse, (r) => cli.stdout.write((r.detail ?? '') + '\n'));
}

/**
 * Go opsEndSession: `pf ops end-session <wi> --reason <text>` — the
 * recovery door for a dead or stuck holder, at aihub with the caller's key
 * (admin, project maintainer, or a project writer operating the holder
 * machine); the WI is ready again.
 */
async function opsEndSession(cli: CliContext, args: string[]): Promise<void> {
  const f = new FlagSet('pf ops end-session', cli.stderr);
  const reason = f.string('reason', '', "why the holder's session is being ended (required; recorded in the session_superseded event)");
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('ops end-session: expected exactly one work item id');
  if (trimSpace(reason.value) === '') throw new Error('ops end-session: --reason is required (recorded in the audit event)');
  const id = rest[0]!;
  cli.bindRef(id);
  const hub = await cli.aihub();
  const name = await wiDisplayName(hub, id);
  await hub.forceEndSession(id, trimSpace(reason.value));
  const raw = Buffer.from(marshal(go.map(go.string), { work_item_id: id, status: wistatus.StatusReady }), 'utf8');
  finish(cli, raw, () => {
    cli.stdout.write(`ended the session of ${name}; it is ready again — claim it on any daemon with \`pf submit ${id}\`\n` +
      '  the previous holder is fenced (its secret no longer matches)\n');
  });
}
