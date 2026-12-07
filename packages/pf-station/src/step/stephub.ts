// stephub.ts — `pf step hub <verb>` (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stephub.go): a step's
// reads and writes of AIHub work items, through the Cell's own client and only AIHub's existing routes:
//
//   - get <wi> and list (project, status, bundle, attrs filters, limit) are read through at once, scoped to the
//     calling step's project;
//   - file, attrs, wrap-attrs and batch (several of them, in order) are never written when called: the call's
//     result line records them pending, and the driver has the pending-writes executor make a step round's writes
//     once it hands off done, through stepHubSink, and drops them on any other status. An empty batch is a recorded
//     no-op (an ok result recording nothing);
//   - an attrs write names one top-level attrs key, which must be on the step's `hub.attrs` whitelist; one carrying
//     out the owner's word names the owner message (per_owner, its stamp) — an owner message to this step in its
//     current round, checked as a hand-off's --per-owner is — and the station copies that message's words, writer
//     and stamp verbatim as the write's owner_message. The station never reads the words, nor the value written.
//
// Which verbs a step may call, and which attrs keys it may write, is the step's whitelist (laneHubAllow /
// laneHubAttrs: the lane's `hub:` verbs, plus wrap-attrs for `wrap_attrs` and attrs for `hub.attrs`): anything
// outside it is refused. Reach: step agents only (stepcall.ts); a step reaches AIHub's attrs route only through this
// proxy — the pending write the station makes with its own signed key.
// Security note (soft policy, one line): the proxy gives a step indirect AIHub write capability, bounded by the
// per-step whitelist.

import { capsule, gostd } from '@polyforge/pf-core';
import { type AihubClient } from '@polyforge/pf-core/aihub';
import { ERROR_CODES, GoRawJSON, decode, go, marshal, type GoType, type api, wistatus } from '@polyforge/pf-core/contract';
import { WrappedError, asPfError } from '@polyforge/pf-core/errors';
import type { Sink } from '@polyforge/pf-engine/pendingwrites';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { answerError, answerErrorOf, answerJSON } from '../routes/index.ts';
import { decodeArgs } from './args.ts';
import { fileKeyed } from './keyedfile.ts';
import { hubOf } from './stepmem.ts';
import type { StepCall } from './stepcall.ts';
import type { DriverReadings, StepHub, StepJob } from './types.ts';

/**
 * The attrs keys no step writes whatever its hub.attrs lists: the holding daemon's current step and AIHub's parked
 * seal. claim_for is a step's only when its lane lists it in that step's hub.attrs (the general rule below; AIHub
 * checks its shape).
 */
const reservedAttrKeys: readonly string[] = [wistatus.CurrentStepKey, 'parked_seal'];

/** Whether a known_red value carries a waiver (AIHub refuses it too; this answers the step at once). */
function knownRedWaived(value: unknown): boolean {
  let v: unknown = value;
  if (v !== null && typeof v === 'object' && 'text' in v && typeof (v as { text: unknown }).text === 'string') {
    try {
      v = JSON.parse((v as { text: string }).text);
    } catch {
      return false;
    }
  }
  return v !== null && typeof v === 'object' && !Array.isArray(v) && 'waived' in v;
}

/** Go laneHubAllow: the production whitelist — the calling step's hub verbs in the capsule's lane snapshot. */
export async function laneHubAllow(driver: Pick<DriverReadings, 'laneGraph'>, j: StepJob): Promise<string[] | null> {
  return (await driver.laneGraph(j.capsuleDir))?.hubAllowed(j.step) ?? null;
}

/** Go laneHubAttrs: the production attrs whitelist — the calling step's hub.attrs in the lane snapshot. */
export async function laneHubAttrs(driver: Pick<DriverReadings, 'laneGraph'>, j: StepJob): Promise<string[] | null> {
  return (await driver.laneGraph(j.capsuleDir))?.hubAttrs(j.step) ?? null;
}

/** Go stepHubVerbs: the hub verbs the dispatch may call (a Cell's stepHubAllow, else the lane's; null = none). */
async function stepHubVerbs(sc: StepCall): Promise<Set<string>> {
  const f = sc.cell.stepHubAllow === undefined ? (j: StepJob) => laneHubAllow(sc.deps.driver, j) : sc.cell.stepHubAllow;
  return new Set(f === null ? [] : ((await f(sc.j)) ?? []));
}

/** Go stepHubKeys: the attrs keys the dispatch may write. */
async function stepHubKeys(sc: StepCall): Promise<Set<string>> {
  const f = sc.cell.stepHubAttrs === undefined ? (j: StepJob) => laneHubAttrs(sc.deps.driver, j) : sc.cell.stepHubAttrs;
  return new Set(f === null ? [] : ((await f(sc.j)) ?? []));
}

/** Go fmt.Sprint of a []string: "[a b]". */
function sprintList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/** Go verbList: a whitelist rendered in HubVerbs order ("none" when empty). */
function verbList(allowed: ReadonlySet<string>): string {
  const out = stepcall.HubVerbs.filter((v) => allowed.has(v));
  return out.length === 0 ? 'none' : sprintList(out);
}

/** Go keyList: an attrs whitelist rendered sorted ("none" when empty). */
function keyList(keys: ReadonlySet<string>): string {
  const out = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return out.length === 0 ? 'none' : sprintList(out);
}

const BatchArgs: GoType<{ ops?: stepcall.Op[] | null }> = go.struct('', () => [go.field('ops', go.slice(stepcall.Op))]);
const GetArgs: GoType<{ wi?: string }> = go.struct('', () => [go.field('wi', go.string)]);
const ListArgs: GoType<{ project?: string; status?: string; bundle?: string; attrs?: string[] | null; limit?: number | bigint }> = go.struct('', () => [
  go.field('project', go.string),
  go.field('status', go.string),
  go.field('bundle', go.string),
  go.field('attrs', go.slice(go.string)),
  go.field('limit', go.int),
]);
const ProjectOf: GoType<{ project?: string }> = go.struct('', () => [go.field('project', go.string)]);

/** Go hubVerb: serves one `pf step hub` call. */
export async function hubVerb(sc: StepCall, verb: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const allowed = await stepHubVerbs(sc);
  if (!stepcall.HubVerbs.includes(verb)) {
    return answerError(ERROR_CODES.ErrDaemonBadInput, `no hub verb ${gostd.goQuote(verb)} (the verbs: ${stepcall.HubVerbs.join(', ')})`);
  }
  if (!allowed.has(verb)) {
    return answerError(
      ERROR_CODES.ErrDaemonForbidden,
      `pf step hub ${verb} refused: step ${sc.j.step} may not call it (the step's hub whitelist: ${verbList(allowed)})`,
    );
  }
  switch (verb) {
    case stepcall.HubGet:
      return hubGet(sc, raw);
    case stepcall.HubList:
      return hubList(sc, raw);
    case stepcall.HubBatch:
      return recordWrites(sc, decodeArgs(BatchArgs, raw).ops ?? [], allowed); // none: a recorded no-op
  }
  const op = decodeArgs(stepcall.Op, raw);
  op.verb = verb;
  return recordWrites(sc, [op], allowed);
}

/** Go writeHubErr: an AIHub read failure — AIHub's typed refusal verbatim, anything else (the hub not reached) DAEMON-503. */
function answerHubErr(err: unknown): EngineResponse {
  if (asPfError(err) === null) return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'aihub unreachable: ' + (err as Error).message);
  return answerErrorOf(err);
}

/** Go hubGet: one work item of the calling step's project (another project's answers not found, whatever AIHub said). */
async function hubGet(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = decodeArgs(GetArgs, raw);
  const wi = a.wi ?? '';
  if (wi === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'get: the work item is required');
  let item: Buffer | null;
  try {
    item = await hubOf(sc.cell).doRaw('GET', '/api/v1/work-items/' + gostd.pathEscape(wi));
  } catch (e) {
    return answerHubErr(e);
  }
  let project: string | null = null;
  try {
    project = item === null ? null : (decode(ProjectOf, gostd.decodeGoString(item))?.project ?? '');
  } catch {
    project = null;
  }
  if (project !== sc.j.project) {
    return answerError(ERROR_CODES.ErrDaemonNotFound, `get: work item ${wi} not found in project ${sc.j.project}`);
  }
  return { status: 200, headers: { 'content-type': 'application/json' }, body: item ?? new Uint8Array(0) };
}

/**
 * Go hubList: the calling step's project's work items with AIHub's filters — each attrs filter `<path>=<value>` is
 * passed on as AIHub's attr=<path>:<value> (AIHub judges the path).
 */
async function hubList(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = decodeArgs(ListArgs, raw);
  const project = a.project ?? '';
  if (project !== '' && project !== sc.j.project) {
    return answerError(
      ERROR_CODES.ErrDaemonForbidden,
      `list: a step of ${sc.j.wi} lists project ${gostd.goQuote(sc.j.project)} only (asked for ${gostd.goQuote(project)})`,
    );
  }
  const q = new gostd.GoValues().set('project', sc.j.project);
  if (a.status) q.set('status', a.status);
  if (a.bundle) q.set('bundle', a.bundle);
  for (const f of a.attrs ?? []) {
    const i = f.indexOf('=');
    const path = i < 0 ? '' : f.slice(0, i);
    if (i < 0 || path === '') return answerError(ERROR_CODES.ErrDaemonBadInput, `list: --attr ${gostd.goQuote(f)} is not <path>=<value>`);
    q.add('attr', path + ':' + f.slice(i + 1));
  }
  if (BigInt(a.limit ?? 0) > 0n) q.set('limit', String(a.limit));
  let page: Buffer | null;
  try {
    page = await hubOf(sc.cell).doRaw('GET', '/api/v1/work-items?' + q.encode());
  } catch (e) {
    return answerHubErr(e);
  }
  return { status: 200, headers: { 'content-type': 'application/json' }, body: page ?? new Uint8Array(0) };
}

/**
 * Go recordWrites: records ops pending on the step round — each checked for its shape and the whitelist (an attrs
 * write's key too), given its id ("<call seq>.<n>"), the calling step's project (a file) or the owner message an
 * attrs write names; a file whose key the step round already has pending is that write (not recorded again); a
 * key:<K> reference must name a file of the step round recorded before it. One defect refuses the whole call —
 * nothing is recorded. No op at all (an empty batch) records nothing and is answered ok. After the dispatch handed
 * off, nothing more is recorded.
 */
async function recordWrites(sc: StepCall, ops: stepcall.Op[], allowed: ReadonlySet<string>): Promise<EngineResponse> {
  const j = sc.j;
  let lines: stepcall.Line[];
  try {
    lines = await stepcall.read(j.capsuleDir);
  } catch (e) {
    return answerError(ERROR_CODES.ErrDaemonInternal, 'hub: ' + (e as Error).message);
  }
  const prev = stepcall.handoffOf(lines, j.step, j.attempt);
  if (prev !== null) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      `hub: this dispatch already handed off ${prev.handoff?.status ?? ''} (call ${prev.call ?? 0}): a write recorded now would never be made`,
    );
  }
  const files = new Map<string, string>(); // key → the id of the step round's pending file
  for (const op of stepcall.pendingOps(lines, j.step, sc.call.round ?? 0)) if (op.verb === stepcall.HubFile) files.set(op.key ?? '', op.id ?? '');
  const recorded: stepcall.Op[] = [];
  const ids: string[] = [];
  let keys: Set<string> | null = null;
  for (let i = 0; i < ops.length; i++) {
    let op: stepcall.Op = { ...ops[i]!, verb: ops[i]!.verb ?? '' };
    const at = ops.length > 1 ? `op ${i + 1}: ` : '';
    if (!allowed.has(op.verb) && stepcall.isHubWrite(op.verb) && op.verb !== stepcall.HubBatch) {
      return answerError(
        ERROR_CODES.ErrDaemonForbidden,
        `hub: ${at}${op.verb} refused: step ${j.step} may not call it (the step's hub whitelist: ${verbList(allowed)})`,
      );
    }
    const id = `${sc.call.seq}.${i + 1}`;
    op.id = id;
    delete op.project;
    delete op.owner_message;
    if (op.verb === stepcall.HubFile) op.project = j.project;
    const defect = stepcall.checkOp(op);
    if (defect !== null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'hub: ' + at + defect.message);
    if (op.verb === stepcall.HubAttrs && reservedAttrKeys.includes(op.name ?? '')) {
      return answerError(
        ERROR_CODES.ErrDaemonForbidden,
        `hub: ${at}attrs refused: ${gostd.goQuote(op.name ?? '')} is a reserved attrs key the daemon or AIHub writes itself, never a step (whatever the lane's hub.attrs says)`,
      );
    }
    if (op.verb === stepcall.HubAttrs && op.name === 'known_red' && knownRedWaived(op.value)) {
      return answerError(
        ERROR_CODES.ErrDaemonForbidden,
        `hub: ${at}attrs refused: known_red.waived is a maintainer's waiver (pf file release waive), never a step's`,
      );
    }
    if (op.verb === stepcall.HubAttrs) {
      keys ??= await stepHubKeys(sc);
      if (!keys.has(op.name ?? '')) {
        return answerError(
          ERROR_CODES.ErrDaemonForbidden,
          `hub: ${at}attrs refused: step ${j.step} may not write attrs key ${gostd.goQuote(op.name ?? '')} (the step's hub.attrs: ${keyList(keys)})`,
        );
      }
      if (op.per_owner) {
        const bound = await ownerMessage(sc, at, op);
        if ('answer' in bound) return bound.answer;
        op = bound.op;
      }
    }
    for (const k of stepcall.keyRefs(op)) {
      if (!files.has(k)) {
        return answerError(
          ERROR_CODES.ErrDaemonBadInput,
          `hub: ${at}${stepcall.KeyRefPrefix}${k} names no file of this step round recorded before it (file it first, with --key ${k})`,
        );
      }
    }
    if (op.verb === stepcall.HubFile) {
      const filed = files.get(op.key ?? '');
      if (filed !== undefined) {
        ids.push(filed);
        continue; // the same ticket: recorded once
      }
      files.set(op.key ?? '', id);
    }
    recorded.push(op);
    ids.push(id);
  }
  sc.pending = recorded.length > 0 ? recorded : null;
  let note = 'recorded pending: written in order only when this step round hands off done; dropped otherwise';
  if (ops.length === 0) note = 'nothing to record: the ops file names no write (a recorded no-op)';
  return answerJSON(200, marshal(go.any, { call: sc.call.seq, pending: ids, note }));
}

/**
 * Go ownerMessage: binds an attrs write to the owner message it names (op's per_owner): an owner message to the
 * calling step in its current round (driver.OwnerMessagesOfRound, the record a hand-off's --per-owner is checked
 * against), else the call is refused. The write carries the message's words verbatim, its writer ("owner" when the
 * record names none) and its stamp; the words are copied, never read.
 */
async function ownerMessage(sc: StepCall, at: string, op: stepcall.Op): Promise<{ op: stepcall.Op } | { answer: EngineResponse }> {
  const j = sc.j;
  let asks: capsule.AskLine[];
  try {
    asks = await capsule.readAsks(j.capsuleDir);
  } catch (e) {
    return { answer: answerError(ERROR_CODES.ErrDaemonInternal, 'hub: ' + (e as Error).message) };
  }
  let msg: capsule.AskLine | null = null;
  for (const m of sc.deps.driver.ownerMessagesOfRound(asks, j.step, sc.stepRecord())) if ((m.at ?? '') === op.per_owner) msg = m;
  if (msg === null) {
    return {
      answer: answerError(
        ERROR_CODES.ErrDaemonBadInput,
        `hub: ${at}attrs refused: --per-owner ${op.per_owner} names no owner message to step ${j.step} in its current round (runtime-state/asks.jsonl: the reply and message lines of this step since the round opened)`,
      ),
    };
  }
  return { op: { ...op, owner_message: { words: msg.text ?? '', by: msg.by || 'owner', at: msg.at ?? '' } } };
}

/** JSON values equal as Go's reflect.DeepEqual compares two decoded interface{} values (absent = nil). */
function deepEqualJSON(a: unknown, b: unknown): boolean {
  a ??= null;
  b ??= null;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqualJSON(x, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqualJSON((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The pin a bind of project's work item to lane writes (the Cell's lanePin); null when none resolves. */
export type LanePinOf = (project: string, lane: string) => Promise<api.LanePin | null>;

/** The client the sink writes through: the Cell's (Go stepHubSink.client). */
type SinkHub = Pick<AihubClient, 'listWorkItems' | 'createWorkItem' | 'writeAttrs' | 'getWorkItem'> & Partial<Pick<AihubClient, 'createWorkItemStamped'>>;

/**
 * stepFileSource: the source a step's filing is stamped with — ai, save a step whose hub.attrs lists claim_for (the
 * step that names who fixes what it found) on a work item a schedule filed: its filings keep the schedule's source.
 * A work item that cannot be read is ai too. The stamp is the station's: AIHub takes it off the signed create only.
 */
export async function stepFileSource(hub: Pick<AihubClient, 'getWorkItem'>, wi: string, declaresClaimFor: boolean): Promise<string> {
  if (!declaresClaimFor) return wistatus.SourceAI;
  try {
    const item = await hub.getWorkItem(wi);
    const source = item?.source ?? '';
    return source.startsWith(wistatus.SourceSchedulePrefix) ? source : wistatus.SourceAI;
  } catch {
    return wistatus.SourceAI;
  }
}

/**
 * Go stepHubSink: the station's binding of the pending-writes executor — AIHub's routes on the Cell's own client: a
 * work item filed idempotently by its key's body line (fileKeyed), and the signed attrs write, tolerating its own
 * repeat.
 */
export function stepHubSink(hub: SinkHub | StepHub | null, lanePin: LanePinOf | null = null, sourceOf: ((step: string) => Promise<string>) | null = null): Sink {
  const client = (): SinkHub => {
    if (hub === null) throw new Error("this daemon's aihub client cannot make a step's hub writes");
    return hub;
  };
  return {
    // a step's filing pins its lane as the station's create proxy does (dev.31 REG-HOST; none resolves: no pin)
    async file(_signal, op, step) {
      const pin = lanePin === null || !op.lane ? null : await lanePin(op.project ?? '', op.lane).catch(() => null);
      const source = sourceOf === null ? '' : await sourceOf(step);
      return fileKeyed(client(), op.project ?? '', op.lane ?? '', op.key ?? '', op.goal ?? '', op.content ?? '', op.priority ?? '', op.labels ?? null, pin, source);
    },
    /**
     * Writes op's attrs key through AIHub's signed PATCH /work-items/{id}/attrs. A fence refusal (CORE-409) whose
     * key already holds the value written — a resumed round repeating a write that was made before its execution
     * was recorded — is no failure.
     */
    async attrs(_signal, op) {
      const c = client();
      const req: { key: string; value: unknown; if?: Record<string, unknown> | null; owner_message?: typeof op.owner_message } = {
        key: op.name ?? '',
        value: op.value,
        owner_message: op.owner_message ?? null,
      };
      const fence = op.if ?? null;
      if (fence !== null && Object.keys(fence).length > 0) {
        req.if = {};
        for (const [path, v] of Object.entries(fence)) {
          try {
            req.if[path] = new GoRawJSON(marshal(go.any, v));
          } catch (e) {
            throw new WrappedError(`attrs: --if ${path}: `, e);
          }
        }
      }
      try {
        await c.writeAttrs(op.target ?? '', req as Parameters<SinkHub['writeAttrs']>[1]);
        return;
      } catch (err) {
        const ae = asPfError(err);
        if (ae === null || ae.code !== ERROR_CODES.ErrCoreConflict) throw err;
        let cur;
        try {
          cur = await c.getWorkItem(op.target ?? '');
        } catch {
          throw err;
        }
        let want: unknown;
        try {
          want = decode(go.any, op.value instanceof GoRawJSON ? op.value.text : '');
        } catch {
          throw err;
        }
        if (deepEqualJSON(cur.attrs?.[op.name ?? ''], want)) return;
        throw err;
      }
    },
  };
}

