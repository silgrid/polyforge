import { join } from 'node:path';
import { writeAsync } from '@polyforge/kernel';
import { stepInjection } from '@polyforge/memory';
import { recallSnapshot } from './memface.ts';
import type { AihubClient } from '@polyforge/hub';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { ERROR_CODES, LandingRecordAttr, type EngineResponse } from '@polyforge/contract/host';
import { notTurnMessage, type Guard, type Run } from '../guard/index.ts';
import { stepArgs } from '../request.ts';
import { append, rows } from '../tools/records.ts';
import { frozenLane } from '../tools/snapshot.ts';
import type { ProjectSettings } from '../tools/index.ts';
import type { StepServices } from '../tools/step.ts';
import { envVerb } from './stepenvdeploy.ts';
import { hubVerb, stepFileSource, stepHubSink } from './stephub.ts';
import { followupVerb } from './stepfollowup.ts';
import { noteVerb } from './stepnote.ts';
import { forwardMemoryRead, forwardMemorySearchQuery, stepRememberAs, type StepRememberRequest } from './stepmem.ts';
import { isHubWrite, resolveRefs, type Op } from './ops.ts';
import type { StepHubContext, StepJob } from './types.ts';

export type ProductionSteps = StepHubContext & { root: string; guard: Guard; hub: AihubClient };
type Line = { kind: 'call' | 'result'; seq: number; at: string; round: number; step: string; verb: string;
  args?: string; outcome?: string; error?: string; code?: string; call?: number; pending?: Op[] };
export type StepCall = {
  cell: ProductionSteps; j: StepJob; started: string; call: Line;
  grants: { verbs: string[]; attrs?: string[] }; previous: Op[]; pending?: Op[] | null;
};

function log(dir: string) { return join(dir, 'step-calls.jsonl'); }
export function calls(dir: string) {
  const lines = rows<Line>(log(dir));
  for (const line of lines) for (const op of line.pending ?? []) {
    if (op.value) op.value = new GoRawJSON(op.value.text);
  }
  return lines;
}
function writes(lines: Line[], round: number) {
  return lines.filter(l => l.round === round && l.outcome === 'ok').flatMap(l => l.pending ?? []);
}

function notTurn(sc: StepCall): PfError {
  const current = sc.cell.guard.get(sc.j.wi).step;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, notTurnMessage(sc.j.step, current));
}

async function serve(sc: StepCall, verb: string, args: GoRawJSON): Promise<EngineResponse> {
  const write = verb === 'remember' || verb === 'env.deploy' || verb === 'followup.add' ||
    (verb.startsWith('hub.') && isHubWrite(verb.slice(4)));
  if (sc.j.attempt === 0 && write) throw notTurn(sc);
  switch (verb) {
    case 'recall': return recallVerb(sc, args);
    case 'memory.show': {
      const { id } = stepArgs(args, { id: 'string' }) as { id?: string };
      if (!id?.trim()) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'memory show: the memory id is required');
      return forwardMemoryRead(sc.cell, id, sc.j.project);
    }
    case 'remember': return stepRememberAs(sc.cell, sc.j, stepArgs(args, {
      Type: 'string', Title: 'string', Content: 'string', Project: 'string', Tags: 'strings', work_item: 'string',
    }) as StepRememberRequest);
    case 'env.deploy': return envVerb(sc, args);
    case 'note.add': case 'note.mark': case 'note.list': return noteVerb(sc, verb, args);
    case 'followup.add': case 'followup.list': return followupVerb(sc, verb, args);
    default:
      if (verb.startsWith('hub.')) return hubVerb(sc, verb.slice(4), args);
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb "${verb}" (the verbs: handoff, recall, memory.show, remember, hub, env.deploy, note, followup)`);
  }
}

async function answered(sc: StepCall): Promise<unknown> {
  const { call } = sc;
  let outcome = 'failed', code: string | undefined, error: string | undefined;
  try {
    const answer = await serve(sc, call.verb, new GoRawJSON(call.args!));
    const text = Buffer.from(answer.body).toString('utf8');
    const value = text && JSON.parse(text);
    if (answer.status >= 300) {
      outcome = answer.status < 500 ? 'refused' : 'failed';
      throw new PfError(value.code, value.detail);
    }
    outcome = 'ok';
    return value;
  } catch (err) {
    error = String(err);
    if (err instanceof PfError) {
      code = err.code;
      if (err.httpStatus < 500) outcome = 'refused';
    }
    throw err;
  } finally {
    append(log(sc.j.capsuleDir), { kind: 'result', seq: call.seq + 1, call: call.seq, step: call.step, round: call.round, verb: call.verb,
      at: new Date().toISOString(), outcome, error, code,
      pending: sc.pending?.map(op => (op.value ? { ...op, value: { text: op.value.text } } : op)) });
  }
}

export function productionSteps(cell: ProductionSteps): StepServices {
  const invoke: NonNullable<StepServices['call']> = async (scope, verb, args, signal) => {
    const { wi, project, step, round, session } = scope;
    const answer = await cell.guard.withStep(wi, session, async run => {
      signal?.throwIfAborted();
      const capsuleDir = join(cell.root, wi);
      const view = cell.guard.view(session);
      if (!view || view.wi !== wi || view.step !== step || view.round !== round) {
        throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'The run ledger does not name the calling dispatch');
      }
      const started = round === 0 ? undefined : cell.guard.ledger(wi).findLast(e => e.change.kind === 'step.started');
      const woken = round === 0 ? cell.guard.members(wi).woken[step] : undefined;
      if (round === 0) {
        if (woken?.session !== session) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'The run ledger does not name the calling dispatch');
      } else if (started?.change.kind !== 'step.started' || started.change.session !== session || started.change.step !== step) {
        throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'The run ledger does not name the calling dispatch');
      }
      const at = round === 0 ? woken!.at : started!.at;
      const model = round === 0 ? woken!.model ?? '' : started?.change.kind === 'step.started' ? started.change.model ?? '' : '';
      const raw = JSON.stringify(args);
      let lines: Line[], call: Line;
      try {
        lines = calls(capsuleDir);
        call = { kind: 'call', seq: lines.length + 1, at: new Date().toISOString(), round, step, verb, args: raw };
        append(log(capsuleDir), call);
      } catch (error) {
        throw new PfError(ERROR_CODES.ErrDaemonInternal, `Call was not run: ${error}`);
      }
      const grants = frozenLane(run.lane).header.steps.find(s => s.id === step)?.hub ?? { verbs: [] };
      const j = { wi, project, step, attempt: round, capsuleDir, session, slug: String(run.lane.slug ?? ''), model };
      const sc: StepCall = { j, cell, started: at, call, grants, previous: writes(lines, round) };
      // A deploy runs for minutes and changes nothing this queue owns: the owner's pause does not wait for it.
      if (verb === 'env.deploy') return () => answered(sc);
      const value = await answered(sc);
      return () => value;
    });
    return answer();
  };
  async function flush(run: Run) {
    const { wi, step, round } = run;
    const pending = writes(calls(join(cell.root, wi)), round);
    const grants = frozenLane(run.lane).header.steps.find(s => s.id === step)?.hub;
    const sink = stepHubSink(cell.hub, () => stepFileSource(cell.hub!, wi, !!grants?.attrs?.includes('claim_for')));
    const refs = new Map<string, string>();
    for (const op of pending) {
      const resolved = resolveRefs(op, refs);
      if (op.verb === 'file') refs.set(op.key!, await sink.file(null, resolved, step));
      else await sink.attrs(null, resolved);
    }
  }
  async function prepare(wi: string, branch?: string, policy?: ProjectSettings['memory_policy']) {
    const dir = join(cell.root, wi);
    const item = await cell.hub.getWorkItem(wi);
    if (branch) {
      const items = await cell.hub.listChildren(wi);
      const children = (items ?? []).sort((a,b) => a.seq - b.seq).map(({id, slug, status, attrs}) =>
        ({ id, slug, status, landing: attrs?.[LandingRecordAttr] }));
      await writeAsync(join(dir, 'runtime-state/children.json'), Buffer.from(JSON.stringify({ version: 1, children })), 0o644);
    }
    const memory = await stepInjection({ dir, item, policy, recall: recallSnapshot(cell.hub) });
    return { slug: item.slug, memory };
  }
  return { call: invoke, flush, prepare };
}

async function recallVerb(sc: StepCall, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const a = stepArgs(raw, { q: 'string', type: 'string', match: 'string', tags: 'strings', limit: 'int' }) as {
    q?: string; type?: string; match?: string; tags?: string[] | null; limit?: number | bigint;
  };
  const q = new Map<string, string>([['q', a.q ?? '']]);
  if (a.type) q.set('type', a.type);
  if ((a.tags?.length ?? 0) > 0) q.set('tags', a.tags!.join(','));
  if (BigInt(a.limit ?? 0) > 0n) q.set('limit', String(a.limit));
  if (a.match) q.set('match', a.match);
  return forwardMemorySearchQuery(sc.cell, q, sc.j.project, 'a step of ' + sc.j.wi);
}
