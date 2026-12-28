import { existsSync, readFileSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { api, Identity, protocol } from '@polyforge/contract/host';
import type { Guard } from '../index.ts';
import { AihubTransportError, type AihubClient } from '@polyforge/hub';
import { stepOriginRefusal } from '@polyforge/identity';
import { asPfError, errorText, GoRawJSON, PfError, write } from '@polyforge/kernel';
import type { Sessions } from '@polyforge/session/service';
import type { FrozenSettings } from '@polyforge/workspace';

// the engine turns and the history are read as this owner
const owner = { kind: 'user' } as const;

// Keep the last event outside the capsule: watch must still answer after quarantine.
export function releaseEvents(dataDir: string) {
  const path = (wi: string) => join(dataDir, 'events', `${encodeURIComponent(wi)}.release.json`);
  return {
    record(wi: string, last: number, missing: boolean) {
      const kind = missing ? 'work_item_gone' : 'session_released';
      const event = { at: new Date().toISOString(), kind, work_item: wi, seq: last + 1 };
      write(path(wi), Buffer.from(JSON.stringify(event)), 0o600);
    },
    snapshot(wi: string, after = 0): protocol.WatchSnapshot {
      const file = path(wi);
      if (!existsSync(file)) return { work_item: wi, known: false, events: [], last_seq: 0 };
      const event = JSON.parse(readFileSync(file, 'utf8'));
      return { work_item: wi, known: true, events: event.seq > after ? [event] : [], last_seq: event.seq };
    },
  };
}

export function snapshot(guard: Guard, wi: string, since = 0): protocol.WatchSnapshot {
  const run = guard.get(wi);
  const history = guard.ledger(wi);
  const steps: Record<string, protocol.WatchStep> = {};
  for (const { change, at } of history) {
    if (change.kind === 'step.started') steps[change.step] = { status: 'running', started_at: at };
    if (change.kind === 'decision') {
      const step = Object.entries(steps).find(([, step]) => step.status === 'running');
      if (step) step[1].status = change.action;
    }
  }
  const declared = run.lane.header.steps.map(({ id, run }) => ({ id, on_fail: null, skippable: run === 'session' }));
  // A skip setting is still reversible until the butler finishes without dispatching the step.
  if (run.status === 'done') {
    const settings: Pick<FrozenSettings, 'step'> = run.settings;
    for (const { id, skippable } of declared) {
      if (skippable && settings.step?.[id]?.skip && !steps[id]) steps[id] = { status: 'skipped' };
    }
  }
  return { work_item: wi, slug: typeof run.lane.slug === 'string' ? run.lane.slug : undefined, known: true, job: { status: run.status }, execution: { workflow_status: run.status,
    current_step: run.step, updated_at: history.at(-1)?.at, steps, declared_steps: declared },
    events: history.filter(entry => entry.seq > since).map(({ seq, at, change }) => ({ seq, at, kind: change.kind, body: change })), last_seq: run.seq };
}

// Share successful relays within one hub to stay under its query budget, never across connections.
type Progress = { status: string; updated: string; expires: number; snapshot: protocol.WatchSnapshot };
const progress = new WeakMap<AihubClient, Map<string, Progress>>();

export async function remoteWatch(client: AihubClient, who: Identity, local: protocol.WatchSnapshot, after: number, resolved?: api.WorkItem) {
  const wi = local.work_item;
  const refusal = stepOriginRefusal('GET', `/jobs/${wi}/watch`, who);
  if (refusal) throw new PfError('DAEMON-403', refusal);
  try {
    const item = resolved ?? await client.getWorkItem(wi);
    if (who.kind !== 'user' && who.claims.project && who.claims.project !== item.project) throw new PfError('AUTH-403', 'Wrong project');
    const cache = progress.get(client) ?? new Map<string, Progress>();
    const hit = cache.get(wi);
    if (hit && (hit.expires <= Date.now() || hit.status !== item.status || hit.updated !== item.updated_at)) cache.delete(wi);
    if (!['running', 'paused', 'wrapping', 'parked'].includes(item.status)) return local;
    let snap = cache.get(wi)?.snapshot;
    if (!snap) {
      const answer = await client.progressQuery(wi, '');
      if (answer.local || !(answer.snapshot instanceof GoRawJSON)) return local;
      snap = JSON.parse(answer.snapshot.text);
      if (!snap?.known || snap.work_item !== wi) return local;
      snap.holder_machine = answer.holder_machine;
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(wi, { status: item.status, updated: item.updated_at, expires: Date.now() + 10_000, snapshot: snap });
      progress.set(client, cache);
    }
    return { ...snap, events: snap.events?.filter(event => (event.seq ?? 0) > after) ?? [] };
  } catch (error) {
    if (asPfError(error)?.code === 'CORE-404' || error instanceof AihubTransportError) return local;
    throw error;
  }
}

export function transcript(guard: Guard, sessions: Sessions, wi: string, query: URLSearchParams): protocol.TranscriptAnswer {
  const run = guard.list().find(r => r.wi === wi);
  if (!run) throw new PfError('CORE-404', `No local run for ${wi}`);
  const dispatches: protocol.TranscriptDispatch[] = [];
  const ids: string[] = [];
  const entries: protocol.TranscriptEntry[] = [];
  function number(key: string, fallback: number, max = Number.MAX_SAFE_INTEGER) {
    const value = query.get(key);
    if (value === null) return fallback;
    if (!/^\d+$/.test(value) || Number(value) > max || (!Number(value) && key !== 'after')) throw new PfError('DAEMON-400', `Invalid ${key}`);
    return Number(value);
  }
  const after = number('after', 0), limit = number('limit', 200, 1000), maxChars = number('max_chars', 4000, 65536);
  const wanted = number('spawn', 0) || undefined;
  let step = query.get('step') || undefined, round = number('round', 0) || undefined;
  if ((wanted && (step || round)) || (round && !step)) throw new PfError('DAEMON-400', 'Conflicting transcript selectors');
  let turn = 0;
  for (const { at, change } of guard.ledger(wi)) {
    if (['decision', 'run.resumed', 'step.started', 'tool.started'].includes(change.kind)) turn++;
    if (change.kind !== 'step.started') continue;
    const session = sessions.store.sessions.get(change.session);
    const resume = ids.includes(change.session);
    ids.push(change.session);
    dispatches.push({ spawn: ids.length, step: change.step, round: turn, harness: session?.harness ?? 'unknown', started_at: at,
      resume, running: change.session === run.session, missing: !session });
  }
  if (!wanted) {
    step ??= dispatches.at(-1)?.step;
    round ??= dispatches.findLast(row => row.step === step)?.round;
  }
  const selected = dispatches.filter(row => wanted ? row.spawn === wanted : row.step === step && row.round === round);
  for (const { spawn, missing } of selected) {
    if (missing) continue;
    const id = ids[spawn - 1];
    const append = (row: Omit<protocol.TranscriptEntry, 'seq' | 'spawn'>) => {
      const field = row.input === undefined ? 'text' : 'input';
      const chars = Array.from(row[field] ?? '');
      if (chars.length > maxChars) {
        row[field] = chars.slice(0, maxChars).join('');
        row.full_chars = chars.length;
        row.truncated = true;
      }
      entries.push({ ...row, seq: entries.length + 1, spawn });
    };
    for (const row of sessions.history(owner, { id, tail: Number.MAX_SAFE_INTEGER }).rows) {
      if (row.kind === 'tool') {
        const { key: tool_call_id, name: tool, args, result, status } = row.tool;
        append({ kind: 'tool_call', role: 'assistant', tool, tool_call_id, input: JSON.stringify(args ?? {}) });
        if (result !== undefined) append({ kind: 'tool_result', role: 'tool', tool, tool_call_id, text: result, is_error: status === 'error' });
      } else {
        const { text, timestamp } = row.kind === 'message' ? row.message : row.notice;
        append({ kind: 'text', role: row.kind === 'message' ? row.message.role : 'system', text,
          at: timestamp ? new Date(timestamp).toISOString() : undefined });
      }
    }
  }
  const page = entries.slice(after, after + limit);
  const selection = { step, round, spawn: wanted, spawns: selected.map(row => row.spawn) };
  return { work_item: wi, dispatches, selection, entries: page, after,
    next_after: after + page.length, total: entries.length, more: after + page.length < entries.length };
}

export async function readArtifact(root: string, guard: Guard, wi: string, path: string): Promise<api.ArtifactAnswer> {
  const run = guard.get(wi);
  if (!path.trim() || isAbsolute(path) || normalize(path).startsWith('..')) throw new PfError('CORE-400', 'Expected a relative artifact path');
  const dir = await realpath(join(root, run.wi, 'artifacts'));
  const target = await realpath(join(dir, path));
  if (!target.startsWith(dir + '/')) throw new PfError('CORE-400', 'Artifact outside capsule');
  const info = await lstat(target);
  if (!info.isFile()) throw new PfError('CORE-400', 'Expected a regular artifact');
  if (info.size > 4 << 20) throw new PfError('CORE-413', 'Artifact exceeds 4 MiB');
  return { work_item: run.wi, slug: '', status: run.status, path, content: await readFile(target) };
}

export type InboxMail = {
  faces(): string;
  /** Whether it is still coming up: until then a round is short, for the next one may ask for letters too. */
  starting(): boolean;
  receive(inbox: api.MachineInbox): Promise<void>;
  sync(): Promise<void>;
};

/** The one long poll of a connection: AIHub's queries, answered first, and the letters to this host's sessions. */
export async function inboxLoop(client: Pick<AihubClient, 'inbox' | 'answerQuery'>, machine: string, root: string, guard: Guard, signal: AbortSignal,
  log: (message: string) => void, mail?: InboxMail) {
  let failure = '', online = true;
  while (!signal.aborted) {
    try {
      const inbox = await client.inbox(mail?.faces() ?? 'queries', mail?.starting() ? 1000 : 25000)
        .catch(error => { online = false; throw error; });
      if (!online) {
        log('AIHub 连上了');
        online = true;
        failure = '';
      }
      for (const q of inbox.queries ?? []) {
        if (signal.aborted) return;
        const body: api.QueryAnswerBody = { holder_machine: machine };
        try {
          if (q.kind === 'artifact') body.artifact = await readArtifact(root, guard, q.work_item, q.artifact_path ?? '');
          else body.snapshot = snapshot(guard, q.work_item);
        } catch (error) { body.error = { code: 'CORE-404', detail: errorText(error) }; }
        await client.answerQuery(q.id, body);
      }
      if (signal.aborted) return;
      await mail?.receive(inbox);
      void mail?.sync().catch(error => log(errorText(error)));
      failure = '';
    } catch (error) {
      const text = errorText(error);
      if (text !== failure) log(text);
      failure = text;
      await sleep(1000, undefined, { signal }).catch(() => {});
    }
  }
}
