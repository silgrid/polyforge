import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { api, protocol } from '@polyforge/contract/host';
import type { Guard } from '@polyforge/execution';
import type { AihubClient } from '@polyforge/hub';
import { errorText, PfError } from '@polyforge/kernel';
import type { Sessions } from '@polyforge/session/service';
import { owner } from '../services.ts';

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
  return { work_item: wi, known: true, job: { status: run.status }, execution: { workflow_status: run.status,
    current_step: run.step, updated_at: history.at(-1)?.at, steps,
    declared_steps: run.lane.header.steps.map(step => ({ id: step.id, on_fail: null, skippable: true })) },
    events: history.filter(entry => entry.seq > since).map(({ seq, at, change }) => ({ seq, at, kind: change.kind, body: change })), last_seq: run.seq };
}

export function transcript(guard: Guard, sessions: Sessions, wi: string, query: URLSearchParams): protocol.TranscriptAnswer {
  const run = guard.get(wi);
  const dispatches: protocol.TranscriptDispatch[] = [];
  const entries: protocol.TranscriptEntry[] = [];
  const spawns: number[] = [];
  const step = query.get('step') || undefined, round = Number(query.get('round')) || undefined, wanted = Number(query.get('spawn')) || undefined;
  for (const { at, change } of guard.ledger(wi)) {
    if (change.kind !== 'step.started') continue;
    const session = sessions.store.sessions.get(change.session);
    const spawn = dispatches.length + 1;
    const n = dispatches.filter(d => d.step === change.step).length + 1;
    dispatches.push({ spawn, step: change.step, round: n, harness: session?.harness ?? '', started_at: at,
      running: change.session === run.session, missing: !session });
    if (!session || (step && step !== change.step) || (round && round !== n) || (wanted && spawn !== wanted)) continue;
    spawns.push(spawn);
    for (const row of sessions.history(owner, { id: session.id, tail: 10000 }).rows) {
      entries.push({ seq: entries.length + 1, spawn, kind: row.kind, role: row.kind === 'message' ? row.message.role : row.kind,
        text: row.kind === 'message' ? row.message.text : JSON.stringify(row) });
    }
  }
  const after = Number(query.get('after')) || 0;
  const page = entries.slice(after, after + (Number(query.get('limit')) || 100));
  return { work_item: wi, dispatches, selection: { step, round, spawn: wanted, spawns }, entries: page, after,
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

export async function queryLoop(client: AihubClient, machine: string, root: string, guard: Guard, signal: AbortSignal, log: (message: string) => void) {
  while (!signal.aborted) {
    try {
      const inbox = await client.inbox('queries', 25000);
      for (const q of inbox.queries ?? []) {
        if (signal.aborted) return;
        const body: api.QueryAnswerBody = { holder_machine: machine };
        try {
          if (q.kind === 'artifact') body.artifact = await readArtifact(root, guard, q.work_item, q.artifact_path ?? '');
          else body.snapshot = snapshot(guard, q.work_item);
        } catch (error) { body.error = { code: 'CORE-404', detail: errorText(error) }; }
        await client.answerQuery(q.id, body);
      }
    } catch (error) {
      log(errorText(error));
      await sleep(1000, undefined, { signal }).catch(() => {});
    }
  }
}
