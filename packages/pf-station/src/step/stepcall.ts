// stepcall.ts — `pf step`, a step's one entry point (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/stepcall.go). Every subcommand arrives as one call:
//
//	POST /step/call   {verb, args}
//
// verb: handoff | ask | recall | memory.show | remember | lock-check | hub.<verb> | heavy.<verb> | note.add | note.list | note.mark |
// followup.add | followup.list.
//
// The call is appended to the capsule's call ledger (runtime-state/step-calls.jsonl, @polyforge/pf-engine/stepcall)
// BEFORE it runs — a ledger that cannot be written runs nothing — and what it came to (ok, refused, failed; an
// accepted hand-off's record; the hub writes recorded pending) is appended after it, before the answer leaves: the
// ledger is the record of the step's calls, so a result it does not carry counts as not done. An accepted hand-off
// ends its dispatch: its tokens are revoked once the result line is on the ledger.
//
// Reach (project rule: a step agent holds no AIHub credential): step agents only. The caller is the dispatch its
// token names (req.identity.claims: Cell, work item, step, spawn), never anything the request or the caller's
// environment says; the guard (E0) lets a step token through to this one write and refuses a task token, and this
// route refuses the user face (no token) DAEMON-403. The calls reach AIHub only through the Cell's own client,
// scoped to the calling step's project.

import { capsule, gostd } from '@polyforge/pf-core';
import { ERROR_CODES, decode, go, marshal, type GoRawJSON, type GoType } from '@polyforge/pf-core/contract';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { STEP_CALL_PATH } from '../guard/index.ts';
import { answerError, answerErrorOf, answerJSON, type RouteHandler, type RouteRequest } from '../routes/index.ts';
import { readCapsuleExecution } from './lanegraph.ts';
import { decodeArgs } from './args.ts';
import { handoffVerb } from './stephandoff.ts';
import { heavyVerb } from './stepheavy.ts';
import { hubVerb } from './stephub.ts';
import { followupVerb } from './stepfollowup.ts';
import { noteVerb } from './stepnote.ts';
import { forwardMemoryRead, forwardMemorySearchQuery, stepCaller, stepRememberAs, StepRememberRequest } from './stepmem.ts';
import { defaultDriverReadings } from './driver.ts';
import type { ResolvedStepDeps, StepCell, StepDeps, StepJob } from './types.ts';

/** maxStepCallBytes bounds one call's request. */
export const maxStepCallBytes = 1 << 20;

/** One `pf step` call (Go stepCallRequest). */
interface StepCallRequest {
  verb?: string;
  args?: GoRawJSON;
}
const StepCallRequest: GoType<StepCallRequest> = go.struct('daemon.stepCallRequest', () => [
  go.field('verb', go.string),
  go.field('args', go.raw),
]);

/**
 * One call being served (Go stepCall): the caller's job, its ledger call line and the execution record read for
 * it, and what the verb leaves for the result line (set only on success).
 */
export class StepCall {
  readonly deps: ResolvedStepDeps;
  readonly cell: StepCell;
  readonly j: StepJob;
  readonly call: stepcall.Line;
  readonly ex: capsule.Execution | null;
  readonly signal: AbortSignal;
  /** an accepted hand-off's record */
  handoff: stepcall.Handoff | null = null;
  /** the hub writes recorded pending */
  pending: stepcall.Op[] | null = null;

  constructor(deps: ResolvedStepDeps, cell: StepCell, j: StepJob, call: stepcall.Line, ex: capsule.Execution | null, signal: AbortSignal) {
    this.deps = deps;
    this.cell = cell;
    this.j = j;
    this.call = call;
    this.ex = ex;
    this.signal = signal;
  }

  now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /** The step's record in the execution record (null = none). */
  stepRecord(): capsule.Step | null {
    return this.ex?.steps?.[this.j.step] ?? null;
  }
}

/** A JSON answer of a value of Go type t (Go writeJSON: json.Encoder, HTML escaped, trailing newline). */
export function answerValue<T>(status: number, t: GoType<T>, v: T): EngineResponse {
  return answerJSON(status, marshal(t, v));
}

/** Go stepRound: step's round on the execution record (0 when none). */
export function stepRound(ex: capsule.Execution | null, step: string): number {
  const st = ex?.steps?.[step];
  return st ? Number(st.round ?? 0) : 0;
}

/**
 * Go stepCallChecks: whether verb is a checking call — one that reads the capsule's record and then appends to it
 * (the route holds the capsule's step-call lock across it). The reads (recall, memory show, remember, hub get and
 * list) take no lock: a slow AIHub never holds a hand-off.
 */
export function stepCallChecks(verb: string): boolean {
  if (verb.startsWith(stepcall.VerbHubPrefix)) return stepcall.isHubWrite(verb.slice(stepcall.VerbHubPrefix.length));
  return verb === stepcall.VerbHandoff || verb === stepcall.VerbAsk;
}

/** A per-capsule FIFO lock (Go stepCallLocks: a sync.Map of mutexes). Held across that capsule's file I/O only. */
class CapsuleLocks {
  readonly #tails = new Map<string, Promise<void>>();
  async lock(key: string): Promise<() => void> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => held);
    this.#tails.set(key, tail);
    await prev;
    return () => {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    };
  }
}

/** The api.Error envelope of an answer's body ({code, detail}; empty when it is none). */
const ApiError: GoType<{ code?: string; detail?: string }> = go.struct('api.Error', () => [
  go.field('code', go.string),
  go.field('detail', go.string, 'omitempty'),
]);

/**
 * The /step/call handler (Go Daemon.stepCallRoute): records, serves and settles one call. registerStep attaches
 * it to the station's ('POST', '/step/call', 'cell') row.
 */
export function stepCallHandler(given: StepDeps): RouteHandler {
  const deps: ResolvedStepDeps = { ...given, driver: { ...defaultDriverReadings(), ...given.driver } };
  const locks = new CapsuleLocks();
  return async (req: RouteRequest): Promise<EngineResponse> => {
    const cell = req.cell === null ? null : deps.cell(req.cell);
    const caller = stepCaller(STEP_CALL_PATH, req, cell);
    if ('answer' in caller) return caller.answer;
    const { j } = caller;
    const c = cell!;
    let reqErr = '';
    let r: StepCallRequest = {};
    if (req.body.length > maxStepCallBytes) {
      reqErr = `the call is over the ${maxStepCallBytes}-byte bound: put the detail into files and name their paths`;
    } else {
      try {
        r = decode(StepCallRequest, gostd.decodeGoString(req.body)) ?? {};
      } catch (e) {
        reqErr = `the call is not a valid {verb, args} JSON request: ${(e as Error).message}`;
      }
    }
    const verb = (r.verb ?? '').toWellFormed();
    // A checking call (a hand-off, an ask, a hub write) reads the record it then appends to: it holds the
    // capsule's step-call lock from its call line through its result line, so a second call of the dispatch sees
    // the first one's result (the once-only hand-off, the key a pending file holds, the writes refused after the
    // hand-off).
    const unlock = reqErr === '' && stepCallChecks(verb) ? await locks.lock(j.capsuleDir) : null;
    try {
      const ex = await readCapsuleExecution(j.capsuleDir);
      const line: stepcall.LineInit = { kind: stepcall.KindCall, step: j.step, round: stepRound(ex, j.step), spawn: j.attempt, verb };
      if (reqErr === '' && r.args !== undefined && r.args.text.length > 0) line.args = r.args;
      const now = () => (deps.now ?? (() => new Date()))();
      let call: stepcall.Line;
      try {
        call = await stepcall.append(j.capsuleDir, line, { now });
      } catch (e) {
        return answerError(ERROR_CODES.ErrDaemonInternal, 'the call was not run: it could not be recorded in the call ledger: ' + (e as Error).message);
      }
      const sc = new StepCall(deps, c, j, call, ex, req.signal);
      let ans: EngineResponse;
      if (reqErr !== '') ans = answerError(ERROR_CODES.ErrDaemonBadInput, reqErr);
      else {
        try {
          ans = await serve(sc, verb, r.args);
        } catch (e) {
          ans = answerErrorOf(e);
        }
      }
      const res: stepcall.LineInit = { kind: stepcall.KindResult, step: call.step, round: call.round, spawn: call.spawn, verb: call.verb, call: call.seq };
      if (ans.status < 300) {
        res.outcome = stepcall.OutcomeOK;
        res.handoff = sc.handoff;
        res.pending = sc.pending;
      } else {
        res.outcome = ans.status < 500 ? stepcall.OutcomeRefused : stepcall.OutcomeFailed;
        try {
          const ae = decode(ApiError, gostd.decodeGoString(ans.body)) ?? {};
          res.code = ae.code ?? '';
          res.error = ae.detail ?? '';
        } catch {
          // not an envelope: the outcome alone
        }
      }
      try {
        await stepcall.append(j.capsuleDir, res, { now });
      } catch (e) {
        return answerError(
          ERROR_CODES.ErrDaemonInternal,
          `call ${call.seq} ran, but what it came to could not be recorded in the call ledger, so it counts as not done: ${(e as Error).message}`,
        );
      }
      // the accepted hand-off is on the ledger: the dispatch has ended, and its tokens with it
      // (revoked by the claims the tokens were minted with, which name the dispatch exactly)
      if (res.outcome === stepcall.OutcomeOK && sc.handoff !== null && req.identity.kind === 'step') {
        const c = req.identity.claims;
        deps.tokens.revokeDispatch(c.wi, c.step, c.spawnN);
        cell?.heavy?.releaseDispatch(c.wi, c.step, c.spawnN);
      }
      return ans;
    } finally {
      unlock?.();
    }
  };
}

/** Runs the call's verb (Go stepCall.serve). A thrown PfError is the verb's refusal. */
async function serve(sc: StepCall, verb: string, args: GoRawJSON | undefined): Promise<EngineResponse> {
  switch (true) {
    case verb === stepcall.VerbHandoff:
      return handoffVerb(sc, args);
    case verb === stepcall.VerbAsk:
      return askVerb(sc, args);
    case verb === stepcall.VerbRecall:
      return recallVerb(sc, args);
    case verb === stepcall.VerbMemoryShow: {
      const a = decodeArgs(MemoryShowArgs, args);
      if (gostd.trimSpace(a.id ?? '') === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'memory show: the memory id is required');
      return forwardMemoryRead(sc.cell, a.id!, sc.j.project);
    }
    case verb === stepcall.VerbLockCheck:
      return lockCheckVerb(sc, args);
    case verb === stepcall.VerbRemember:
      return stepRememberAs(sc.cell, sc.j, decodeArgs(StepRememberRequest, args));
    case verb.startsWith(stepcall.VerbHubPrefix):
      return hubVerb(sc, verb.slice(stepcall.VerbHubPrefix.length), args);
    case verb.startsWith(stepcall.VerbHeavyPrefix):
      return heavyVerb(sc, verb.slice(stepcall.VerbHeavyPrefix.length), args);
    case verb === stepcall.VerbNoteAdd || verb === stepcall.VerbNoteList || verb === stepcall.VerbNoteMark:
      return noteVerb(sc, verb, args);
    case verb === stepcall.VerbFollowupAdd || verb === stepcall.VerbFollowupList:
      return followupVerb(sc, verb, args);
  }
  return answerError(
    ERROR_CODES.ErrDaemonBadInput,
    `no pf step verb ${gostd.goQuote(verb)} (the verbs: handoff, ask, recall, memory.show, remember, lock-check, hub.<verb>, heavy.<verb>, note.add, note.list, note.mark, followup.add, followup.list)`,
  );
}

const MemoryShowArgs: GoType<{ id?: string }> = go.struct('', () => [go.field('id', go.string)]);
const AskArgs: GoType<{ text?: string }> = go.struct('', () => [go.field('text', go.string)]);
const LockCheckArgs: GoType<{ repo?: string }> = go.struct('', () => [go.field('repo', go.string)]);
const RecallArgs: GoType<{ q?: string; type?: string; tags?: string[] | null; limit?: number | bigint; match?: string }> = go.struct('', () => [
  go.field('q', go.string),
  go.field('type', go.string),
  go.field('tags', go.slice(go.string)),
  go.field('limit', go.int),
  go.field('match', go.string),
]);

/**
 * Go askVerb, `pf step ask`: the dispatch's question to the owner, appended to the capsule's asks.jsonl under the
 * dispatch the token names (the driver parks the step on it as on `pf ask`). A second question while one of the
 * dispatch is open is refused.
 */
async function askVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  // A lane snapshot that cannot be read takes no question either: the step still has the hand-off.
  const wf = await sc.deps.driver.laneGraph(sc.j.capsuleDir);
  if (wf === null || !wf.ownerAsks) {
    return answerError(
      ERROR_CODES.ErrDaemonBadInput,
      'ask: this lane takes no questions at run time: record what you decided or doubt with `pf step note` and go on; a decision only a person can take is `pf step handoff --status blocked`, naming the question',
    );
  }
  const a = decodeArgs(AskArgs, raw);
  const text = gostd.trimSpace(a.text ?? '');
  const n = Buffer.byteLength(gostd.encodeGoString(text));
  if (text === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'ask: the question is empty');
  if (n > capsule.MaxAskBytes) {
    return answerError(
      ERROR_CODES.ErrDaemonBadInput,
      `ask: the question is ${n} bytes, over the ${capsule.MaxAskBytes}-byte bound: ask the one thing you need and put the detail in an artifact`,
    );
  }
  if (!text.isWellFormed()) return answerError(ERROR_CODES.ErrDaemonBadInput, 'ask: the question is not valid UTF-8');
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(sc.j.capsuleDir);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'ask: ' + (e as Error).message);
  }
  const open = capsule.openAsk(lines, sc.j.step, sc.j.attempt);
  if (open !== null) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      `ask: this dispatch already has an open question (asked ${open.at ?? ''}): end your turn so the owner can answer it; ask again only after the reply`,
    );
  }
  const line: capsule.AskLine = { at: stepcall.stampOf(sc.now()), step: sc.j.step, spawn: sc.j.attempt, kind: capsule.AskKindAsk, text };
  try {
    await capsule.appendAsk(sc.j.capsuleDir, line);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'ask: ' + (e as Error).message);
  }
  return answerValue(200, capsule.AskLine, line);
}

/**
 * Go lockCheckVerb, `pf step lock-check --repo <claim repo name>`: the station renews the ticket's landing lease of
 * that repository and answers ok only while it still holds it. Every refusal — no lease, a lost lease, a token the
 * server rejects, a transport failure — means the caller must not merge. The answer carries no lease token.
 */
async function lockCheckVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = decodeArgs(LockCheckArgs, raw);
  const repo = gostd.trimSpace(a.repo ?? '');
  if (repo === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'lock-check: --repo <claim repo name> is required');
  try {
    await sc.cell.checkLease(sc.signal, sc.j.wi, repo);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonConflict, 'lock-check refused: ' + (e as Error).message);
  }
  return answerJSON(200, marshal(go.any, { repo, status: 'held' }));
}

/** Go recallVerb, `pf step recall`: one search of the calling step's project (search only, the project fixed). */
async function recallVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = decodeArgs(RecallArgs, raw);
  const q = new Map<string, string>([['q', a.q ?? '']]);
  if (a.type) q.set('type', a.type);
  if ((a.tags?.length ?? 0) > 0) q.set('tags', a.tags!.join(','));
  if (BigInt(a.limit ?? 0) > 0n) q.set('limit', String(a.limit));
  if (a.match) q.set('match', a.match);
  return forwardMemorySearchQuery(sc.cell, q, sc.j.project, 'a step of ' + sc.j.wi);
}
