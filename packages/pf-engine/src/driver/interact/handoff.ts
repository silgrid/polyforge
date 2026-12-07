// Go: internal/polyforge/driver/handoff.go — the driver's reaction to a step's hand-off (workflow contract 4,
// design #483 §7) and the daemon's opening and event sections of artifacts/handoff.md (polyforge#286 dev.29 D2d).
//
// A dispatch ends with one `pf step handoff`; the call ledger's record of the dispatch's accepted hand-off is the
// one result the driver reacts to: done makes the round's pending hub writes (a failure parks write_failed), every
// other status drops them; then the transition that moves the lane (handoffShape shapes the hand-off into the
// result the transitions route). The daemon never reads the hand-off's body or the owner's words.
//
// Not here: ledgerHandoff and renderStepOrderLines (D2b, driver/prompt); stepBlockedPrefix, stepBlockedEvidence,
// stepBlockedReason and rewindBudgetSpent (D2a, driver/state).

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule, gostd, workflow } from '@polyforge/pf-core';
import { GoRawJSON, go, marshal } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { drop, execute, type Sink } from '../../pendingwrites/index.ts';
import type { driver } from '../../seams/index.ts';
import {
  StatusBlocked,
  StatusCancel,
  StatusDone,
  StatusFail,
  StatusFixup,
  isPass,
  readAcceptedReds,
  StatusRewind,
  StatusWaive,
  appendHandoff,
  handoffPath,
  labelsOf,
  sprintf,
  type Handoff,
  type Labels,
} from '../../stepcall/index.ts';
import { git } from '../../taskrepo/index.ts';
import { currentSpawnN, readWorkItemDoc, snapshot, stepRound, takeUnbooked } from '../loop/index.ts';
import { renderStepOrderLines } from '../prompt/index.ts';
import {
  IntentCancel,
  IntentRetry,
  IntentRewind,
  IntentWaive,
  OutcomeCompleted,
  OutcomeGateFailed,
  OutcomeIncomplete,
  OutcomeIntent,
  TransBlocked,
  TransStepResult,
  agentRewindCount,
  cleanupParkFailedDispatch,
  cleanupParkKeptHandoff,
  cleanupParkNone,
  cleanupParkOpenAsk,
  emit,
  isTerminalStatus,
  stepBlockedEvidence,
  stepBlockedPrefix,
  maxUncountedRewinds,
  ownerRewindCount,
  stamp,
  stepOf,
  transition,
  uncountedRewindCount,
  type CleanupParkFlavor,
  type DriverCore,
  type Workflow,
} from '../state/index.ts';
import { WrappedError } from '@polyforge/pf-core/errors';
import { errText } from './internal.ts';
import { markLeaseReentry } from './landing.ts';
import { ownerMessageAt } from './ownermsg.ts';

/** The hand-off a routed result carries (D3a's stepcall.Handoff; Go's zero Handoff when none). */
function handoffOf(res: driver.StepResult): Handoff {
  return res.handoff ?? { status: '' };
}

/**
 * BlockerKindWriteFailed is the blocked kind of a pending hub write the daemon could not make when its step round
 * handed off done: the writes not made stay pending on the ledger and the resume replays them before the next step.
 */
export const BlockerKindWriteFailed = 'write_failed';

/** writeFailedPrefix opens the blocked reason of a write_failed park. */
export const writeFailedPrefix = 'write failed: ';

/** Go: WriteFailedBlocked — whether a blocked reason is a write_failed park. */
export function writeFailedBlocked(reason: string): boolean {
  return reason.startsWith(writeFailedPrefix);
}

/** WriteFailedRequiredAction is what releases a write_failed park. */
export const WriteFailedRequiredAction =
  "fix the cause (aihub's refusal, or its reachability), then resume the work item (`pf resume <wi>`): the daemon makes the writes not made yet before the next step, or cancel it";

/**
 * BlockerKindCleanupFailed is the blocked kind of a step-end process cleanup that could not prove the step's
 * processes gone (polyforge#200 Q5 B): the kept hand-off stays on the call ledger and the resume re-runs the sweep
 * before settling it.
 */
export const BlockerKindCleanupFailed = 'cleanup_failed';

/** cleanupFailedPrefix opens the blocked reason of a cleanup_failed park. */
export const cleanupFailedPrefix = 'cleanup failed: ';

/** CleanupFailedRequiredAction is what releases a cleanup_failed park — shared by its flavors. */
export const CleanupFailedRequiredAction =
  "clear the leftover processes the reason lists (they carry this work item's PF_WI_ID), then resume the work item (`pf resume <wi>`): the daemon re-runs the step-end sweep first and continues the way the reason says — or cancel it";

/** Go: CleanupFailedBlocked — whether a blocked reason is a cleanup_failed park. */
export function cleanupFailedBlocked(reason: string): boolean {
  return reason.startsWith(cleanupFailedPrefix);
}

/**
 * Go: cleanupParkFlavorOf — the flavor read back out of a cleanup_failed park's blocked reason (its own
 * continuation sentence); cleanupParkNone when none matches.
 */
export function cleanupParkFlavorOf(reason: string): CleanupParkFlavor {
  if (reason.includes('open ask to the owner stands')) return cleanupParkOpenAsk;
  if (reason.includes('failure was recorded')) return cleanupParkFailedDispatch;
  if (reason.includes('accepted hand-off stays')) return cleanupParkKeptHandoff;
  return cleanupParkNone;
}

/** Go: cleanupFailedReason — the blocked reason of a step-end cleanup that failed, flavored by its path. */
export function cleanupFailedReason(step: string, err: unknown, flavor: CleanupParkFlavor): string {
  let what = '';
  switch (flavor) {
    case cleanupParkKeptHandoff:
      what =
        "the step's accepted hand-off stays on the call ledger, nothing was written as its outcome and no successor ran; the resume settles the kept hand-off without re-running the step";
      break;
    case cleanupParkFailedDispatch:
      what = "the dispatch's failure was recorded and its retry ladder stands; no retry ran; the resume retries the step";
      break;
    case cleanupParkOpenAsk:
      what = "the dispatch's open ask to the owner stands; the resume re-enters it with the owner's answer";
      break;
  }
  return (
    cleanupFailedPrefix +
    `step ${step} ended and its process cleanup could not prove the step's processes gone — ${errText(err)}; ${what}: ${CleanupFailedRequiredAction}`
  );
}

/** BlockerKindStepBlocked is the blocked kind of a step's own `blocked` hand-off. */
export const BlockerKindStepBlocked = 'incomplete';

/** StepBlockedRequiredAction is what releases a step's own park. */
export const StepBlockedRequiredAction =
  "read the step's section of artifacts/handoff.md and act on what it needs: a message to the work item wakes the step";

/** Go: StepBlocked — whether a blocked reason is a step's own park. */
export function stepBlocked(reason: string): boolean {
  return reason.startsWith(stepBlockedPrefix);
}

/** Go: StepBlockedParts — a step park's blocked reason split into the hand-off's reason and its evidence. */
export function stepBlockedParts(reason: string): [why: string, evidence: string] {
  const rest = reason.startsWith(stepBlockedPrefix) ? reason.slice(stepBlockedPrefix.length) : reason;
  const i = rest.lastIndexOf(stepBlockedEvidence);
  if (i >= 0) return [rest.slice(0, i), rest.slice(i + stepBlockedEvidence.length)];
  return [rest, ''];
}

/**
 * Go: handoffShape — shapes res.handoff into the result the transitions route (in place): done and fixup → completed
 * (the transition reads the status to run or skip a fixup_only successor); fail →
 * gate_failed; blocked → incomplete (its reason as the blocker, unless res carries one); cancel → the cancel intent;
 * waive → gate_failed with the waive intent; rewind → the rewind intent, or the retry intent naming the step itself.
 */
export function handoffShape(res: driver.StepResult): void {
  const h = handoffOf(res);
  let reason = gostd.trimSpace(h.reason ?? '');
  const where = `artifacts/handoff.md, the section of step ${res.stepID}'s call ${res.handoffCall}`;
  if (reason === '') reason = 'see ' + where;
  res.intent = null;
  const failOutput = (): void => {
    res.output = new GoRawJSON(marshal(go.map(go.string), { verdict: 'fail', fail_reason: reason }));
  };
  const perOwner = h.per_owner ?? '';
  switch (h.status) {
    case StatusDone:
    case StatusFixup:
      res.outcome = OutcomeCompleted;
      break;
    case StatusFail:
      res.outcome = OutcomeGateFailed;
      failOutput();
      break;
    case StatusBlocked:
      res.outcome = OutcomeIncomplete;
      if (res.blocker === null || res.blocker === undefined) {
        res.blocker = { reason, evidence: where, required_action: StepBlockedRequiredAction };
      }
      break;
    case StatusCancel:
      res.outcome = OutcomeIntent;
      res.intent = { kind: IntentCancel, replyAt: perOwner, to: '', reason };
      break;
    case StatusWaive:
      res.outcome = OutcomeGateFailed;
      res.intent = { kind: IntentWaive, replyAt: perOwner, to: '', reason };
      failOutput();
      break;
    case StatusRewind:
      res.outcome = OutcomeIntent;
      if ((h.to ?? '') === res.stepID) res.intent = { kind: IntentRetry, replyAt: perOwner, to: '', reason };
      else res.intent = { kind: IntentRewind, replyAt: perOwner, to: h.to ?? '', reason };
      break;
  }
}

/**
 * The owner message an earlier step's release of reds rests on (the station checked, when it accepted a hand-off
 * citing it, that the reds are the released ones); null when no release cites it or the record lacks it.
 */
async function releasedMessageAt(d: DriverCore, at: string): Promise<capsule.AskLine | null> {
  const releases = await readAcceptedReds(d.wi.capsuleDir);
  if (!releases.some(r => r.per_owner === at)) return null;
  const line = (await capsule.readAsks(d.wi.capsuleDir)).find(l =>
    (l.kind === capsule.AskKindMessage || l.kind === capsule.AskKindReply) && l.at === at);
  return line ? { ...line } : null;
}

/**
 * Go: settleHandoff — reacts to one accepted hand-off of dispatch n: the round's pending writes made (done) or
 * dropped (any other status), crash point `driver.writes:<step>`, the step_result transition, crash point
 * `driver.settled:<step>`, then the event sections. Resolves Go's stop (true = Run returns); a rejection is Go's
 * (true, err): the signal's abort, a failed drop, a failed transition.
 */
export async function settleHandoff(
  d: DriverCore,
  signal: AbortSignal,
  stepID: string,
  n: number,
  res: driver.StepResult,
): Promise<boolean> {
  handoffShape(res);
  const h = handoffOf(res);
  let msg: capsule.AskLine | null = null;
  if (res.intent !== null) {
    msg = await ownerMessageAt(d, stepID, res.intent.replyAt);
    if (msg === null && (h.accepted_from ?? '') !== '') msg = await releasedMessageAt(d, res.intent.replyAt);
    if (msg === null) {
      const reason = `step ${stepID} handed off ${h.status} citing the owner message ${res.intent.replyAt}, which the record no longer holds for its round (runtime-state/asks.jsonl): send the step your word again, or resume or cancel the work item`;
      return await blockHandoff(d, stepID, n, reason);
    }
  }
  const round = stepRound(d, stepID);
  if (isPass(h.status)) {
    try {
      await execute(signal, d.wi.capsuleDir, stepID, round, (d.cfg.hubWrites ?? null) as Sink | null);
    } catch (werr) {
      if (signal.aborted) throw signal.reason;
      const reason =
        writeFailedPrefix +
        `step ${stepID} handed off ${h.status} and the daemon could not make its pending hub writes — ${errText(werr)}; the writes not made stay pending on the call ledger: ${WriteFailedRequiredAction}`;
      await blockHandoff(d, stepID, n, reason);
      await emit(d, 'blocked', { step: stepID, reason, kind: BlockerKindWriteFailed, report: false });
      return true;
    }
  } else {
    let dropped: string[];
    try {
      dropped = await drop(d.wi.capsuleDir, stepID, round, 'the step round handed off ' + h.status);
    } catch (derr) {
      throw new WrappedError(`driver: step ${stepID}: the pending writes of round ${round} could not be dropped: `, derr);
    }
    if (dropped.length > 0) await emit(d, 'writes_dropped', { step: stepID, round, status: h.status, ops: dropped });
  }
  crashAt('driver.writes:' + stepID);
  const before = snapshot(d);
  try {
    await transition(d, {
      kind: TransStepResult,
      stepID,
      result: res,
      spawnN: n,
      wallMs: takeUnbooked(d, stepID),
      ownerMessage: msg,
    });
  } catch (err) {
    throw new WrappedError(`driver: step ${stepID} hand-off transition failed: `, err);
  }
  crashAt('driver.settled:' + stepID);
  await handoffEvents(d, stepID, res, before, snapshot(d));
  return res.outcome === OutcomeIncomplete;
}

/**
 * Go: stepEndedSweep — runs cfg.stepEnded after a dispatch's process is gone, before its result or failure is
 * written; nothing when none is bound or the signal ended. A rejection is the caller's to park (parkCleanupFailed).
 */
export async function stepEndedSweep(d: DriverCore, signal: AbortSignal): Promise<void> {
  if (!d.cfg.stepEnded || signal.aborted) return;
  await d.cfg.stepEnded(signal);
}

/**
 * Go: parkCleanupFailed — parks the work item blocked, kind cleanup_failed, with the reason of the caller's path.
 * Resolves true (stop); rejects when the park could not be written.
 */
export async function parkCleanupFailed(d: DriverCore, stepID: string, serr: unknown, flavor: CleanupParkFlavor): Promise<boolean> {
  const reason = cleanupFailedReason(stepID, serr, flavor);
  await blockHandoff(d, stepID, currentSpawnN(d), reason);
  await emit(d, 'blocked', { step: stepID, reason, kind: BlockerKindCleanupFailed, report: false });
  return true;
}

/**
 * Go: blockHandoff — parks the work item blocked on the driver's own authority with the hand-off's dispatch kept
 * (the resume settles the same hand-off again), then marks the landing re-entry. Resolves true; rejects when the
 * park could not be written.
 */
export async function blockHandoff(d: DriverCore, stepID: string, n: number, reason: string): Promise<boolean> {
  try {
    await transition(d, { kind: TransBlocked, stepID, reason, spawnN: n });
  } catch (err) {
    throw new WrappedError(`driver: step ${stepID} hand-off park failed: `, err);
  }
  // a blocked workflow re-enters the landing interval at its enter step when the owner's resume unblocks it (Q8)
  await markLeaseReentry(d);
  return true;
}

/** Go: (*Driver).labels — the stamp labels of the live agent language now (cfg.language; null = the default). */
export function labels(d: DriverCore): Labels {
  return labelsOf(d.cfg.language ? d.cfg.language() : '');
}

/**
 * Go: writeHandoffOpening — the hand-off document's opening, once (an existing document is left as it is). A
 * failure is reported on stderr and never stops the lane: never rejects.
 */
export async function writeHandoffOpening(d: DriverCore): Promise<void> {
  const path = handoffPath(d.wi.capsuleDir);
  try {
    await stat(path);
    return;
  } catch (e) {
    // Go: only os.ErrNotExist writes the opening; any other stat failure leaves the document alone
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const l = labels(d);
  const doc: capsule.WorkItemDoc = await readWorkItemDoc(d.wi.capsuleDir).catch(() => ({}));
  const ref = doc.slug ? doc.slug : d.wi.id;
  let b = '';
  b += `# ${ref} · ${l.doc}\n\n`;
  b += `<!-- ${l.openingNote} -->\n\n`;
  b += `| ${l.item} | ${l.value} |\n|---|---|\n`;
  const cell = (k: string, v: string): void => {
    if (v === '') v = '—';
    b += `| ${k} | ${v.replaceAll('|', '\\|').replaceAll('\n', ' ')} |\n`;
  };
  cell(l.workItem, `${ref} (\`${d.wi.id}\`)`);
  cell(l.project, doc.project ?? '');
  cell(l.lane, d.workflow.name);
  cell(l.goal, doc.goal ?? '');
  b += `\n## ${l.acceptance}\n\n`;
  const acc = workflow.acceptanceSection(doc.content ?? '');
  if (acc.found && gostd.trimSpace(acc.text) !== '') {
    b += acc.text + '\n';
  } else {
    b += l.noAcceptance + '\n';
  }
  b += `\n## ${l.stepOrder}\n\n`;
  b += renderStepOrderLines(stepOrderLines(d.workflow), l);
  b += '\n' + sprintf(l.maxRewinds, d.workflow.maxRewinds) + '\n';
  try {
    await appendHandoff(d.wi.capsuleDir, b);
  } catch (err) {
    process.stderr.write(`driver: ${d.wi.id}: the hand-off document's opening could not be written: ${errText(err)}\n`);
  }
}

/**
 * Go: stepOrderLines — the workflow's step order as structured lines, in declaration order, with the last-agent-step
 * note computed on the workflow as it stands.
 */
export function stepOrderLines(wf: Workflow): driver.StepOrderLine[] {
  const out: driver.StepOrderLine[] = [];
  for (const s of wf.steps) {
    const line: driver.StepOrderLine = {
      id: s.id,
      gate: s.gate ?? false,
      onFail: s.onFail ? s.onFail.target : '',
      waivable: s.waivable ?? false,
      skipped: s.skipped ?? false,
      last: false,
    };
    if (!line.skipped) line.last = wf.lastAgentStep(s.id);
    out.push(line);
  }
  return out;
}

/** Go: appendHandoffEvent — one daemon event section appended to the hand-off document; never rejects. */
export async function appendHandoffEvent(d: DriverCore, l: Labels, title: string, lines: readonly string[]): Promise<void> {
  let b = `\n---\n\n## ${l.event} · ${title} · ${stamp(d)}\n\n<!-- ${l.eventNote} -->\n\n`;
  for (const line of lines) b += '- ' + line + '\n';
  try {
    await appendHandoff(d.wi.capsuleDir, b);
  } catch (err) {
    process.stderr.write(`driver: ${d.wi.id}: the hand-off event ${title} could not be appended: ${errText(err)}\n`);
  }
}

/**
 * Go: handoffEvents — the event sections a settled hand-off calls for, read off the record before and after its
 * transition (a close when the work item ended or was cancelled, a rewind when the lane moved back); never rejects.
 */
export async function handoffEvents(
  d: DriverCore,
  stepID: string,
  res: driver.StepResult,
  before: capsule.Execution,
  after: capsule.Execution,
): Promise<void> {
  const l = labels(d);
  const h = handoffOf(res);
  const perOwner = h.per_owner ?? '';
  let trigger = sprintf(l.triggerText, stepID, roundOf(before, stepID), h.status, res.handoffCall);
  if (perOwner !== '') trigger += sprintf(l.triggerPerOwner, perOwner);
  let reason = gostd.trimSpace(h.reason ?? '');
  if (reason === '') reason = l.reasonSeeBody;
  const rewindsBefore = before.rewind_stats?.rewinds ?? null;
  const rewindsAfter = after.rewind_stats?.rewinds ?? null;
  const ownRetry = h.status === StatusRewind && (h.to ?? '') === stepID;
  if (isTerminalStatus(after.workflow_status) && !isTerminalStatus(before.workflow_status)) {
    await appendHandoffEvent(d, l, l.close, [
      sprintf(l.trigger, trigger),
      sprintf(l.eventReason, reason),
      sprintf(l.resultEnded, after.workflow_status ?? ''),
    ]);
  } else if (after.cancel_requested && !before.cancel_requested) {
    await appendHandoffEvent(d, l, l.close, [sprintf(l.trigger, trigger), sprintf(l.eventReason, reason), l.resultCanceled]);
  } else if ((rewindsAfter?.length ?? 0) > (rewindsBefore?.length ?? 0) || ownRetry) {
    const target = ownRetry ? stepID : (after.current_step ?? '');
    const redo: string[] = [];
    const ti = d.workflow.indexOf(target) ?? 0;
    const si = d.workflow.indexOf(stepID) ?? 0;
    for (let i = ti; i <= si && i < d.workflow.steps.length; i++) redo.push('`' + d.workflow.steps[i]!.id + '`');
    let count = sprintf(l.rewinds, agentRewindCount(rewindsAfter), d.workflow.maxRewinds);
    const own = ownerRewindCount(rewindsAfter);
    if (own > 0) count += sprintf(l.ownerRewinds, own);
    const un = uncountedRewindCount(rewindsAfter);
    if (un > 0) count += sprintf(l.uncountedRewinds, un, maxUncountedRewinds(d.workflow));
    if (perOwner !== '' || h.status === StatusRewind) count += l.perOwnerUncounted;
    await appendHandoffEvent(d, l, l.rewind, [
      sprintf(l.trigger, trigger),
      sprintf(l.eventReason, reason),
      sprintf(l.redo, redo.join(' → ')),
      count,
      l.howToRead,
    ]);
  }
}

/** Go: writeCompletionEvent — the close event of a lane whose every step is done; never rejects. */
export async function writeCompletionEvent(d: DriverCore): Promise<void> {
  const l = labels(d);
  await appendHandoffEvent(d, l, l.close, [l.resultCompleted]);
}

/** Go: roundOf — step's round on ex (0 when none). */
export function roundOf(ex: capsule.Execution | null, step: string): number {
  if (ex === null) return 0;
  const st = stepOf(ex, step);
  return st === null ? 0 : Number(st.round ?? 0);
}

/** Go: (*Driver).repoHeads — the claim's task repos' HEADs (repo → commit; null when none or none reads). */
export async function repoHeads(d: DriverCore): Promise<Map<string, string> | null> {
  const repos = d.claimRepos ?? [];
  if (repos.length === 0 || d.wi.capsuleDir === '') return null;
  const out = new Map<string, string>();
  for (const name of repos) {
    try {
      const sha = (await git(join(d.wi.capsuleDir, capsule.DirRepos, name), 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')).trim();
      if (sha !== '') out.set(name, sha);
    } catch {
      // Go: an unreadable HEAD is left out
    }
  }
  return out.size === 0 ? null : out;
}
