// stephandoff.ts — `pf step handoff` (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stephandoff.go). The
// dispatch ends with one status and a body; the station checks the call's shape on the spot — the refusal is the
// step's to fix, and nothing is written — then stamps the section's header from its own records and appends the
// section to artifacts/handoff.md, and the call's result line records the accepted hand-off: the ledger, not the
// document, is the station's record of it.
//
// What the station does NOT do: judge the body (its shape only: the template sections, the re-entry section, the
// length), or read the owner's words — --per-owner is checked for existence in the record (an owner message to this
// step in this round, by its stamp) and copied verbatim. Reacting to the status is the driver's.

import { realpath, readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import * as capsule from '../capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, decode, go, marshal, type GoType } from '../../../contract/index.ts';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import * as taskrepo from '../taskrepo/index.ts';
import { premisesDue, type StepSpec } from '@polyforge/pf-engine/driver/state';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerJSON } from '../../../../apps/station/src/routes/index.ts';
import { decodeArgs } from './args.ts';
import { stepRound, type StepCall } from './stepcall.ts';
import type { StepHubContext } from './types.ts';

/** Go fmt's %q. */
const q = gostd.goQuote;

/** Go handoffVerb: checks, stamps and appends one hand-off. */
export async function handoffVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = decodeArgs(stepcall.HandoffArgs, raw);
  const status = a.status ?? '';
  const body = a.body ?? '';
  const to = a.to ?? '';
  const perOwnerAt = a.per_owner ?? '';
  const reason = a.reason ?? '';
  const park = a.park ?? '';
  const j = sc.j;
  let lines: stepcall.Line[];
  try {
    lines = await stepcall.read(j.capsuleDir);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'handoff: ' + (e as Error).message);
  }
  const refuse = (why: string) => answerError(ERROR_CODES.ErrDaemonBadInput, 'handoff refused: ' + why);
  const prev = stepcall.handoffOf(lines, j.step, j.attempt);
  if (prev !== null) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      `handoff refused: this dispatch (step ${j.step}, spawn ${j.attempt}) already handed off ${prev.handoff?.status ?? ''} (call ${prev.call ?? 0}) — a dispatch hands off once: end your turn`,
    );
  }
  if (!stepcall.isStatus(status)) return refuse(`--status ${q(status)} is none of ${stepcall.Statuses.join(', ')}`);
  if (/[\r\n]/.test(reason)) return refuse('--reason is one line');
  if (park !== '' && status !== stepcall.StatusBlocked) return refuse('--park belongs to blocked only');
  if (park !== '' && !stepcall.isStepParkKind(park)) return refuse(`--park ${q(park)} is none of ${stepcall.StepParkKinds.join(', ')}`);
  if (status === stepcall.StatusRewind && gostd.trimSpace(to) === '') {
    return refuse("rewind needs --to <step> (the step to run again; this step's own id re-runs it)");
  }
  if (status !== stepcall.StatusRewind && to !== '') return refuse('--to belongs to rewind only');
  if (stepcall.needsOwner(status) && gostd.trimSpace(perOwnerAt) === '') {
    return refuse(`${status} carries out the owner's word: --per-owner <at> names the owner message it rests on (its stamp in runtime-state/asks.jsonl)`);
  }
  if (status !== stepcall.StatusDone && status !== stepcall.StatusBlocked && (await sc.deps.driver.laneGraph(j.capsuleDir))?.isWrap(j.step)) {
    return refuse(`${status} is not the wrap step's: the work item is wrapping up and nothing sends work back from it — hand off done, or blocked when it cannot finish`);
  }
  if (status !== stepcall.StatusBlocked && status !== stepcall.StatusCancel) {
    const [why, readable] = await laneRefusal(sc, status, to, perOwnerAt, lines);
    if (!readable) {
      return answerError(ERROR_CODES.ErrDaemonInternal, "handoff: the capsule's lane snapshot is unreadable, so " + status + ' cannot be checked');
    }
    if (why !== '') return refuse(why);
  }
  const st = sc.stepRecord();
  let asks: capsule.AskLine[];
  try {
    asks = await capsule.readAsks(j.capsuleDir);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'handoff: ' + (e as Error).message);
  }
  const owner = sc.deps.driver.ownerMessagesOfRound(asks, j.step, st);
  const released = await releasedReds(j.capsuleDir, status, perOwnerAt, a.accepts ?? null);
  if (typeof released === 'string') return refuse(released);
  let perOwner: capsule.AskLine | null = null;
  let acceptedFrom = '';
  if (perOwnerAt !== '') {
    for (const m of owner) if ((m.at ?? '') === perOwnerAt) perOwner = m;
    if (perOwner === null && released !== null) {
      // another step's release stands for this one only over the very reds the owner saw then
      let earlier: stepcall.AcceptedReds | undefined;
      try {
        earlier = (await stepcall.readAcceptedReds(j.capsuleDir)).filter(r => r.per_owner === perOwnerAt).at(-1);
      } catch (e) {
        return answerError(ERROR_CODES.ErrDaemonInternal, 'handoff: ' + stepcall.AcceptedRedsFile + ': ' + (e as Error).message);
      }
      if (earlier !== undefined) {
        const { added, gone } = stepcall.redsDiff(earlier.reds, released.reds);
        if (added.length > 0 || gone.length > 0) {
          return refuse(
            `the reds are not the ones the owner released at ${perOwnerAt} (step ${earlier.step})` +
              (added.length > 0 ? `; not released: ${added.map(stepcall.redText).join(', ')}` : '') +
              (gone.length > 0 ? `; released but no longer red: ${gone.map(stepcall.redText).join(', ')}` : '') +
              ' — hand off blocked --park approval naming the reds and ask again',
          );
        }
        perOwner = asks.find(m => m.kind === capsule.AskKindMessage && (m.at ?? '') === perOwnerAt) ?? null;
        acceptedFrom = earlier.step;
      }
    }
    if (perOwner === null) {
      return refuse(
        `--per-owner ${perOwnerAt} names no owner message to step ${j.step} in its current round (runtime-state/asks.jsonl: the reply and message lines of this step since the round opened)` +
          (released !== null ? ', nor an earlier release of these reds (--accepts)' : ''),
      );
    }
  }
  const lang = await capsule.dispatchLanguage(j.capsuleDir, j.step, j.attempt);
  const bodyErr = stepcall.checkBody(body, stepcall.stepHandoffs(lines, j.step).length > 0, lang);
  if (bodyErr !== null) return refuse(bodyErr.message);
  let evidence: string[] | null;
  try {
    evidence = await evidencePaths(j.capsuleDir, a.evidence ?? null);
  } catch (e) {
    return refuse((e as Error).message);
  }
  const [h, rec] = await stamp(sc, st, status, to, reason, evidence, owner, perOwner);
  if (park !== '') rec.park = park;
  if (released !== null) {
    rec.accepts = released.paths;
    if (acceptedFrom !== '') {
      rec.accepted_from = acceptedFrom;
    } else {
      // recorded before the section: a hand-off that then fails leaves a release the owner did give
      try {
        await stepcall.appendAcceptedReds(j.capsuleDir, {
          at: gostd.formatRFC3339NanoUTC(BigInt(sc.now().getTime()) * 1_000_000n), step: j.step, round: h.round ?? 0, spawn_n: j.attempt,
          per_owner: perOwnerAt, reds: released.reds,
        });
      } catch (e) {
        return answerError(ERROR_CODES.ErrDaemonInternal, 'handoff: the release could not be recorded: ' + (e as Error).message);
      }
    }
  }
  try {
    await stepcall.appendHandoff(j.capsuleDir, stepcall.renderSection(h, body));
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'handoff: the section could not be appended: ' + (e as Error).message);
  }
  sc.handoff = rec;
  return answerJSON(
    200,
    marshal(go.any, { call: sc.call.seq, step: j.step, round: h.round ?? 0, spawn: j.attempt, status, to, path: capsule.HandoffMD }),
  );
}

/**
 * Go laneRefusal: a status checked against the capsule's lane snapshot and the work item's record — done needs
 * every wrap attr the step declares registered in its round (and, without the owner's release, a passing proof of
 * each changed repo); fail is a gate's (on a spent budget the driver parks the work item); waive is a waivable
 * gate's; rewind's --to a step of the lane at or before this one. why "" = the status stands; readable false = the
 * lane snapshot's workflow.yaml cannot be read. Only the step graph is read.
 */
async function laneRefusal(
  sc: StepCall,
  status: string,
  to: string,
  perOwner: string,
  lines: readonly stepcall.Line[],
): Promise<[why: string, readable: boolean]> {
  const wf = await sc.deps.driver.laneGraph(sc.j.capsuleDir);
  if (wf === null) return ['', false];
  let self = -1;
  wf.steps.forEach((s, i) => {
    if (s.id === sc.j.step) self = i;
  });
  if (self < 0) return [`step ${sc.j.step} is no step of lane ${wf.name}`, true];
  const spec = wf.steps[self]!;
  switch (status) {
    case stepcall.StatusDone:
    case stepcall.StatusFixup: {
      if (status === stepcall.StatusFixup) {
        const next = wf.steps[self + 1];
        if (!spec.gate || next === undefined || next.fixupOnly !== true) {
          return [`fixup is the pass of a gate with a fixup_only step right after it, and ${spec.id} is not one in lane ${wf.name}: hand off done or fail`, true];
        }
      }
      const registered = new Set<string>();
      for (const op of stepcall.pendingOps(lines, spec.id, sc.call.round ?? 0)) if (op.verb === stepcall.HubWrapAttrs) registered.add(op.name ?? '');
      const missing = (spec.wrapAttrs ?? []).filter((n) => !registered.has(n));
      if (missing.length > 0) {
        return [
          `step ${spec.id} registers the wrap attr(s) ${missing.join(', ')} before it hands off ${status} (the lane's wrap_attrs): run \`pf step hub wrap-attrs <name> @<file>\` for each, then hand off again`,
          true,
        ];
      }
      // the owner's explicit release: a done citing an owner message of this round skips the proof gate
      if (perOwner === '') {
        const why = (await fastCheckRefusal(sc, spec)) || (await recordRefusal(sc, spec, status));
        if (why !== '') return [why, true];
        const prem = await premisesRefusal(sc);
        if (prem !== '') return [prem, true];
      }
      break;
    }
    case stepcall.StatusFail: {
      if (!spec.gate) return [`fail is a gate's verdict and ${spec.id} is no gate: a step that cannot go on hands off blocked`, true];
      if (perOwner === '') {
        const why = await recordRefusal(sc, spec, status);
        if (why !== '') return [why, true];
      }
      break;
    }
    case stepcall.StatusWaive:
      if (!spec.gate || !spec.waivable) return [`waive is a waivable gate's and ${spec.id} is not one (the lane does not declare it waivable)`, true];
      break;
    case stepcall.StatusRewind: {
      const ids = wf.steps.slice(0, self + 1).map((s) => s.id);
      if (ids.includes(to)) return ['', true];
      return [`--to ${to} names no step at or before ${spec.id} in lane ${wf.name} (${ids.join(', ')})`, true];
    }
  }
  return ['', true];
}

/** Go proofSpec: one proof key of a step's lane — its result path template, its command and the labels a refusal uses. */
interface ProofSpec {
  key: string;
  label: string;
  result: string;
  command: string;
}

/** Go proofSpecs: a step's declared proofs in the order a refusal names them (fast-check, then the facts summary). */
function proofSpecs(spec: StepSpec): ProofSpec[] {
  const out: ProofSpec[] = [];
  if (spec.fastCheckProof) out.push({ key: 'fast_check_proof', label: 'fast-check result', result: spec.fastCheckProof.result, command: spec.fastCheckProof.command });
  if (spec.factsProof) out.push({ key: 'facts_proof', label: 'mechanical facts result', result: spec.factsProof.result, command: spec.factsProof.command });
  return out;
}

/** The round-start HEADs of the calling step's current round (null = none recorded). */
function roundStarts(sc: StepCall, round: number): Record<string, string> | null {
  const sh = sc.stepRecord()?.start_heads ?? null;
  return sh !== null && Number(sh.round ?? 0) === round ? (sh.heads ?? null) : null;
}

/**
 * Go fastCheckRefusal: why a step declaring `fast_check_proof` or `facts_proof` may not hand off done ("" when it
 * may): every task repo whose round's HEAD moved needs the lane's result file, a pf-step-result/1 whose verdict is
 * pass and whose heads carry the repo at its current HEAD. A repo whose round start is its HEAD at hand-off is no
 * change; a fast-forward (no local-only commit) is none either.
 */
async function fastCheckRefusal(sc: StepCall, spec: StepSpec): Promise<string> {
  const proofs = proofSpecs(spec);
  if (proofs.length === 0) return '';
  const reposDir = join(sc.j.capsuleDir, capsule.DirRepos);
  const starts = roundStarts(sc, stepRound(sc.ex, sc.j.step));
  const problems: string[] = [];
  const keys: string[] = [];
  for (const pr of proofs) {
    keys.push(pr.key);
    for (const name of await taskrepo.names(reposDir)) {
      const dir = join(reposDir, name);
      const head = await repoHead(dir);
      if (head === '') continue; // no HEAD, no commit of this step's: nothing to prove
      const known = starts !== null && Object.hasOwn(starts, name);
      if (known && starts![name] === head) continue; // the round did not move this repo
      if (known && !(await hasLocalOnlyCommit(dir))) continue; // a fast-forward: HEAD carries no commit of this work item's
      const problem = await proofProblem(sc, pr, name, head);
      if (problem !== '') problems.push(problem);
    }
  }
  if (problems.length === 0) return '';
  return `step ${spec.id} hands off done only with a passing check of each repo it changed (the lane's ${keys.join(', ')}): ${problems.join('; ')} — then hand off again`;
}

/** The premises file a second rework's round hands off done over (premises.py record). */
export const PremisesResult = 'artifacts/rework/premises.json';

const PremisesDoc: GoType<{ schema?: string; round?: string; verdict?: string | null }> = go.struct('', () => [
  go.field('schema', go.string),
  go.field('round', go.string),
  go.field('verdict', go.ptr(go.string)),
]);

/**
 * Why this round may not hand off done yet ("" when it may): the latest charged rework (the second or a later one)
 * sent the work back to this step, and the round's premises are not a passing premises.py result of this round.
 */
async function premisesRefusal(sc: StepCall): Promise<string> {
  if (!premisesDue(sc.ex, sc.j.step)) return '';
  const round = String(stepRound(sc.ex, sc.j.step));
  const how =
    'before the rework, write down what the failed rounds both relied on and check each with `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" run --id <ID> --premise "<one line>" -- <command>` (drop one no longer relied on with `premises.py drop --id <ID> --why "<one line>"`), then `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" record --json --out ' +
    PremisesResult +
    '`; a premise that is broken and has no safe way around it is a person\'s decision: hand off blocked --park question';
  let doc: { schema?: string; round?: string; verdict?: string | null } | null | undefined;
  try {
    doc = decode(PremisesDoc, await readFile(join(sc.j.capsuleDir, PremisesResult), 'utf8'));
  } catch {
    return `this is a second rework of the work item: ${how}`;
  }
  if (doc?.schema !== 'pf-step-result/1' || doc.round !== round) return `${PremisesResult} is not this round's (${round}) premises result: ${how}`;
  if (doc.verdict !== 'pass') return `${PremisesResult} does not pass (${doc.verdict ?? 'no verdict'}): ${how}`;
  return '';
}

/**
 * recordRefusal: why a step declaring `record_proof` may not hand off status ("" when it may) — its one result
 * file must be a passing pf-step-result/1 whose heads carry every task repo at its current HEAD and whose
 * details.status is the status handed off, so the record and the hand-off cannot say two different things.
 */
async function recordRefusal(sc: StepCall, spec: StepSpec, status: string): Promise<string> {
  const pr = spec.recordProof ?? null;
  if (pr === null) return '';
  const rel = pr.result;
  const abs = join(sc.j.capsuleDir, rel);
  const run = `run \`${pr.command}\` from the capsule root, then hand off again`;
  const lead = `step ${spec.id} hands off ${status} only with its record check (the lane's record_proof)`;
  const notResult = (why: string) => `${lead}: ${rel} is not a pf-step-result/1 result (${why}); ${run}`;
  if (!insideCapsule(sc.j.capsuleDir, abs)) return notResult('the path leaves the capsule');
  let real: string;
  try {
    real = await realpath(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return `${lead}: no record result at ${rel}; ${run}`;
    return notResult('unreadable path: ' + gostd.fsError('lstat', abs, e).message);
  }
  if (!insideCapsule(sc.j.capsuleDir, real)) return notResult('the path leaves the capsule');
  let r: ProofResult;
  try {
    r = decode(ProofResult, gostd.decodeGoString(await readFile(real))) ?? {};
  } catch (e) {
    return notResult((e as Error).message);
  }
  if ((r.schema ?? '') !== 'pf-step-result/1') return notResult(`schema ${q(r.schema ?? '')}`);
  if (r.heads == null) return notResult('no heads');
  const reposDir = join(sc.j.capsuleDir, capsule.DirRepos);
  for (const name of await taskrepo.names(reposDir)) {
    const head = await repoHead(join(reposDir, name));
    if (head === '') continue;
    if (r.heads[name] !== head) return `${lead}: ${rel} ran at ${r.heads[name] ?? 'no head'} of repos/${name}, but HEAD is ${head}; ${run}`;
  }
  if (r.verdict !== 'pass') {
    let msg = `${lead}: ${rel} has verdict ${r.verdict ?? 'none'}, not pass (${resultSummary(r.summary ?? '')})`;
    const hits = hitLines(r.details?.hits ?? null);
    if (hits !== '') msg += '; hits: ' + hits;
    return `${msg}; fix it, then ${run}`;
  }
  const want = r.details?.status ?? '';
  if (want !== status) return `${lead}: ${rel} records the status ${q(want)}, not ${status}: hand off what the record says, or fix the record; ${run}`;
  return '';
}

/** A pf-step-result/1 file as the done gate reads it. */
interface ProofResult {
  schema?: string;
  verdict?: string | null;
  heads?: Record<string, string> | null;
  summary?: string;
  details?: { hits?: ProofHit[] | null; status?: string };
}
/** Go proofHit: one deterministic hit a facts.py result carries in details.hits. */
interface ProofHit {
  item?: string;
  repo?: string;
  unit?: string;
  path?: string;
  reason?: string;
}
const ProofHit: GoType<ProofHit> = go.struct('daemon.proofHit', () => [
  go.field('item', go.string),
  go.field('repo', go.string),
  go.field('unit', go.string),
  go.field('path', go.string),
  go.field('reason', go.string),
]);
const ProofResult: GoType<ProofResult> = go.struct('', () => [
  go.field('schema', go.string),
  go.field('verdict', go.ptr(go.string)),
  go.field('heads', go.ptr(go.map(go.string))),
  go.field('summary', go.string),
  go.field('details', go.struct('', () => [go.field('hits', go.slice(ProofHit)), go.field('status', go.string)])),
]);

/** Go proofProblem: the failing check of one changed repo ("" when its result is a passing pf-step-result/1 at HEAD). */
async function proofProblem(sc: StepCall, pr: ProofSpec, name: string, head: string): Promise<string> {
  const cmd = pr.command.replaceAll('{repo}', name);
  const rel = pr.result.replaceAll('{repo}', name);
  const abs = join(sc.j.capsuleDir, rel);
  const run = `run \`${cmd}\` from the capsule root`;
  const notResult = (why: string) => `repos/${name}: ${rel} is not a pf-step-result/1 result (${why}); ${run}`;
  if (!insideCapsule(sc.j.capsuleDir, abs)) return notResult('the path leaves the capsule');
  let real: string;
  try {
    real = await realpath(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return `repos/${name}: no ${pr.label} at ${rel}; ${run}`;
    return notResult('unreadable path: ' + gostd.fsError('lstat', abs, e).message);
  }
  if (!insideCapsule(sc.j.capsuleDir, real)) return notResult('the path leaves the capsule');
  let text: string;
  try {
    text = gostd.decodeGoString(await readFile(real));
  } catch (e) {
    return notResult(gostd.fsError('open', real, e).message);
  }
  let r: ProofResult;
  try {
    r = decode(ProofResult, text) ?? {};
  } catch (e) {
    return notResult((e as Error).message);
  }
  if ((r.schema ?? '') !== 'pf-step-result/1') return notResult(`schema ${q(r.schema ?? '')}`);
  if (r.heads == null) return notResult('no heads');
  if (!Object.hasOwn(r.heads, name)) return `repos/${name}: ${rel} ran at no head of repos/${name}, but HEAD is ${head}; ${run}`;
  if (r.heads[name] !== head) return `repos/${name}: ${rel} ran at ${r.heads[name]}, but HEAD is ${head}; ${run}`;
  if (r.verdict == null) return notResult('no verdict');
  if (r.verdict !== 'pass') {
    let msg = `repos/${name}: ${rel} has verdict ${r.verdict}, not pass (${resultSummary(r.summary ?? '')})`;
    const hits = hitLines(r.details?.hits ?? null);
    if (hits !== '') msg += '; hits: ' + hits;
    return msg + `; fix it, then ${run}`;
  }
  return '';
}

/** Go maxRefusalHits: the hits a refusal returns inline (the whole list stays in the result file). */
const maxRefusalHits = 6;

/** Go hitLines: a result's hits one line each, the tail named by count ("" when none). */
export function hitLines(hits: readonly ProofHit[] | null): string {
  if (hits === null || hits.length === 0) return '';
  const lines: string[] = [];
  for (let i = 0; i < hits.length; i++) {
    if (i === maxRefusalHits) {
      lines.push(`… and ${hits.length - maxRefusalHits} more`);
      break;
    }
    const h = hits[i]!;
    const bits = [h.item ?? ''];
    if (h.repo) bits.push('repos/' + h.repo);
    if (h.unit) bits.push('unit ' + h.unit);
    if (h.path) bits.push(h.path);
    lines.push(clipRunes(bits.join(' ') + ': ' + (h.reason ?? ''), 240));
  }
  return lines.join('; ');
}

/** Go clipRunes: s clipped to n runes, the cut marked. */
export function clipRunes(s: string, n: number): string {
  const r = Array.from(s.toWellFormed());
  if (r.length <= n) return s;
  return r.slice(0, n - 1).join('') + '…';
}

/** Go resultSummary: the one-line part of a result's summary a refusal quotes (fields joined, at most 200 runes). */
export function resultSummary(s: string): string {
  const fields = s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u).filter((f) => f !== '');
  const one = fields.join(' ');
  const r = Array.from(one.toWellFormed());
  return r.length > 200 ? r.slice(0, 199).join('') + '…' : one;
}

/**
 * Go hasLocalOnlyCommit: whether HEAD carries a commit no remote-tracking ref carries — a commit this work item
 * made. An unreadable answer counts as a local commit, so the proof is demanded (never a silent waiver).
 */
async function hasLocalOnlyCommit(dir: string): Promise<boolean> {
  try {
    return (await taskrepo.git(dir, 'rev-list', '--max-count=1', 'HEAD', '--not', '--remotes')).trim() !== '';
  } catch {
    return true;
  }
}

/** Go repoHead: a task repo's HEAD ("" when it has none or git cannot read it). */
async function repoHead(dir: string): Promise<string> {
  try {
    return (await taskrepo.git(dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')).trim();
  } catch {
    return '';
  }
}

/** Go insideCapsule: whether path stays inside the capsule root. */
function insideCapsule(capsuleDir: string, path: string): boolean {
  const rel = relative(capsuleDir, path);
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + sep);
}

/**
 * Go stamp: the header's facts from the station's own records — the execution record (round, step start,
 * candidate, the round's attempts, the HEADs its round started from), the spawn journal (the dispatch's start and
 * harness when the record has none), the owner messages of the round, the task repos (each from its round start
 * commit to its HEAD now; a repo with no recorded start is "start unknown"), the language the dispatch was told and
 * the access it ran under (polyforge#286 dev.31) — and the ledger's record of the hand-off.
 */
async function stamp(
  sc: StepCall,
  st: capsule.Step | null,
  status: string,
  to: string,
  reason: string,
  evidence: string[] | null,
  owner: capsule.AskLine[],
  perOwner: capsule.AskLine | null,
): Promise<[stepcall.Header, stepcall.Handoff]> {
  const j = sc.j;
  const now = sc.now();
  const round = stepRound(sc.ex, j.step);
  const h: stepcall.Header = {
    call: sc.call.seq,
    step: j.step,
    round,
    spawn: j.attempt,
    endedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    status,
    to,
    reason,
    ownerMessages: owner,
    perOwner,
    evidence,
    language: await capsule.dispatchLanguage(j.capsuleDir, j.step, j.attempt),
    access: await capsule.dispatchAccess(j.capsuleDir, j.step, j.attempt),
  };
  h.usage = await handoffUsage(sc.cell.locateTranscript, j.capsuleDir, j.step, j.attempt);
  const l = stepcall.labelsOf(h.language ?? '');
  if (st !== null) {
    h.startedAt = st.step_started_at ?? '';
    h.model = st.candidate ?? '';
  }
  if (!h.startedAt || !h.model) {
    let entries: capsule.SpawnJournalEntry[] = [];
    try {
      entries = await capsule.readSpawnJournal(j.capsuleDir);
    } catch {
      entries = [];
    }
    for (const e of entries) {
      if ((e.step_id ?? '') === j.step && BigInt(e.spawn_n ?? 0) === BigInt(j.attempt)) {
        if (!h.startedAt) h.startedAt = e.at ?? '';
        if (!h.model) h.model = e.harness ?? '';
      }
    }
  }
  const t = gostd.parseRFC3339Nano(h.startedAt ?? '');
  if (t !== null) h.duration = gostd.formatDuration(roundToSecond(BigInt(now.getTime()) * 1_000_000n - t));
  h.events = sc.deps.driver.roundAttempts(st).map(attemptEvent);
  const reposDir = join(j.capsuleDir, capsule.DirRepos);
  const heads: Record<string, string> = {};
  for (const name of await taskrepo.names(reposDir)) {
    const sha = await repoHead(join(reposDir, name));
    if (sha !== '') heads[name] = sha;
  }
  // each repo's start commit is the step round's own (the driver records the HEADs when the round's first dispatch
  // starts): commits made before the round are never this section's
  const starts = roundStarts(sc, round);
  const repos: stepcall.RepoChange[] = [];
  for (const n of Object.keys(heads).sort(gostd.compareGo)) {
    const start = starts?.[n] ?? '';
    const end = heads[n]!;
    repos.push({ repo: n, start, end, stat: await diffStat(join(reposDir, n), start, end, l) });
  }
  h.repos = repos.length > 0 ? repos : null;
  const rec: stepcall.Handoff = { status, to, reason, evidence, heads, candidate: h.model ?? '', started_at: h.startedAt ?? '' };
  if (perOwner !== null) rec.per_owner = perOwner.at ?? '';
  return [h, rec];
}

/** Go Duration.Round(time.Second): halves away from zero. */
function roundToSecond(ns: bigint): bigint {
  const s = 1_000_000_000n;
  const r = ns % s;
  const neg = ns < 0n;
  const abs = neg ? -r : r;
  let out = ns - r;
  if (abs + abs >= s) out += neg ? -s : s;
  return out;
}

/**
 * Go handoffUsage: the current dispatch's transcript and its persisted subagent sidecars. The header states
 * inclusion explicitly even when the sidecar directory is empty.
 */
export async function handoffUsage(
  locate: StepHubContext['locateTranscript'],
  capsuleDir: string,
  step: string,
  spawn: number,
): Promise<stepcall.UsageSummary> {
  let entries: capsule.SpawnJournalEntry[] = [];
  try {
    entries = await capsule.readSpawnJournal(capsuleDir);
  } catch {
    entries = [];
  }
  let current: capsule.SpawnJournalEntry = {};
  for (const e of entries) if ((e.step_id ?? '') === step && BigInt(e.spawn_n ?? 0) === BigInt(spawn)) current = e;
  if (locate == null) return stepcall.readUsage(null, false);
  const live = await locate(capsuleDir, entries);
  if (live === '') return stepcall.readUsage(null, false);
  const paths = [live];
  let includes = false;
  const rel = relative(capsuleDir, live);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    const dir = capsule.subagentDir(live);
    let items: import('node:fs').Dirent[] = [];
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      items = [];
    }
    items.sort((x, y) => gostd.compareGo(x.name, y.name));
    for (const item of items) {
      if (item.isDirectory() || !item.name.endsWith('.jsonl')) continue;
      paths.push(join(dir, item.name));
      includes = true;
    }
  }
  return stepcall.readUsage(paths, includes, current.started_at ?? '');
}

/** Go attemptEvent: one archived attempt of the round, one line. */
function attemptEvent(at: capsule.Attempt): string {
  const stampAt = at.archived_at || at.interrupted_at || '';
  let ev = stampAt + ' ' + (at.cause ?? '');
  if (at.failure_cause) ev += '/' + at.failure_cause;
  if (at.candidate) ev += ' (' + at.candidate + ')';
  let d = gostd.trimSpace((at.detail ?? '').split('\n', 1)[0]!);
  if (d !== '') {
    const b = gostd.encodeGoString(d);
    if (b.length > 160) d = gostd.decodeGoString(b.subarray(0, 160)) + '…';
    ev += ': ' + d;
  }
  return ev;
}

/** Go diffStat: a repo's change between two commits as git's --shortstat says it (its other answers in labels l). */
async function diffStat(dir: string, start: string, end: string, l: stepcall.Labels): Promise<string> {
  if (start === '') return l.statStartUnknown;
  if (start === end) return l.statNoCommits;
  let out: string;
  try {
    out = await taskrepo.git(dir, 'diff', '--shortstat', start, end);
  } catch {
    return l.statUnavailable;
  }
  const s = out.trim();
  return s !== '' ? s : l.statNoChanges;
}

/**
 * The reds a hand-off's --accepts files name: null without the flag, the refusal's words when the flag does not
 * stand (it goes with --per-owner on done or waive, and names readable result files that carry at least one red).
 */
async function releasedReds(capsuleDir: string, status: string, perOwnerAt: string, paths: readonly string[] | null):
  Promise<{ paths: string[]; reds: stepcall.Red[] } | string | null> {
  if (paths === null || paths.length === 0) return null;
  if (status !== stepcall.StatusDone && status !== stepcall.StatusWaive) return '--accepts belongs to done or waive';
  if (gostd.trimSpace(perOwnerAt) === '') return "--accepts records the owner's release: --per-owner <at> names the owner message that gives it";
  let rel: string[] | null;
  try {
    rel = await evidencePaths(capsuleDir, paths);
  } catch (e) {
    return '--accepts: ' + (e as Error).message;
  }
  const reds: stepcall.Red[] = [];
  for (const p of rel ?? []) {
    try {
      reds.push(...stepcall.redsOf(JSON.parse(await readFile(join(capsuleDir, p), 'utf8'))));
    } catch (e) {
      return `--accepts ${p}: ${(e as Error).message}`;
    }
  }
  if (reds.length === 0) return '--accepts names no red: a release covers the reds its result files name';
  return { paths: rel ?? [], reds: stepcall.uniqueReds(reds) };
}

/**
 * Go evidencePaths: each --evidence path (absolute, or relative to the capsule root) resolved to an existing regular
 * file inside the capsule, answered capsule-relative; throws the refusal's words.
 */
export async function evidencePaths(capsuleDir: string, paths: readonly string[] | null): Promise<string[] | null> {
  if (paths === null || paths.length === 0) return null;
  let root: string;
  try {
    root = await realpath(capsuleDir);
  } catch (e) {
    throw new Error('the capsule root is unreadable: ' + gostd.fsError('lstat', capsuleDir, e).message);
  }
  const out: string[] = [];
  for (const p of paths) {
    if (gostd.trimSpace(p) === '') throw new Error('--evidence names an empty path');
    const abs = isAbsolute(p) ? p : join(capsuleDir, p);
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      throw new Error(`--evidence ${p}: no such file in the capsule`);
    }
    const rel = relative(root, real);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(`--evidence ${p} is outside the capsule`);
    let isFile = false;
    try {
      isFile = (await stat(real)).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new Error(`--evidence ${p} is not a file`);
    out.push(rel === '' ? '.' : rel.split(sep).join('/'));
  }
  return out;
}
