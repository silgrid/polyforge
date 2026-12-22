import { resolve } from 'node:path';
import { normalizeModels } from '@polyforge/settings';
import { GoRawJSON } from '@polyforge/kernel';
import { defaultWorkflow, parseProjectSettings } from '@polyforge/contract';
import { api, cli as cliT, decode, encodeDocument, ERROR_CODES, hasAnalysis, OrderedObject, rawMembers, releasePlanOf, replyString, SuggestLaneAttr, SuggestLaneValue, wistatus } from '@polyforge/contract/host';
import { asPfError, errorText, PfError, WrappedError } from '@polyforge/kernel';
import { answer, hubWrapNoBundle, ownerMessageLine, ParkError, type AnswerInput, type AnswerResult } from '@polyforge/execution';
import { errorReason, reasonErr, submitAcceptanceCheck, submitAnalysisCheck, submitPrecheck, submitReady, submitRefusal, wiDisplayName, type LaneRequires } from '@polyforge/workitem';
import { requiresAcceptance, laneOf } from '../../shared/lanes.ts';
import { scheduleAnalysisNotice } from '../file/create.ts';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { parseCommandArgs, FlagSet } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import type { Op, OpContext, RawJSON } from '@polyforge/execution';
import { stepModeNote } from '../../kernel/stepctx.ts';
import { finish, finishRead, finishLine } from '../../render/index.ts';
import * as d from '../../transport/daemon.ts';
import { envsUsage, opsEnvs } from './envs.ts';
import { displayName } from '../../shared/wi.ts';
import { closeName, objectOf, replyFields, stringField, text } from '../../shared/response.ts';

const str = (fs: FlagSet, name: string): string => fs.lookup(name)!.value.string();
const flagOn = (fs: FlagSet, name: string): boolean => fs.lookup(name)!.value.string() === 'true';

/**
 * The lane rule the submit checks ask with (workitem's LaneRequires): the ticket's lane requires acceptance unless
 * its LANE.md pins `acceptance: none` (a missing lane requires). The lane set is the caller's to read.
 */
const submitLaneRequires = (cli: CliContext): LaneRequires =>
  async (project, bundle, pin) => requiresAcceptance(await laneOf(cli, project, bundle, pin));

/** The default-workflow PATCH refusal: AIHub's reason as is, retrying only when the ticket changed since it was read. */
function defaultWorkflowPatchRefusal(e: unknown): unknown {
  const refusal = reasonErr(e);
  const ae = asPfError(e);
  if (ae === null || errorReason(ae) !== 'CONTENT_STALE') return refusal;
  return new PfError(ae.code, `${(asPfError(refusal) ?? ae).detail} — 票在读取后被改动，请重新运行 pf submit`, ae.extra);
}

/**
 * Bind the project's default workflow to an unbound preparation ticket on an
 * ordinary submit, before the acceptance and analysis checks. A ticket that
 * already names a workflow, a version ticket, a suggestion waiting on its
 * person, and statuses outside preparation are left to the existing flow.
 */
async function bindDefaultWorkflow(cli: CliContext, ctx: OpContext, name: string, wi: api.WorkItem | null, noAnalysis: boolean): Promise<api.WorkItem | null> {
  if (wi === null || wi.id === '') return wi;
  if (!wistatus.PrepStatuses.includes(wi.status ?? '')) return wi;
  if (trimSpace(wi.bundle_name ?? '') !== '') return wi;
  if (releasePlanOf(wi.attrs).plan !== null) return wi;
  if (wi.attrs?.[SuggestLaneAttr] === SuggestLaneValue) return wi;

  const project = wi.project ?? '';
  let workflow: string;
  let missing = '';
  try {
    const parsed = parseProjectSettings((await ctx.hub.getProjectSettings(project)).settings);
    workflow = defaultWorkflow(parsed);
    missing = parsed.default_workflow === undefined ? '默认工作流 ' : '项目绑定的工作流 ';
  } catch (e) {
    const ae = asPfError(e);
    const head = `submit: ${name}: 项目设置读取失败或不合法，无法确定默认工作流（未改票）：`;
    if (ae !== null) throw new PfError(ae.code, `${head}${ae.detail}`, ae.extra);
    throw new Error(`${head}${errorText(e)}`);
  }
  const header = await laneOf(cli, project, workflow);
  if (header === null) {
    throw new Error(`submit: ${name}: ${missing}${workflow} 在本机不可用，未绑定工作流，票未改动`);
  }

  const needsAnalysis = !noAnalysis && requiresAcceptance(header) && !hasAnalysis(wi.content ?? '');
  const body: Record<string, unknown> = { bundle_name: workflow, expected_updated_at: wi.updated_at };
  if (needsAnalysis && wi.status !== wistatus.StatusDraft) {
    body.transition = { from: wi.status, to: wistatus.StatusDraft, note: 'pf submit' };
  }
  try {
    await ctx.hub.patchWorkItem(wi.id, body);
  } catch (e) {
    throw defaultWorkflowPatchRefusal(e);
  }
  if (needsAnalysis) {
    const outcome = await scheduleAnalysisNotice(cli, ctx, { project, goal: wi.goal ?? '', bundle_name: workflow }, wi.id, wistatus.StatusDraft, 'submit');
    if (outcome === 'scheduled' || outcome === 'queued') throw new Error(`已绑定 ${workflow} 并安排分析，本次没有提交`);
    throw new Error(`已绑定 ${workflow}，但分析没有安排成功，本次没有提交；可用 pf file analysis redo ${name} 重新安排`);
  }
  return { ...wi, bundle_name: workflow };
}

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
      '(precedence: --models > step models > project defaults > host defaults)');
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('submit: expected exactly one work item id');
    const id = args[0]!;
    cli.bindRef(id); // a <project>#<seq> names its Cell in a shared directory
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
    const effective = await bindDefaultWorkflow(cli, ctx, name, wi, flagOn(fs, 'allow-no-analysis'));
    if (effective !== null && !flagOn(fs, 'allow-no-acceptance')) await submitAcceptanceCheck(effective, name, submitLaneRequires(cli));
    if (effective !== null && !flagOn(fs, 'allow-no-analysis')) await submitAnalysisCheck(ctx.hub, effective, name, submitLaneRequires(cli));
    await submitReady(ctx.hub, id, name, flagOn(fs, 'approve'));
    let raw: RawJSON;
    try {
      raw = await d.claim(ctx.engine, id, str(fs, 'priority'), models, ctx.identity.user);
    } catch (e) {
      throw await submitRefusal(ctx.hub, name, e);
    }
    finishRead(cli, raw, source => decode(cliT.SubmitResponse, source), (sr) => printSubmitted(cli, name, sr), true);
  },
};

/** The session claim routes' answer. */
function sessionClaim(source: string) {
  const { slug, machine_id, work_item_id, state } = replyFields(source);
  return { slug: replyString(slug), machine_id: replyString(machine_id), work_item_id: replyString(work_item_id), state: replyString(state) };
}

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
  if (wi !== null && !noAcceptance) await submitAcceptanceCheck(wi, name, submitLaneRequires(cli));
  if (wi !== null && !noAnalysis) await submitAnalysisCheck(ctx.hub, wi, name, submitLaneRequires(cli));
  let raw: RawJSON;
  try {
    raw = await d.sessionClaim(ctx.engine, id, ctx.identity.user, approve);
  } catch (e) {
    throw await submitRefusal(ctx.hub, name, e);
  }
  finishRead(cli, raw, sessionClaim, (a) => {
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
  if (sr.machine_id && sr.capsule_path) {
    const target = `machine ${sr.machine_id}, capsule ${sr.capsule_path}`;
    if (sr.state === 'claimed') b += `placement: claimed by ${target}\n`;
    if (sr.state === 'queued') b += `queued for ${target}\n`;
  }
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
    doc = rawMembers(text(sraw));
  } catch {
    doc = {};
  }
  doc.adopt = new GoRawJSON(encodeDocument(new OrderedObject(Object.entries(out))));
  const combined = Buffer.from(encodeDocument(doc), 'utf8');
  finishRead(cli, combined, source => decode(cliT.SubmitResponse, source), (sr) => {
    if (!sr.accepted) return false;
    cli.stdout.write(adoptLine(name, ad) + '\n');
    return printSubmitted(cli, name, sr);
  }, true);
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

// ---------------------------------------------------------------------------
// answer — speak to the current step's agent (workflow contract v2 §5.2); a
// parked work item is woken by the message (workflow contract 4). The op is
// @polyforge/execution's; this is the argv parsing and the rendering.
// ---------------------------------------------------------------------------

export const answerVerb: Verb = {
  usage: 'pf answer <id> --text "..." [--by user] [--accept-lost-work]',
  setup(fs) {
    fs.string('text', '', 'your words, verbatim (required)');
    fs.string('by', '', 'answerer user id (default: config user_id / PF_USER_ID)');
    fs.bool('accept-lost-work', false, "parked WI only: accept losing the work the sealing machine never pushed, so this machine continues from aihub's chain (clears the parked seal; recorded as a parked_seal_abandoned event)");
  },
  async run(cli, fs, args) {
    if (args.length !== 1) throw new Error('answer: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const input: AnswerInput = { wi: args[0]!, text: str(fs, 'text'), by: str(fs, 'by'), acceptLostWork: flagOn(fs, 'accept-lost-work') };
    if (input.text === '') throw new Error('answer: --text is required');
    let res: AnswerResult;
    try {
      res = await answer(await cli.opContext(), input);
    } catch (e) {
      if (!(e instanceof ParkError)) throw e;
      cli.stderr.write(e.message + '\n');
      throw e.cause;
    }
    if (res.continued !== undefined) (cli.json ? cli.stderr : cli.stdout).write(res.continued + '\n');
    if (res.raw === null) {
      const why = `the message was not recorded (${res.unrecorded ?? ''}): send it again with pf answer once the step runs`;
      finishLine(cli, Buffer.from(JSON.stringify({ status: 'continued', continued: res.continued ?? '', recorded: false, reason: why })), why + '\n');
      return;
    }
    finishLine(cli, res.raw, ownerMessageLine(res.ack) + '\n');
  },
};

// ---------------------------------------------------------------------------
// pause — operator pause of a running WI (the station's close carries
// clean_pause=true on the same SessionEnd).
// ---------------------------------------------------------------------------

export const pauseVerb: Verb = {
  usage: 'pf pause <id> | pf pause --host',
  setup(fs) { fs.bool('host', false, 'pause admissions across all Cells on this host'); },
  async run(cli, fs, args) {
    if (flagOn(fs, 'host')) {
      if (args.length !== 0) throw new Error('pause --host: takes no work item');
      return changeHostPause(cli, true);
    }
    if (args.length !== 1) throw new Error('pause: expected exactly one work item id or --host');
    cli.bindRef(args[0]!);
    const raw = await d.pause(await cli.engine(), args[0]!);
    finishLine(cli, raw, `pause requested for ${closeName(raw, args[0]!)} (parked until resumed)\n`);
  },
};

export const resumeHostVerb: Verb = {
  usage: 'pf resume <id> | pf resume --host',
  setup(fs) { fs.bool('host', false, 'resume admissions across all Cells on this host'); },
  async run(cli, fs, args) {
    if (!flagOn(fs, 'host') && args.length === 1) {
      const wi = args[0]!;
      cli.bindRef(wi);
      const raw = await d.resumeWorkItem(await cli.engine(), wi, cli.identity().user);
      return finishLine(cli, raw, `resumed ${closeName(raw, wi)}\n`);
    }
    if (!flagOn(fs, 'host') || args.length !== 0) throw new Error('resume: expected --host without a work item');
    return changeHostPause(cli, false);
  },
};

async function changeHostPause(cli: CliContext, paused: boolean): Promise<void> {
  if (cli.flagProfile !== '') throw new Error('Host pause and resume take no --profile');
  const raw = await d.hostPause(cli.engineFor('', cli.hostSocket()), paused);
  const line = !paused ? 'Host resumed: accepting new work.' : objectOf(raw)?.idle === true ?
    'Host paused and idle.' : 'Host paused; already-admitted work is still draining.';
  finishLine(cli, raw, line + '\n');
}

// ---------------------------------------------------------------------------
// wrap — wrap a running WI via the station; a WI with no bundle is closed
// at aihub instead (the business is @polyforge/execution's).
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
        const r = await hubWrapNoBundle(await cli.aihub(), cli.step, id, note);
        if (r.done) {
          if (r.err !== undefined) throw r.err;
          if (r.raw !== null) {
            finishRead(cli, r.raw, source => decode(api.WorkItem, source), (w) => cli.stdout.write(`${displayName(w.slug, id)} closed at aihub (no bundle): status ${w.status ?? ''}\n`));
          }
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


export const opsVerb: Verb = {
  usage: 'pf ops end-session <wi> --reason <text>  # admin/maintainer, or a project writer operating the holder\'s machine: force-end a stuck holder\'s session (WI -> ready; then `pf submit <wi>` anywhere)\n' +
    envsUsage,
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('ops: expected end-session|envs');
    if (args[0] === 'end-session') return opsEndSession(cli, args.slice(1));
    if (args[0] !== 'envs') throw new Error(`ops: unknown action ${diagnosticString(args[0]!)}`);
    return opsEnvs(cli, args.slice(1));
  },
};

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
  const raw = Buffer.from(encodeDocument({ work_item_id: id, status: wistatus.StatusReady }), 'utf8');
  finish(cli, raw, () => {
    cli.stdout.write(`ended the session of ${name}; it is ready again — claim it on any daemon with \`pf submit ${id}\`\n` +
      '  the previous holder is fenced (its secret no longer matches)\n');
  });
}
