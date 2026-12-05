// Go: internal/polyforge/driver/supervision.go — the dispatch wait (result | exit | verdict, first one wins), the
// driver's own failure-text classification, the facts it sends the supervisor and the failure / backoff path
// (polyforge#286 dev.29 D2c). The death-cause table and the step_failed write are D2a's (driver/state); ExitedError
// and the final-look face are D2b's (driver/prompt).
//
// Go's select over the wait goroutine, the relay channel, the delivery watch, the ask ticker, the warm timer and the
// verdict notify is one loop here: each pass handles one ready event (the result first), and when none is ready
// waits for any of them. Every wake-up a pass's waiters received is kept as a flag, so a waiter that lost the race
// never swallows its event (WakeUp wakes every waiter at once).

import { setTimeout as delay } from 'node:timers/promises';
import { gostd } from '@polyforge/pf-core';
import { asError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import * as harness from '@polyforge/pf-core/harness';
import type { driver } from '../../seams/index.ts';
import type { UsageSummary } from '../../stepcall/index.ts';
import {
  CauseModelError,
  GranularityToken,
  OutcomeExitedWithoutResult,
  silenceFor,
  type DriverStalled,
  type Fact,
  type Granularity,
  type Outcome as SuperviseOutcome,
  type StepDead,
  type Thresholds,
} from '../../supervise/index.ts';
import { ExitedError, tailLine, teardownBoundMs, type FinalLookRun } from '../prompt/index.ts';
import {
  emit,
  FailEndedWithoutResult,
  FailExitHost,
  FailExitModel,
  FailExitOther,
  FailRateLimited,
  FailUpstreamTransient,
  limits,
  now,
  retryOwed,
  StatusBlocked,
  stepBases,
  stepOf,
  stepTimeoutFloor,
  transition,
  TransStepFailed,
  treeHashSeams,
  type DriverCore,
  type StepFailure,
} from '../state/index.ts';
import {
  askPollMs,
  askWarmWindowMs,
  autoAnswer,
  AwaitingOwnerEnd,
  inLeaseInterval,
  markAwaitingOwner,
  newRelayState,
  openAsk,
  relayConfirm,
  relayTake,
  setLive,
  stepDeclaresResources,
} from '../interact/index.ts';

/**
 * Go: ErrDriverStalled — run()'s rejection when the supervisor's driver_stalled verdict reached the loop: the
 * recovery engine relaunches the driver. Compare by identity.
 */
export const ErrDriverStalled: Error = new Error('driver: stalled between steps (supervisor verdict); relaunching');

// ---------------------------------------------------------------------------
// Exit classification (the driver's own judgement, 2.3 table).
//
// Go's RE2 patterns in JS: the `u` flag makes counted repeats count runes as RE2 does; `.` is written [^\n] (RE2's
// dot excludes only \n, JS's also \r and the line separators); RE2's \s is [\t\n\f\r ].

/** Go: hostPatterns — the host-class exit texts. */
export const hostPatterns =
  /(no space left|enospc|disk quota|edquot|permission denied|eacces|read-only file system|erofs|too many open files|emfile|cannot allocate memory|out of memory|enomem|input\/output error|executable file not found|no such file or directory[^\n]*(pi|harness)|权限不够|权限被拒绝|拒绝访问)/iu;

/**
 * Go: allowanceText — the allowance/auth row of textClasses (model-class, D7): the account or key cannot use this
 * candidate, so these switch IMMEDIATELY, judged before every added rule (AC2).
 */
export const allowanceText = new RegExp(
  '(\\b401\\b|\\b402\\b|\\b403\\b|payment required|unauthori[sz]ed|authentication|invalid api key|incorrect api key|api key|quota|insufficient|billing|credit|' +
    '余额不足|欠费|(额度|配额)[^，。；,.;\\n]{0,6}(用尽|用完|耗尽|不足|超出|超限)|(超出|超过)了?(额度|配额)|' +
    '账户[^，。；,.;\\n]{0,10}(停用|禁用|冻结)|鉴权失败|认证失败|无效的?(密钥|令牌)|(密钥|令牌)无效|' +
    '(无权限|没有权限|权限不足)[^，。；,.;\\n]{0,6}(模型|接口|API|服务)|(模型|接口|API|服务)[^，。；,.;\\n]{0,6}(无权限|没有权限|权限不足))',
  'iu',
);

const unresolvedModelAdjacent = /\b(unknown|unresolved|unsupported|no such) model\b|\bmodel_not_found\b|\bclaude-code model not found\b/iu;
const unresolvedModelNamed =
  /\bmodel\W+("[^"]{1,128}"|'[^']{1,128}'|`[^`]{1,128}`|[^\t\n\f\r "'`,;:]{1,128})\W{0,3}(not found|cannot be resolved|could not be resolved|does not exist)\b/giu;

/** Go: modelInfraNouns — the words that, right after "model", name the serving infrastructure rather than a model id. */
const modelInfraNouns = new Set([
  'server',
  'servers',
  'endpoint',
  'endpoints',
  'service',
  'backend',
  'provider',
  'gateway',
  'host',
  'instance',
  'instances',
  'worker',
  'workers',
  'api',
  'route',
  'upstream',
  'node',
  'pool',
  'replica',
  'replicas',
  'container',
  'process',
  'deployment',
]);

/** Go: unresolvedModel — whether a live error turn names a model that does not resolve (the adjacent forms). */
export function unresolvedModel(text: string): boolean {
  if (unresolvedModelAdjacent.test(text)) return true;
  for (const m of text.matchAll(unresolvedModelNamed)) {
    if (!modelInfraNouns.has(gostd.goToLower(m[1]!))) return true;
  }
  return false;
}

/** Go: textClasses — the ordered failure-text classification: the first matching row names the cause. */
export const textClasses: readonly { re: RegExp; cause: string; exitOnly: boolean }[] = [
  { re: allowanceText, cause: FailExitModel, exitOnly: false },
  {
    re: new RegExp(
      '(\\b429\\b|rate[^\\n]?limit|too many requests|overload|' +
        '并发[^，。；,.;\\n]{0,6}(过高|过大|过多|超限|超出|超过)|请求(过于|太)?频繁|请求频率|请求过多|并发超额|限流|速率限制|繁忙|负载过高)',
      'iu',
    ),
    cause: FailRateLimited,
    exitOnly: false,
  },
  {
    re: new RegExp(
      '(' +
        'tool\\W{0,3}calls?\\W[^\\n]{0,60}\\b(incomplete|truncated|malformed|unterminated)\\b|' +
        '\\b(incomplete|truncated|malformed|unterminated)\\W{1,3}(json|arguments|tool\\W{0,3}calls?)\\b|' +
        '\\bempty\\W(response|reply|completion)\\b|\\b(0|zero)\\W?(output\\W)?tokens?\\b|' +
        '\\b(upstream|provider|stream|connection)\\W[^\\n]{0,30}\\b(reset|refused|dropped|closed|aborted|ended|interrupted|eof)\\b|' +
        '\\b(upstream|gateway)\\W[^\\n]{0,40}\\btemporarily\\W+unavailable\\b|' +
        '\\bservice\\W+temporarily\\W+unavailable\\b|' +
        '\\bno\\W+available\\W+accounts\\b|' +
        '\\bupstream\\W+model\\W+reported\\W+an\\W+error\\b|' +
        '\\bupstream\\W[^\\n]{0,40}\\bplease\\W+retry\\b)',
      'iu',
    ),
    cause: FailUpstreamTransient,
    exitOnly: true,
  },
  {
    re: new RegExp(
      '(model\\W[^\\n]{0,60}(not found|unknown|unresolved|cannot be resolved|could not be resolved|not resolve|invalid\\b|unavailable|not available|unsupported|does not exist)|(unknown|invalid|unparse?able|unresolved|unsupported|no such) model|no models? (found|available|match))',
      'iu',
    ),
    cause: FailExitModel,
    exitOnly: false,
  },
];

/** Go: ClassifiedBy* — which rule judged a failure's text (polyforge#51), recorded on the failure. */
export const ClassifiedByBuiltin = 'builtin';
export const ClassifiedByAdded = 'added';
export const ClassifiedByFallback = 'fallback';

/**
 * Go: classifyTextWith — the first textClasses cause matching text ("" for none; exited selects the exit-only rows
 * too) and the classification source: the allowance row first, then the added transient list, then the added
 * model list, then the remaining built-in rows. rules null judges the built-in rows only.
 */
export function classifyTextWith(text: string, exited: boolean, rules: driver.TextRules | null): [cause: string, source: string] {
  const row0 = textClasses[0]!;
  if ((exited || !row0.exitOnly) && row0.re.test(text)) return [row0.cause, ClassifiedByBuiltin];
  if (rules !== null) {
    for (const re of rules.transient ?? []) if (re.test(text)) return [FailUpstreamTransient, ClassifiedByAdded];
    for (const re of rules.model ?? []) if (re.test(text)) return [FailExitModel, ClassifiedByAdded];
  }
  for (const c of textClasses.slice(1)) {
    if ((exited || !c.exitOnly) && c.re.test(text)) return [c.cause, ClassifiedByBuiltin];
  }
  return ['', ''];
}

const trimSpace = gostd.trimSpace;

/**
 * Go: classifyWaitFailureWith — maps a wait rejection (not a cancellation) onto a failure cause over the additional
 * rules (null = the built-in rows only): [cause, exitCode, detail, source, errText]. The added rules apply only to
 * an exited process's own text; the driver's own error is judged by the built-in rows alone (Q7).
 */
export function classifyWaitFailureWith(
  err: unknown,
  rules: driver.TextRules | null,
): [cause: string, exitCode: number, detail: string, source: string, errText: string] {
  const ee = asError(err, ExitedError);
  if (ee !== null) {
    const text = trimSpace(ee.lastError);
    let cause = '';
    let source = '';
    if (hostPatterns.test(text)) {
      cause = FailExitHost;
    } else if (ee.turnOK && ee.exitCode === 0 && ee.signal === '') {
      cause = FailEndedWithoutResult;
    } else {
      [cause, source] = classifyTextWith(text, true, rules);
    }
    if (cause === '') {
      if (ee.turnError) [cause, source] = [FailExitModel, ClassifiedByFallback];
      else cause = FailExitOther;
    }
    return [cause, ee.exitCode, ee.message, source, source !== '' ? text : ''];
  }
  const msg = errorText(err);
  if (isHostError(err)) return [FailExitHost, -1, msg, '', ''];
  let [cause, source] = classifyTextWith(msg, false, null);
  let text = '';
  if (cause === '') [cause, source] = [FailExitOther, ''];
  else if (source !== '') text = msg;
  return [cause, -1, msg, source, text];
}

/**
 * classifyExitFacts (G9FIX): the failure cause of a task run's exit facts — the exit path's classification a step's
 * death gets (classifyWaitFailureWith over an ExitedError: the stderr tail's last lines, then the harness's last
 * error texts, each once), over rules (null = the built-in rows only). The station binds it to the task runner.
 */
export function classifyExitFacts(
  f: { exitCode: number; signal: string; stderrTail: string; lastErrors: readonly string[]; turnError: boolean; turnOK: boolean },
  rules: driver.TextRules | null,
): string {
  const parts: string[] = [];
  for (const t of [tailLine(f.stderrTail), ...f.lastErrors]) {
    const v = trimSpace(t);
    if (v !== '' && !parts.includes(v)) parts.push(v);
  }
  const exited = new ExitedError({
    step: 'task', exitCode: f.exitCode, signal: f.signal, lastError: parts.join(' | '), turnError: f.turnError, turnOK: f.turnOK,
  });
  return classifyWaitFailureWith(exited, rules)[0];
}

/**
 * Go: verdictCauseWith — the failure cause a supervisor verdict records: a model_error verdict's turn text gets the
 * exit path's classification (a throttle or transient backs off; an allowance or unresolvable-model text switches
 * as exit_model_class); any other text keeps model_error. Answers also the classification source.
 */
export function verdictCauseWith(v: StepDead, rules: driver.TextRules | null): [cause: string, source: string] {
  const turnError = v.turnError ?? '';
  if (v.cause !== CauseModelError || trimSpace(turnError) === '') return [v.cause, ''];
  const [cause, , , src] = classifyWaitFailureWith(
    new ExitedError({ step: v.step, spawnN: v.spawnN, exitCode: -1, lastError: turnError, turnError: true }),
    rules,
  );
  switch (cause) {
    case FailRateLimited:
    case FailUpstreamTransient:
      return [cause, src];
    case FailExitModel:
      if (src === ClassifiedByAdded) return [FailExitModel, src];
  }
  if (allowanceText.test(turnError) || unresolvedModel(turnError)) return [FailExitModel, ClassifiedByBuiltin];
  if (cause === FailExitModel) return [v.cause, src];
  return [v.cause, ''];
}

/** Go: maxErrorTextRunes — the bound of the raw text a failure record carries. */
export const maxErrorTextRunes = 1000;

/** Go: truncateRunes — s cut to at most n runes (on a rune boundary). */
export function truncateRunes(s: string, n: number): string {
  if (s.length <= n) return s;
  const r = Array.from(s);
  if (r.length <= n) return s;
  return r.slice(0, n).join('');
}

/** Go: `s[:min(len(s), n)]` on a string's UTF-8 bytes: a rune the cut splits leaves one U+FFFD per byte kept. */
function byteCut(s: string, n: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= n) return s;
  let end = n;
  let lead = end;
  while (lead > 0 && (b[lead - 1]! & 0xc0) === 0x80) lead--;
  // lead-1 is the cut rune's first byte when the rune runs past n
  if (lead > 0) {
    const first = b[lead - 1]!;
    const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    if (lead - 1 + size > n) end = lead - 1;
  }
  return b.subarray(0, end).toString('utf8') + '\ufffd'.repeat(n - end);
}

/** Go: (*Driver).textRules — the CURRENT Host-configured additional rules (null when none are bound). */
export function textRules(d: DriverCore): driver.TextRules | null {
  return d.cfg.textRulesFunc ? d.cfg.textRulesFunc() : null;
}

/** The errno codes Go's isHostError matches (ENOSPC, EACCES, EROFS, EDQUOT, EMFILE, ENOMEM, EIO; fs.ErrPermission adds EPERM). */
const hostErrnos = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EMFILE', 'ENOMEM', 'EIO', 'EPERM']);

/** Go: isHostError — whether err is the driver's own host fault (an errno anywhere on its cause chain, or the text). */
export function isHostError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const seen = new Set<unknown>();
  for (let e: unknown = err; e !== null && e !== undefined && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && hostErrnos.has(code)) return true;
    if (typeof e !== 'object') break;
  }
  return hostPatterns.test(errorText(err));
}

// ---------------------------------------------------------------------------
// Thresholds.

/**
 * Go: effectiveThresholdsLocked — the thresholds a dispatch of stepID runs under: the bases raised to any relaxed
 * value execution.json persists, plus the step runtime already spent (T is CUMULATIVE over the step).
 */
export function effectiveThresholdsLocked(d: DriverCore, stepID: string, gran: Granularity): Thresholds {
  const [tool, wall] = stepBases(d, stepID);
  const lim = limits(d);
  const th: Thresholds = {
    silenceMs: silenceFor(lim, gran),
    toolMs: tool,
    stepTimeoutMs: wall,
    slowModelMedianLatencyMs: lim.slowModelMedianLatencyMs,
    slowModelP90LatencyMs: lim.slowModelP90LatencyMs,
  };
  let floor = stepTimeoutFloor(d.workflow.step(stepID));
  const st = stepOf(d.exec, stepID);
  if (st !== null) {
    const sup = st.supervision;
    if (sup) {
      const relaxedTool = Number(sup.relaxed_tool_ms ?? 0);
      const relaxedWall = Number(sup.relaxed_wall_ms ?? 0);
      th.toolMs = Math.max(th.toolMs!, relaxedTool);
      th.stepTimeoutMs = Math.max(th.stepTimeoutMs!, relaxedWall);
      floor = Math.max(floor, relaxedWall);
    }
    th.priorRuntimeMs = Math.max(Number(st.budget_consumed?.wall_ms ?? 0) + (d.unbooked.get(stepID) ?? 0), 0);
  }
  th.stepTimeoutFloorMs = floor;
  return th;
}

// ---------------------------------------------------------------------------
// Facts out.

/** Go: fact — sends one driver fact over the link (nothing without one). */
export function fact(d: DriverCore, f: Fact): void {
  d.cfg.link?.fact(f);
}

function isMetaRun(run: driver.StepRun): run is driver.StepRun & driver.MetaRun {
  return typeof (run as Partial<driver.MetaRun>).meta === 'function';
}

/**
 * Go: announceStart — sends step_started for a freshly spawned dispatch and answers the start instant it announced
 * (null without a link): the stamp declaredPause measures the supervisor's shift against.
 */
export function announceStart(d: DriverCore, sp: driver.StepSpawn, run: driver.StepRun, startedAt: Date): Date | null {
  const link = d.cfg.link;
  if (!link) return null;
  const meta: driver.RunMeta = {
    pid: 0,
    startedAt,
    transcriptPath: '',
    harness: harness.of(sp.harness ?? ''),
    harnessSession: '',
    granularity: GranularityToken,
    resumed: sp.resume ?? false,
  };
  if (isMetaRun(run)) {
    const m = run.meta();
    if (m.harness !== '') meta.harness = m.harness;
    if ((m.granularity as string) !== '') meta.granularity = m.granularity;
    if (m.startedAt !== null) meta.startedAt = m.startedAt;
    meta.pid = m.pid;
    meta.transcriptPath = m.transcriptPath;
    meta.resumed = m.resumed;
    meta.harnessSession = m.harnessSession;
  }
  const th = effectiveThresholdsLocked(d, sp.stepID ?? '', meta.granularity);
  link.fact({
    kind: 'step_started',
    step: sp.stepID ?? '',
    spawnN: sp.spawnN ?? 0,
    model: sp.model ?? '',
    effort: sp.effort ?? '',
    harness: meta.harness,
    pid: meta.pid,
    transcriptPath: meta.transcriptPath,
    ...(meta.startedAt !== null ? { startedAt: meta.startedAt } : {}),
    thresholds: th,
    resumed: meta.resumed,
    harnessSession: meta.harnessSession,
  });
  return meta.startedAt;
}

/**
 * Go: declaredPause — how much of dispatch n's wall (ms) the supervisor declared unobserved (R4): the distance from
 * the start the driver announced to the tracker's start now. Read before step_ended (the monitor drops the tracker).
 */
export function declaredPause(d: DriverCore, n: number, announced: Date | null): number {
  const link = d.cfg.link;
  if (!link || announced === null) return 0;
  const snap = link.tracker(n).snapshot(announced);
  if (!snap.begun) return 0;
  return Math.max(snap.startedAt.getTime() - announced.getTime(), 0);
}

/**
 * Go: announceEnd — sends step_ended; then the dispatch's local dispatch_ended event (dispatchEnded). Every dispatch
 * end passes here once: a result, an ask the owner holds, a failure (cause = its death cause), a cancellation, a lost
 * landing lease.
 */
export async function announceEnd(
  d: DriverCore,
  stepID: string,
  n: number,
  outcome: SuperviseOutcome,
  exitCode: number,
  lastError: string,
  cause = '',
): Promise<void> {
  fact(d, { kind: 'step_ended', step: stepID, spawnN: n, outcome, exitCode, lastError });
  await dispatchEnded(d, stepID, n, outcome, cause, lastError);
}

/** One dispatch's token usage as dispatch_ended carries it; known false = no transcript usage was readable. */
function usageBody(u: UsageSummary | null): Record<string, unknown> {
  if (u === null || !u.known) return { known: false };
  return {
    known: true,
    input: u.input,
    cache_read: u.cacheRead,
    cache_write: u.cacheWrite,
    output: u.output,
    context_peak: u.contextPeak,
    includes_subagents: u.includesSubagents,
  };
}

/**
 * dispatchEnded (polyforge#286 dev.31 FLEET, ARCH-TELEMETRY §2.1): the dispatch's one dispatch_ended event in this
 * station's events log — its step, outcome and cause, the candidate it ran, start, end and wall time, and its token
 * usage summed from its transcripts at the end (cfg.dispatchUsage, the hand-off header's reading; a failed,
 * interrupted or waiting dispatch is summed too). Local only: nothing reports it (the dispatch records of v0.4 will).
 * A usage read that fails is written as unknown; an append failure is a degradation (emit).
 */
export async function dispatchEnded(d: DriverCore, stepID: string, n: number, outcome: string, cause: string, detail: string): Promise<void> {
  const f = d.dispatch !== null && d.dispatch.spawnN === n ? d.dispatch : null;
  if (f !== null) d.dispatch = null;
  if (d.log === null) return;
  let usage: UsageSummary | null = null;
  if (d.cfg.dispatchUsage) {
    try {
      usage = await d.cfg.dispatchUsage(stepID, n);
    } catch (err) {
      process.stderr.write(`driver: ${d.wi.id}: step ${stepID} dispatch ${n} usage unreadable (recorded unknown): ${errorText(err)}\n`);
    }
  }
  const endedAt = now(d);
  const body: Record<string, unknown> = { spawn_n: n, step: stepID, outcome };
  if (cause !== '') body['cause'] = cause;
  if (detail !== '') body['detail'] = detail;
  if (f !== null) {
    if (f.round > 0) body['round'] = f.round;
    body['harness'] = f.harness;
    if (f.model !== '') body['model'] = f.model;
    if (f.effort !== '') body['effort'] = f.effort;
    if (f.candidate !== '') body['candidate'] = f.candidate;
    body['started_at'] = gostd.formatRFC3339NanoUTC(BigInt(f.startedAt.getTime()) * 1_000_000n);
    body['duration_ms'] = Math.max(endedAt.getTime() - f.startedAt.getTime(), 0);
  }
  body['ended_at'] = gostd.formatRFC3339NanoUTC(BigInt(endedAt.getTime()) * 1_000_000n);
  body['usage'] = usageBody(usage);
  await emit(d, 'dispatch_ended', body);
}

// ---------------------------------------------------------------------------
// Dispatch wait: result | exit | verdict, first one wins.

function isFinalLookRun(run: driver.StepRun): run is driver.StepRun & FinalLookRun {
  return typeof (run as Partial<FinalLookRun>).finalLook === 'function';
}

/** A timer that resolves true when it fired, false when signal aborted first. */
async function timer(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(Math.max(ms, 0), undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

/**
 * Go: awaitDispatch — waits for the dispatch's outcome while consuming the supervisor's verdicts behind the fence and
 * watching the capsule's ask record (D2d ask.go): [result, wait error, the verdict that ended the dispatch]. A
 * result that raced a verdict wins. A dispatch whose agent asked the owner is marked awaiting at once and its
 * process kept for the warm window; when that runs out (or the idle process exits by itself) the wait error is an
 * AwaitingOwnerEnd. The loop is also the dispatch's owner-message relay (D2d relay.go).
 */
export async function awaitDispatch(
  d: DriverCore,
  signal: AbortSignal,
  run: driver.StepRun,
  stepID: string,
  n: number,
): Promise<[res: driver.StepResult | null, err: unknown, dead: StepDead | null]> {
  const stopWaitCalls = relayWaitCalls(d, stepID, n);
  const wctl = new AbortController();
  const wsignal = AbortSignal.any([signal, wctl.signal]);
  type WaitOutcome = { res: driver.StepResult | null; err: unknown };
  let waited: WaitOutcome | null = null;
  const waitP: Promise<WaitOutcome> = run.wait(wsignal).then(
    (res) => ({ res, err: null }),
    (err: unknown) => ({ res: null, err }),
  );
  void waitP.then((r) => {
    waited = r;
  });
  const link = d.cfg.link ?? null;
  const pollMs = askPollMs(d);
  let nextTick = Date.now() + pollMs;
  let awaiting: AwaitingOwnerEnd | null = null;
  let warmAt: number | null = null;
  const rl = newRelayState(d, run, stepID, n);
  try {
    const watch = rl.notify();
    const leaveAwaiting = (): void => {
      warmAt = null;
      awaiting = null;
    };
    await relayConfirm(d, rl); // a prompt-carried message whose turn started already
    // cut ends the wait and tears the process down — unless a hand-off landed first: a delivery wins any race (one
    // last look at the ledger: the window between the wait's last collect and the cut must not swallow it)
    const cut = async (): Promise<[driver.StepResult | null, unknown]> => {
      wctl.abort();
      const r = await waitP;
      if (r.res !== null && r.err === null) return [r.res, null];
      let err = r.err;
      if (isFinalLookRun(run)) {
        try {
          const res = await run.finalLook();
          if (res !== null) return [res, null];
        } catch (ferr) {
          err = ferr;
        }
      }
      await run.terminate(teardownBoundMs).catch(() => undefined);
      return [null, err];
    };
    const endWarm = async (): Promise<[driver.StepResult | null, unknown, StepDead | null]> => {
      const [res] = await cut();
      if (res !== null) return [res, null, null];
      return [null, awaiting, null];
    };
    // the wake-ups a pass received; the relay and the verdicts are re-checked first (Go: their notify was pending)
    let relayReady = true;
    let verdictReady = link !== null;
    let watchReady = false;
    let tickReady = false;
    let warmReady = false;
    for (;;) {
      if (waited === null && !relayReady && !verdictReady && !watchReady && !tickReady && !warmReady) {
        const it = new AbortController();
        const wakers: Promise<void>[] = [
          d.relay.notified(it.signal).then((ok) => void (ok && (relayReady = true))),
          timer(nextTick - Date.now(), it.signal).then((ok) => void (ok && (tickReady = true))),
        ];
        if (watch !== null) wakers.push(watch.wait(it.signal).then((ok) => void (ok && (watchReady = true))));
        if (link !== null) wakers.push(link.verdicts.notified(it.signal).then((ok) => void (ok && (verdictReady = true))));
        if (warmAt !== null) wakers.push(timer(warmAt - Date.now(), it.signal).then((ok) => void (ok && (warmReady = true))));
        await Promise.race([waitP, ...wakers]);
        it.abort();
        await Promise.all(wakers);
      }
      if (waited !== null) {
        const r: WaitOutcome = waited;
        // a delivery proof that landed in the same poll window as the result is marked now, or the line would be
        // replayed into the step's next dispatch as a duplicate
        await relayConfirm(d, rl);
        if (awaiting !== null && r.res === null && !signal.aborted) {
          // the process ended by itself while the owner is asked: the question stands, nothing died
          return [null, awaiting, null];
        }
        return [r.res, r.err, null];
      }
      if (relayReady) {
        const req = d.relay.pop();
        if (req === undefined) {
          relayReady = false;
          continue;
        }
        if (!(await relayTake(d, signal, rl, req, awaiting !== null, leaveAwaiting)) && awaiting !== null) {
          // the reply is recorded but the idle process did not take it: the warm window ends now, so the resume
          // delivers it at once
          return await endWarm();
        }
        continue;
      }
      if (watchReady) {
        watchReady = false;
        await relayConfirm(d, rl);
        continue;
      }
      if (tickReady) {
        tickReady = false;
        nextTick = Date.now() + pollMs;
        await relayConfirm(d, rl);
        if (awaiting !== null) {
          const asked: AwaitingOwnerEnd = awaiting;
          if (await autoAnswer(d, asked.ask)) return await endWarm(); // the standing authorization answered
          continue;
        }
        const ask = await openAsk(d, stepID, n);
        if (ask === null) continue;
        awaiting = new AwaitingOwnerEnd(ask, now(d));
        await markAwaitingOwner(d, stepID, n, ask);
        // contract 2 (Q9 ③): a dispatch holding declared resources keeps no warm window; nor does one holding the
        // landing lock (a step inside the lane's interval): the plan pass that parks on the question gives the lock
        // back while a person decides (releaseLeaseForAsk), and a resident process would keep every other work item of
        // the repositories off it for the whole window (polyforge#286 dev.31)
        if (stepDeclaresResources(d, stepID) || (d.leaseHold !== null && inLeaseInterval(d, stepID))) return await endWarm();
        warmAt = Date.now() + askWarmWindowMs(d);
        continue;
      }
      if (warmReady) {
        warmReady = false;
        if (warmAt === null) continue; // the window was left (a message the idle process took)
        return await endWarm();
      }
      if (verdictReady) {
        verdictReady = false;
        for (const v of link!.verdicts.drain()) {
          if (v.kind !== 'step_dead') continue; // a driver_stalled verdict for a driver that is demonstrably running: stale
          const dead = v;
          if (dead.spawnN !== n || dead.step !== stepID) {
            await emit(d, 'verdict_stale', { step: dead.step, spawn_n: dead.spawnN, current_spawn_n: n, cause: dead.cause });
            continue; // the fence: only the current dispatch's verdict counts
          }
          if (awaiting !== null) {
            await emit(d, 'verdict_stale', {
              step: dead.step,
              spawn_n: dead.spawnN,
              current_spawn_n: n,
              cause: dead.cause,
              note: 'awaiting owner',
            });
            continue; // nothing is judged while the owner is asked
          }
          const [res, werr] = await cut();
          if (res !== null) return [res, null, null];
          return [null, werr, dead];
        }
      }
    }
  } finally {
    setLive(d, '', 0);
    wctl.abort();
    await stopWaitCalls();
  }
}

/**
 * Go: takeStalled — drains the verdict queue between dispatches: a driver_stalled verdict ends the loop (the
 * recovery engine relaunches); stale step verdicts are discarded.
 */
export async function takeStalled(d: DriverCore): Promise<DriverStalled | null> {
  const link = d.cfg.link;
  if (!link) return null;
  let stalled: DriverStalled | null = null;
  for (const v of link.verdicts.drain()) {
    if (v.kind === 'driver_stalled') stalled = v;
    else await emit(d, 'verdict_stale', { step: v.step, spawn_n: v.spawnN, cause: v.cause, note: 'no dispatch in flight' });
  }
  return stalled;
}

// ---------------------------------------------------------------------------
// Wait calls: counted and surfaced, never judged.

/** Go: EvWaitCall — one wait call of a dispatch (news only: no rule reads it, nothing is killed for it). */
export const EvWaitCall = 'wait_call';

/**
 * Go: relayWaitCalls — records one wait_call event per wait call dispatch n's tracker folds, while the dispatch runs.
 * The returned stop ends the relay, folds the wait-form calls still running and takes what is left, so each call is
 * recorded exactly once. Without a link nothing is relayed.
 */
export function relayWaitCalls(d: DriverCore, stepID: string, n: number): () => Promise<void> {
  const link = d.cfg.link;
  if (!link) return async () => undefined;
  const tr = link.tracker(n);
  const record = async (): Promise<void> => {
    for (const w of tr.takeWaitCalls()) {
      await emit(d, EvWaitCall, {
        step: stepID,
        spawn_n: n,
        form: w.form,
        seconds: w.seconds,
        argv: w.argv,
        tool_call_id: w.toolCallId,
        at: gostd.formatRFC3339NanoUTC(BigInt(w.at.getTime()) * 1_000_000n),
        wait_calls: w.waitCalls,
        wait_seconds: w.waitSeconds,
      });
    }
  };
  const quit = new AbortController();
  const loop = (async (): Promise<void> => {
    while (await tr.waitCallNotified(quit.signal)) {
      if (quit.signal.aborted) return;
      await record();
    }
  })();
  return async () => {
    quit.abort();
    await loop;
    tr.finishOpenWaitCalls();
    await record();
  };
}

// ---------------------------------------------------------------------------
// Failure path.

/** Go: addUnbookedUntil — adds one finished dispatch's wall time (ms), measured from since to until. */
export function addUnbookedUntil(d: DriverCore, stepID: string, since: Date, until: Date): void {
  const ms = Math.max(until.getTime() - since.getTime(), 0);
  d.unbooked.set(stepID, (d.unbooked.get(stepID) ?? 0) + ms);
}

/** Go: takeUnbooked — returns and clears the step's pending wall time (ms). */
export function takeUnbooked(d: DriverCore, stepID: string): number {
  const ms = d.unbooked.get(stepID) ?? 0;
  d.unbooked.delete(stepID);
  return ms;
}

/**
 * Go: failDispatch — records one failed dispatch: the step_ended fact, the step_failed write that applies the
 * death-cause table, then the backoff the decision imposed. Resolves true when run() must stop (the decision parked
 * the workflow); rejects when the write failed or the signal ended the backoff (run() rejects with it).
 */
export async function failDispatch(
  d: DriverCore,
  signal: AbortSignal,
  stepID: string,
  n: number,
  since: Date,
  until: Date,
  cause: string,
  exitCode: number,
  detail: string,
  dead: StepDead | null,
  classifiedBy: string,
  failureText: string,
): Promise<boolean> {
  addUnbookedUntil(d, stepID, since, until);
  const f: StepFailure = {
    cause,
    detail,
    exitCode,
    wallMs: takeUnbooked(d, stepID),
    classifiedBy,
    errorText: truncateRunes(failureText, maxErrorTextRunes),
  };
  // the tree hash is read BEFORE the transition takes the driver's lock; a hash error records none
  try {
    f.treeHash = await treeHashSeams.fn(d.wi.capsuleDir);
  } catch (herr) {
    process.stderr.write(`driver: ${d.wi.id}: step ${stepID} tree hash unavailable (recording none): ${errorText(herr)}\n`);
  }
  await announceEnd(d, stepID, n, OutcomeExitedWithoutResult, exitCode, byteCut(detail, 500), cause);
  try {
    await transition(d, { kind: TransStepFailed, stepID, spawnN: n, failure: f });
  } catch (err) {
    throw new WrappedError(`driver: step ${stepID} dispatch ${n} failure record failed: `, err);
  }
  if (dead !== null) {
    // the verdict record, after the failure write: a reader that observes step_dead also observes the step_failed
    await emit(d, 'step_dead', { step: stepID, spawn_n: n, cause: dead.cause, evidence: dead.evidence });
  }
  const stop = d.exec.workflow_status === StatusBlocked;
  if (!stop) {
    const backoff = f.backoffMs ?? 0;
    await waitRetry(d, signal, stepID, f.cause ?? '', backoff);
    if (signal.aborted && backoff > 0) {
      throw new WrappedError(`driver: step ${stepID} retry backoff (${f.cause ?? ''}) interrupted: `, signal.reason);
    }
  }
  return stop;
}

/**
 * Go: waitRetry — waits a decided backoff before the step's next dispatch, declared to the supervisor first
 * (step_retry_wait) so the wait does not run its stall clock. Cut short by signal.
 */
export async function waitRetry(d: DriverCore, signal: AbortSignal, stepID: string, cause: string, waitMs: number): Promise<void> {
  if (waitMs <= 0) return;
  fact(d, { kind: 'step_retry_wait', step: stepID, cause, until: new Date(now(d).getTime() + waitMs) });
  await sleep(d, signal, waitMs);
}

/**
 * Go: awaitOwedRetry — serves what is left of a backoff the attempts ledger still owes the current step (retryOwed)
 * before this run's first dispatch. Rejects when the signal ends the wait.
 */
export async function awaitOwedRetry(d: DriverCore, signal: AbortSignal): Promise<void> {
  const [waitMs, cause] = retryOwed(d.exec, now(d));
  const stepID = d.exec.current_step ?? '';
  if (waitMs <= 0) return;
  await emit(d, 'retry_wait', { step: stepID, cause, wait_ms: Math.trunc(waitMs), resumed: true });
  await waitRetry(d, signal, stepID, cause, waitMs);
  if (signal.aborted) throw new WrappedError(`driver: step ${stepID} retry backoff (${cause}) interrupted: `, signal.reason);
}

/** Go: (*Driver).sleep — waits ms (cfg.sleep when set, else the real timer), cut short by signal. */
export async function sleep(d: DriverCore, signal: AbortSignal, ms: number): Promise<void> {
  if (ms <= 0) return;
  if (d.cfg.sleep) {
    await d.cfg.sleep(signal, ms);
    return;
  }
  await sleepSeams.timerSleep(signal, ms);
}

/**
 * Go: timerSleep — the real wait behind sleep: a timer cut short by signal. A test seam (Go's TestMain makes it a
 * no-op), so no test that leaves cfg.sleep unset waits a real retry backoff.
 */
export const sleepSeams: { timerSleep: (signal: AbortSignal, ms: number) => Promise<void> } = {
  timerSleep: async (signal, ms) => {
    await timer(ms, signal);
  },
};
