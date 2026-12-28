import { diagnosticString as quoted } from '@polyforge/kernel';
import { stepArgs, type ArgSpec } from '../request.ts';
import { hubFields } from './hub-data.ts';
import { type AihubClient } from '@polyforge/hub';
import { GoRawJSON } from '@polyforge/kernel';
import { ERROR_CODES, encodeDocument, type api, wistatus } from '@polyforge/contract/host';
import { WrappedError, asPfError } from '@polyforge/kernel';

import * as stepcall from './ops.ts';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerErrorOf, answerJSON } from '@polyforge/contract/host';
import { fileKeyed } from './keyedfile.ts';
import type { StepCall } from './stepcall.ts';
import type { StepHub } from './types.ts';

/**
 * No step writes these, whatever its hub.attrs lists: the holding daemon's current step and AIHub's parked seal.
 * claim_for is a step's only when its lane lists it in that step's hub.attrs.
 */
const reservedAttrKeys: readonly string[] = [wistatus.CurrentStepKey, 'parked_seal'];

function sprintList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/** In HubVerbs order; "none" when empty. */
function verbList(allowed: ReadonlySet<string>): string {
  const out = stepcall.HubVerbs.filter((v) => allowed.has(v));
  return out.length === 0 ? 'none' : sprintList(out);
}

/** Sorted; "none" when empty. */
function keyList(keys: ReadonlySet<string>): string {
  const out = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return out.length === 0 ? 'none' : sprintList(out);
}

/** What one hub op may carry; a value keeps its member's raw bytes. */
const OpArgs: ArgSpec = {
  verb: 'string', key: 'string', project: 'string', lane: 'string', goal: 'string', content: 'string',
  priority: 'string', labels: 'strings', relations: 'any', target: 'string', if: 'any',
  per_owner: 'string', owner_message: 'any', name: 'string', value: 'raw',
};
const BatchArgs: ArgSpec = { ops: { list: OpArgs } };

export async function hubVerb(sc: StepCall, verb: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const allowed = new Set(sc.grants.verbs);
  if (!stepcall.HubVerbs.includes(verb)) {
    return answerError(ERROR_CODES.ErrDaemonBadInput, `no hub verb ${quoted(verb)} (the verbs: ${stepcall.HubVerbs.join(', ')})`);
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
    case stepcall.HubBatch: {
      const ops = (stepArgs(raw, BatchArgs).ops ?? []) as stepcall.Op[];
      return recordWrites(sc, ops, allowed); // none: a recorded no-op
    }
  }
  const op = stepArgs(raw, OpArgs) as unknown as stepcall.Op;
  op.verb = verb;
  return recordWrites(sc, [op], allowed);
}

/** AIHub's typed refusal verbatim; anything else means the hub was not reached: DAEMON-503. */
function answerHubErr(err: unknown): EngineResponse {
  if (asPfError(err) === null) return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'aihub unreachable: ' + (err as Error).message);
  return answerErrorOf(err);
}

/** Another project's work item answers not found, whatever AIHub said. */
async function hubGet(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = stepArgs(raw, { wi: 'string' }) as { wi?: string };
  const wi = a.wi ?? '';
  if (wi === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'get: the work item is required');
  let item: Buffer | null;
  try {
    item = await sc.cell.hub.getWorkItemRaw(wi);
  } catch (e) {
    return answerHubErr(e);
  }
  let project: string | null = null;
  try {
    project = item === null ? null : (hubFields(item, ['project']).project ?? '');
  } catch {
    project = null;
  }
  if (project !== sc.j.project) {
    return answerError(ERROR_CODES.ErrDaemonNotFound, `get: work item ${wi} not found in project ${sc.j.project}`);
  }
  return { status: 200, headers: { 'content-type': 'application/json' }, body: item ?? new Uint8Array(0) };
}

/** Each attrs filter `<path>=<value>` goes on as attr=<path>:<value>; AIHub judges the path. */
async function hubList(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = stepArgs(raw, { project: 'string', status: 'string', bundle: 'string', attrs: 'strings', limit: 'int' }) as {
    project?: string; status?: string; bundle?: string; attrs?: string[] | null; limit?: number | bigint;
  };
  const project = a.project ?? '';
  if (project !== '' && project !== sc.j.project) {
    return answerError(
      ERROR_CODES.ErrDaemonForbidden,
      `list: a step of ${sc.j.wi} lists project ${quoted(sc.j.project)} only (asked for ${quoted(project)})`,
    );
  }
  const attrs: string[] = [];
  for (const f of a.attrs ?? []) {
    const i = f.indexOf('=');
    const path = i < 0 ? '' : f.slice(0, i);
    if (i < 0 || path === '') return answerError(ERROR_CODES.ErrDaemonBadInput, `list: --attr ${quoted(f)} is not <path>=<value>`);
    attrs.push(path + ':' + f.slice(i + 1));
  }
  let page: Buffer | null;
  try {
    page = await sc.cell.hub.listWorkItemsFilteredRaw({ project: sc.j.project, status: a.status, bundle: a.bundle, attrs, limit: a.limit });
  } catch (e) {
    return answerHubErr(e);
  }
  return { status: 200, headers: { 'content-type': 'application/json' }, body: page ?? new Uint8Array(0) };
}

/**
 * Records ops as pending writes of the step round. One defect refuses the whole call and nothing is recorded; an empty
 * batch is answered ok. A file whose key the round already has pending is that write. A key:<K> reference must name a file
 * recorded before it in the round. After the dispatch handed off nothing more is recorded.
 */
async function recordWrites(sc: StepCall, ops: stepcall.Op[], allowed: ReadonlySet<string>): Promise<EngineResponse> {
  const j = sc.j;
  const files = new Map<string, string>(); // key → the id of the step round's pending file
  for (const op of sc.previous) if (op.verb === stepcall.HubFile) files.set(op.key ?? '', op.id ?? '');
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
        `hub: ${at}attrs refused: ${quoted(op.name ?? '')} is a reserved attrs key the daemon or AIHub writes itself, never a step (whatever the lane's hub.attrs says)`,
      );
    }
    if (op.verb === stepcall.HubAttrs) {
      keys ??= new Set(sc.grants.attrs);
      if (!keys.has(op.name ?? '')) {
        return answerError(
          ERROR_CODES.ErrDaemonForbidden,
          `hub: ${at}attrs refused: step ${j.step} may not write attrs key ${quoted(op.name ?? '')} (the step's hub.attrs: ${keyList(keys)})`,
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
  return answerJSON(200, encodeDocument({ call: sc.call.seq, pending: ids, note }));
}

async function ownerMessage(sc: StepCall, at: string, op: stepcall.Op): Promise<{ op: stepcall.Op } | { answer: EngineResponse }> {
  const { wi, step, project, attempt, session } = sc.j;
  const msg = await sc.cell.message?.(op.per_owner!, project);
  const dispatch = msg?.dispatch;
  const formal = msg !== undefined && msg.from === 'owner' && (msg.source === undefined || msg.source === 'user') &&
    (msg.project === undefined || msg.project === project) &&
    (msg.workItem === undefined || msg.workItem === wi) &&
    (msg.step === undefined || msg.step === step) &&
    msg.ref?.wi === wi && (!msg.ref.step || msg.ref.step === step) && msg.at >= sc.started &&
    (dispatch?.step === undefined || dispatch.step === step) &&
    (dispatch?.round === undefined || dispatch.round === attempt) &&
    (dispatch?.session === undefined || session === undefined || dispatch.session === session);
  if (!formal || !msg) {
    return { answer: answerError(ERROR_CODES.ErrDaemonBadInput, `hub: ${at}attrs refused: --per-owner ${op.per_owner} names no owner message to step ${step} in its current round`) };
  }
  return { op: { ...op, owner_message: { words: msg.text, by: msg.by || 'owner', at: msg.at } } };
}

/** Absent equals null. */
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

type SinkHub = Pick<AihubClient, 'listWorkItems' | 'createWorkItem' | 'writeAttrs' | 'getWorkItem'> & Partial<Pick<AihubClient, 'createWorkItemStamped'>>;

/**
 * What a step files is ai, except from a step whose hub.attrs lists claim_for (it names who fixes what it found) on a work
 * item the butler filed: those fixes are the butler's too. A work item that cannot be read counts as ai. AIHub takes this
 * stamp from the signed create only.
 */
export async function stepFileSource(hub: Pick<AihubClient, 'getWorkItem'>, wi: string, declaresClaimFor: boolean): Promise<string> {
  if (!declaresClaimFor) return wistatus.SourceAI;
  try {
    const item = await hub.getWorkItem(wi);
    const source = item?.source ?? '';
    return source === wistatus.SourceButler ? source : wistatus.SourceAI;
  } catch {
    return wistatus.SourceAI;
  }
}

export function stepHubSink(hub: SinkHub | StepHub, sourceOf: ((step: string) => Promise<string>) | null = null) {
  const client = (): SinkHub => hub;
  return {
    async file(_signal: AbortSignal | null, op: stepcall.Op, step: string) {
      const source = sourceOf === null ? '' : await sourceOf(step);
      return fileKeyed(client(), op.project ?? '', op.lane ?? '', op.key ?? '', op.goal ?? '', op.content ?? '', op.priority ?? '', op.labels ?? null, source, op.relations ?? null);
    },
    /**
     * A fence refusal (CORE-409) whose key already holds the value is no failure: a resumed round repeats a write that was
     * made before its execution was recorded.
     */
    async attrs(_signal: AbortSignal | null, op: stepcall.Op, _step?: string) {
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
            req.if[path] = new GoRawJSON(encodeDocument(v));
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
          want = JSON.parse(op.value instanceof GoRawJSON ? op.value.text : '');
        } catch {
          throw err;
        }
        if (deepEqualJSON(cur.attrs?.[op.name ?? ''], want)) return;
        throw err;
      }
    },
  };
}
