// modes.test.ts — the auto switch, the submit queue and the station's state files (polyforge#286 dev.29 E4; Go:
// internal/polyforge/daemon/modes.go). The queue-level Go tests are ported by name (modes_test.go,
// b8_async_dispatch_test.go, restart_queue_test.go, autowave_b3_repro_test.go); the red-green slice is the replay of
// a submit-queue.json the Go daemon wrote (fixtures/go-submit-queue.json: e4xval, TZ=Asia/Shanghai, +08:00 stamps).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marshal, protocol, GoTyped } from '@polyforge/pf-core/contract';
import type { runtime } from '@polyforge/pf-engine/seams';
import {
  ErrShuttingDown,
  JobQueue,
  ModeCtl,
  OriginAuto,
  autoOffPurge,
  daemonStateFile,
  deferralBackoff,
  deferralMaxMs,
  loadDaemonState,
  loadPersistedQueue,
  persistDaemonState,
  persistQueue,
  queuePath,
  replaySubmitQueue,
  submitQueueFile,
  type ModesCell,
  type QEntry,
} from '@polyforge/pf-station/resources';

const FIXTURE = new URL('./fixtures/go-submit-queue.json', import.meta.url);
const T = { timeout: 20_000 };

function tempDir(t: { after(fn: () => void): void }): string {
  const d = mkdtempSync(join(tmpdir(), 'e4-modes-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const none = (): ReadonlySet<string> => new Set();

type Event = { wi: string; kind: string; body: unknown };

/** A Cell over dataDir: the queue persists there, the runtime answers held for the given states. */
function cellOf(dataDir: string, held: Record<string, string> = {}, max = 4): ModesCell & { events: Event[]; lines: string[] } {
  const events: Event[] = [];
  const lines: string[] = [];
  const q = new JobQueue(max, none);
  q.persist = (es) => persistQueue(dataDir, es);
  const rt: Pick<runtime.RuntimeFacade, 'info'> = {
    info: (wi) => (held[wi] === undefined ? null : ({ workItem: wi, state: held[wi] } as unknown as runtime.JobInfo)),
  };
  return {
    dataDir,
    modes: new ModeCtl(),
    q,
    rt,
    obs: { events: () => ({ append: async (wi, kind, body) => void events.push({ wi, kind, body }) }) },
    log: (l) => void lines.push(l),
    events,
    lines,
  };
}

function takeAll(q: JobQueue): string[] {
  const out: string[] = [];
  for (let e = q.take(); e !== null; e = q.take()) out.push(e.workItemID);
  return out;
}

// ---- the red-green slice: a Go-written queue replays -------------------------------------------------------------

test('replay: a Go-written submit-queue.json replays in place, rewritten byte for byte', T, async (t) => {
  const dir = tempDir(t);
  copyFileSync(FIXTURE, queuePath(dir));
  const c = cellOf(dir);
  c.modes.setAuto(true);
  await replaySubmitQueue(c);
  assert.deepEqual(c.events, []);
  assert.equal(c.q.lenPending(), 4);
  // ONE write, after the filter: every entry kept, in the file's order, every Go time text kept (+08:00, ns)
  assert.equal(readFileSync(queuePath(dir), 'utf8'), readFileSync(FIXTURE, 'utf8'));
  assert.equal(statSync(queuePath(dir)).mode & 0o777, 0o600);
  // urgent first, then FIFO among the normal ones (chat before auto), low last
  assert.deepEqual(takeAll(c.q), ['wi_urgent', 'wi_chat', 'wi_auto', 'wi_low']);
});

test('replay: the persisted fields ride the replayed entry (models, origin, submitted_at)', T, async (t) => {
  const dir = tempDir(t);
  copyFileSync(FIXTURE, queuePath(dir));
  const es = await loadPersistedQueue({ dataDir: dir });
  const urgent = es.find((e) => e.workItemID === 'wi_urgent')!;
  assert.deepEqual(urgent.models, ['anthropic/claude-x', 'openai/gpt-y']);
  assert.deepEqual(urgent.origin, { kind: 'chat', owner: 'usr_2' });
  assert.equal(urgent.priority, 'urgent');
  assert.equal(urgent.submittedAt, urgent.enqueuedAt);
  assert.match(urgent.submittedAt, /\+08:00$/);
  assert.equal(urgent.deferrals, 0);
});

// Go TestSubmitReplayDropsAutoOriginEntriesWhenAutoOff (the queue half)
test('TestSubmitReplayDropsAutoOriginEntriesWhenAutoOff', T, async (t) => {
  const dir = tempDir(t);
  copyFileSync(FIXTURE, queuePath(dir));
  const c = cellOf(dir); // a fresh Cell: auto off
  await replaySubmitQueue(c);
  assert.deepEqual(takeAll(c.q), ['wi_urgent', 'wi_chat', 'wi_low']);
  assert.equal(c.events.length, 1);
  const ev = c.events[0]!;
  assert.equal(ev.wi, 'wi_auto');
  assert.equal(ev.kind, 'submit_dropped');
  const body = ev.body as Record<string, unknown>;
  assert.equal(body['reason'], 'auto is off on this machine (only explicit pf submit replays)');
  // .UTC().Format(time.RFC3339Nano) of 19:25:07.90658064+08:00
  assert.equal(body['submitted_at'], '2026-12-04T11:25:07.90658064Z');
  assert.ok(body['origin'] instanceof GoTyped);
  assert.equal(marshal(protocol.Origin, (body['origin'] as GoTyped<protocol.Origin>).value), '{"kind":"auto"}');
  assert.deepEqual(c.lines, ['daemon: submit replay: wi_auto dropped: auto is off on this machine (only explicit pf submit replays)']);
  // the rewrite drops it, so it does not replay again
  assert.deepEqual(
    (await loadPersistedQueue({ dataDir: dir })).map((e) => e.workItemID),
    ['wi_low', 'wi_chat', 'wi_urgent'],
  );
});

// Go TestSubmitReplayNeverRunsClaimedElsewhere / replaySubmitQueue's held rule
test('replay: a work item the runtime holds is dropped, one still claiming is kept', T, async (t) => {
  const dir = tempDir(t);
  copyFileSync(FIXTURE, queuePath(dir));
  const c = cellOf(dir, { wi_chat: 'running', wi_low: 'claiming' });
  c.modes.setAuto(true);
  await replaySubmitQueue(c);
  assert.deepEqual(takeAll(c.q), ['wi_urgent', 'wi_auto', 'wi_low']);
  assert.deepEqual(
    c.events.map((e) => [e.wi, (e.body as Record<string, unknown>)['reason']]),
    [['wi_chat', 'the work item is already held by this daemon (claiming-journal replay or kept record)']],
  );
});

test('replay: an unparsable queue file is set aside as .corrupt, never fatal', T, async (t) => {
  const dir = tempDir(t);
  writeFileSync(queuePath(dir), '{"version":1,"entries":[{"work_item_id":');
  const c = cellOf(dir);
  await replaySubmitQueue(c);
  assert.equal(c.q.lenPending(), 0);
  assert.ok(existsSync(queuePath(dir) + '.corrupt'));
  assert.match(c.lines[0]!, /^daemon: submit-queue\.json unparsable \(set aside as \.corrupt\): /);
  // the replay still rewrites the (now empty) queue
  assert.equal(readFileSync(queuePath(dir), 'utf8'), '{\n  "version": 1,\n  "entries": []\n}');
});

test('replay: a missing queue file is a first start (no line, an empty queue written)', T, async (t) => {
  const dir = tempDir(t);
  const c = cellOf(dir);
  await replaySubmitQueue(c);
  assert.deepEqual(c.lines, []);
  assert.equal(readFileSync(queuePath(dir), 'utf8'), '{\n  "version": 1,\n  "entries": []\n}');
});

// ---- ModeCtl -------------------------------------------------------------------------------------------------------

test('TestModeCtlSwitchAndAdmission', T, () => {
  const m = new ModeCtl();
  assert.equal(m.auto(), false);
  assert.equal(m.heartbeatMode(), 'manual');
  assert.equal(m.admitAutoPull(), false);
  m.admitSubmit();
  m.setAuto(true);
  assert.equal(m.admitAutoPull(), true);
  assert.equal(m.heartbeatMode(), 'auto');
  m.admitSubmit(); // manual submit stays legal while auto is on
  m.setAuto(false);
  assert.equal(m.auto(), false);
  m.setAuto(true);
  m.setShuttingDown();
  assert.throws(() => m.admitSubmit(), (e) => e === ErrShuttingDown);
  assert.equal(m.admitAutoPull(), false);
  assert.throws(() => m.setAuto(false), (e) => e === ErrShuttingDown);
  assert.equal(m.shuttingDown(), true);
});

// ---- the daemon-state file ------------------------------------------------------------------------------------------

// Go TestOpsMaxLastsUntilRestart (the state-file half) and TestNewKeepsPersistedAutoAcrossRestart (load/persist)
test('TestOpsMaxLastsUntilRestart', T, async (t) => {
  const dir = tempDir(t);
  const m = new ModeCtl();
  m.setAuto(true);
  await persistDaemonState({ dataDir: dir, modes: m });
  const state = readFileSync(join(dir, daemonStateFile), 'utf8');
  assert.equal(state, '{\n  "version": 1,\n  "auto": true\n}');
  assert.equal(statSync(join(dir, daemonStateFile)).mode & 0o777, 0o600);
  // a state file with a cap: the cap is never read; the configured one stands
  writeFileSync(join(dir, daemonStateFile), '{"version":1,"auto":true,"max_concurrent_jobs":3}');
  const m2 = new ModeCtl();
  const q = new JobQueue(6, none);
  await loadDaemonState({ dataDir: dir, modes: m2 });
  assert.equal(m2.auto(), true);
  assert.equal(q.maxConcurrent(), 6);
});

test('TestNewKeepsPersistedAutoAcrossRestart', T, async (t) => {
  const dir = tempDir(t);
  const first = new ModeCtl();
  await loadDaemonState({ dataDir: dir, modes: first }); // first boot: no file, auto off
  assert.equal(first.auto(), false);
  first.setAuto(true);
  await persistDaemonState({ dataDir: dir, modes: first });
  const second = new ModeCtl();
  await loadDaemonState({ dataDir: dir, modes: second });
  assert.equal(second.auto(), true);
  // an unparsable file refuses the start
  writeFileSync(join(dir, daemonStateFile), '{"auto":');
  await assert.rejects(loadDaemonState({ dataDir: dir, modes: new ModeCtl() }), /^WrappedError: daemon: daemon-state\.json unparsable: /);
});

// ---- the queue -----------------------------------------------------------------------------------------------------

test('TestDeferralBackoffGrowsAndCaps', T, () => {
  const want = [1, 2, 4, 8, 16, 30, 30, 30];
  want.forEach((w, i) => assert.equal(deferralBackoff(i + 1), w * 1000, `backoff(${i + 1})`));
  assert.equal(deferralBackoff(1000), deferralMaxMs);
});

test('TestRequeueBackoffDoesNotBlockOthers', T, async () => {
  let now = 1_000_000_000;
  let persisted: readonly QEntry[] = [];
  let writes = 0;
  const q = new JobQueue(4, none, {
    now: () => new Date(now),
    persist: async (es) => {
      persisted = [...es];
      writes++;
    },
  });
  await q.enqueue({ workItemID: 'wi_bad', priority: 'urgent' });
  await q.enqueue({ workItemID: 'wi_ok', priority: 'low' });
  let e = q.take();
  assert.equal(e?.workItemID, 'wi_bad');
  assert.equal(e?.deferrals, 0);
  q.requeue('wi_bad');
  assert.equal(writes, 2, 'take/requeue rewrote the queue file');
  assert.equal(persisted.length, 2);
  assert.equal(q.take()?.workItemID, 'wi_ok');
  assert.equal(q.take(), null, 'a not-due entry was taken');
  assert.ok(q.isPending('wi_bad'));
  now += 1000;
  e = q.take();
  assert.equal(e?.workItemID, 'wi_bad');
  assert.equal(e?.deferrals, 1);
  q.requeue('wi_bad');
  assert.equal(q.take(), null, 'second backoff not honored');
  now += 2000 - 1;
  assert.equal(q.take(), null, 'taken 1ms early');
  now += 1;
  assert.notEqual(q.take(), null, 'not taken once due');
});

test('the persisted entry carries no backoff (json:"-")', T, async (t) => {
  const dir = tempDir(t);
  await persistQueue(dir, [
    { workItemID: 'wi_bad', priority: '', enqueuedAt: '2026-01-02T03:04:05Z', models: null, submittedAt: '2026-01-02T03:04:05Z', origin: { kind: 'chat' }, notBeforeMs: 5, deferrals: 3 },
  ]);
  const blob = readFileSync(queuePath(dir), 'utf8');
  assert.ok(!blob.includes('not_before') && !blob.includes('deferrals'), blob);
  assert.equal(
    blob,
    '{\n  "version": 1,\n  "entries": [\n    {\n      "work_item_id": "wi_bad",\n      "enqueued_at": "2026-01-02T03:04:05Z",\n      "submitted_at": "2026-01-02T03:04:05Z",\n      "origin": {\n        "kind": "chat"\n      }\n    }\n  ]\n}',
  );
});

test('TestEnqueueIfAtomicWithAutoOffPurge', T, async () => {
  const m = new ModeCtl();
  m.setAuto(true);
  const q = new JobQueue(4, none);
  const auto = { workItemID: 'wi_a', origin: { kind: OriginAuto } };
  // the flip lands between the re-check and the append (started from inside admit)
  let purge: Promise<QEntry[]> | null = null;
  const ok = await q.enqueueIf(auto, () => {
    const admitted = m.admitAutoPull();
    purge = (async () => {
      m.setAuto(false);
      return q.purgeOrigin(OriginAuto);
    })();
    return admitted;
  });
  assert.equal(ok, true);
  const dropped = await purge!;
  assert.equal(dropped.length, 1);
  assert.equal(q.isPending('wi_a'), false);
  // the flip landed before: the conditional enqueue refuses
  assert.equal(await q.enqueueIf(auto, () => m.admitAutoPull()), false);
  assert.equal(q.isPending('wi_a'), false);
});

test('TestB8QueueCountsClaimsUnderWayAgainstSlots', T, async () => {
  let q = new JobQueue(1, none);
  await q.enqueue({ workItemID: 'wi_a' });
  await q.enqueue({ workItemID: 'wi_b' });
  assert.equal(q.take()?.workItemID, 'wi_a');
  assert.equal(q.take(), null, 'a second claim started past max=1 while the first is under way');
  assert.equal(q.freeSlots(), 0);
  assert.ok(q.isRunning('wi_a'));
  await q.settle('wi_a');
  assert.equal(q.take()?.workItemID, 'wi_b');

  q = new JobQueue(4, none);
  await q.enqueue({ workItemID: 'wi_dup' });
  assert.notEqual(q.take(), null);
  await q.enqueue({ workItemID: 'wi_dup' });
  assert.equal(q.take(), null, 'a second claim of a work item under way was started');
});

// Go TestMaxConcurrentCountsJobsStartedOutsideTheQueue (the queue half): the runtime's live jobs hold slots
test('TestMaxConcurrentCountsJobsStartedOutsideTheQueue', T, async () => {
  const live = new Set(['wi_rec1', 'wi_rec2']);
  const q = new JobQueue(2, () => live);
  await q.enqueue({ workItemID: 'wi_q1', priority: 'normal' });
  await q.enqueue({ workItemID: 'wi_q2', priority: 'normal' });
  assert.equal(q.take(), null);
  assert.equal(q.startable(), false);
  assert.equal(q.lenPending(), 2);
  assert.equal(q.busy(), 2);
  assert.equal(q.lenQueued(), 2);
  live.delete('wi_rec1');
  assert.equal(q.startable(), true);
  assert.equal(q.take()?.workItemID, 'wi_q1');
  // a claim under way the runtime does not list yet still counts queued
  assert.equal(q.lenQueued(), 2);
  live.add('wi_q1');
  assert.equal(q.lenQueued(), 1);
  assert.equal(q.isRunning('wi_rec2'), true);
});

// Go TestAutoOffClearsPendingAutoEntries (the queue half: autoOffPurge over the persisted queue)
test('TestAutoOffClearsPendingAutoEntries', T, async (t) => {
  const dir = tempDir(t);
  const c = cellOf(dir);
  for (const wi of ['wi_b3_1', 'wi_b3_2', 'wi_b3_3']) await c.q.enqueue({ workItemID: wi, origin: { kind: OriginAuto } });
  await c.q.enqueue({ workItemID: 'wi_b3_manual', priority: 'normal', origin: { kind: 'chat' } });
  c.modes.setAuto(false);
  await autoOffPurge(c);
  const left = await loadPersistedQueue({ dataDir: dir });
  assert.deepEqual(left.map((e) => [e.workItemID, e.origin.kind]), [['wi_b3_manual', 'chat']]);
  assert.deepEqual(c.events.map((e) => [e.wi, e.kind, (e.body as Record<string, unknown>)['reason']]), [
    ['wi_b3_1', 'submit_dropped', 'auto off'],
    ['wi_b3_2', 'submit_dropped', 'auto off'],
    ['wi_b3_3', 'submit_dropped', 'auto off'],
  ]);
  assert.equal(c.lines[0], 'daemon: auto off: pending wi_b3_1 dropped from the submit queue');
});

test('enqueue: on disk before it resolves; a failed write lands nothing', T, async (t) => {
  const dir = tempDir(t);
  const q = new JobQueue(4, none);
  let fail = false;
  q.persist = async (es) => {
    if (fail) throw new Error('disk full');
    await persistQueue(dir, es);
  };
  await q.enqueue({ workItemID: 'wi_1', models: ['m'], origin: { kind: 'chat', owner: 'usr_1' } });
  const on = await loadPersistedQueue({ dataDir: dir });
  assert.deepEqual(on.map((e) => [e.workItemID, e.models, e.origin]), [['wi_1', ['m'], { kind: 'chat', owner: 'usr_1' }]]);
  assert.equal(on[0]!.submittedAt, on[0]!.enqueuedAt);
  fail = true;
  await assert.rejects(q.enqueue({ workItemID: 'wi_2' }), /disk full/);
  assert.equal(q.isPending('wi_2'), false);
  assert.equal(q.lenPending(), 1);
  // settle keeps its delete on a failed write (Go deletes before persisting); the file still carries the entry
  assert.equal(q.take()?.workItemID, 'wi_1');
  await assert.rejects(q.settle('wi_1'), /disk full/);
  assert.equal(q.isRunning('wi_1'), false);
  assert.ok(q.idle());
  assert.equal((await loadPersistedQueue({ dataDir: dir })).length, 1);
});

test('purgeOrigin: a failed write puts the dropped entries back in their places', T, async () => {
  const q = new JobQueue(4, none);
  await q.enqueue({ workItemID: 'wi_a1', origin: { kind: OriginAuto }, enqueuedAt: '2026-01-01T00:00:01Z' });
  await q.enqueue({ workItemID: 'wi_c', origin: { kind: 'chat' }, enqueuedAt: '2026-01-01T00:00:02Z' });
  await q.enqueue({ workItemID: 'wi_a2', origin: { kind: OriginAuto }, enqueuedAt: '2026-01-01T00:00:03Z' });
  q.persist = async () => {
    throw new Error('read-only');
  };
  await assert.rejects(q.purgeOrigin(OriginAuto), /read-only/);
  assert.deepEqual(takeAll(q), ['wi_a1', 'wi_c', 'wi_a2']);
  // none of the kind: nothing written, nothing answered
  assert.deepEqual(await new JobQueue(1, none).purgeOrigin(OriginAuto), []);
});

test('the writers run one at a time and each writes the queue as it stands', T, async () => {
  const writes: string[][] = [];
  const gates: Array<() => void> = [];
  const q = new JobQueue(4, none, {
    persist: (es) =>
      new Promise<void>((resolve) => {
        writes.push(es.map((e) => e.workItemID));
        gates.push(resolve);
      }),
  });
  const a = q.enqueue({ workItemID: 'wi_a' });
  const b = q.enqueue({ workItemID: 'wi_b' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(writes, [['wi_a']], 'the second write started before the first landed');
  assert.equal(q.isPending('wi_a'), false, 'an entry was visible before its write landed');
  gates.shift()!();
  await a;
  assert.equal(q.isPending('wi_a'), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(writes, [['wi_a'], ['wi_a', 'wi_b']]);
  gates.shift()!();
  await b;
  assert.equal(q.lenPending(), 2);
});

test('setMaxConcurrent refuses a cap below 1', T, () => {
  const q = new JobQueue(4, none);
  assert.throws(() => q.setMaxConcurrent(0), /^Error: max_concurrent_jobs must be >= 1 \(DAEMON-400\)$/);
  q.setMaxConcurrent(7);
  assert.equal(q.maxConcurrent(), 7);
  assert.equal(submitQueueFile, 'submit-queue.json');
});

// ---- restart_queue_test.go (the queue halves; the claim itself is E6's startEntry) --------------------------------

test('TestSubmitQueueSurvivesRestartAndReplays', T, async (t) => {
  const dir = tempDir(t);
  const before = cellOf(dir, {}, 1);
  await before.q.enqueue({ workItemID: 'wi_q_replay', priority: 'high', origin: { kind: 'chat', owner: 'usr_1' } });
  const ents = await loadPersistedQueue({ dataDir: dir });
  assert.equal(ents.length, 1);
  assert.notEqual(ents[0]!.submittedAt, '0001-01-01T00:00:00Z');
  assert.deepEqual(ents[0]!.origin, { kind: 'chat', owner: 'usr_1' });
  // the restart: a new Cell over the same data dir replays it, origin and priority intact
  const after = cellOf(dir);
  await replaySubmitQueue(after);
  const e = after.q.take()!;
  assert.equal(e.workItemID, 'wi_q_replay');
  assert.deepEqual(e.origin, { kind: 'chat', owner: 'usr_1' });
  assert.equal(e.priority, 'high');
  // the dequeue is persisted too
  await after.q.settle('wi_q_replay');
  assert.deepEqual(await loadPersistedQueue({ dataDir: dir }), []);
});

test('TestSubmitModelsPersistedAndValidated', T, async (t) => {
  const dir = tempDir(t);
  const c = cellOf(dir);
  await c.q.enqueue({ workItemID: 'wi_models', models: ['anthropic/claude-x', 'openai/gpt-y'], origin: { kind: 'chat' } });
  assert.match(readFileSync(queuePath(dir), 'utf8'), /"models": \[\n\s+"anthropic\/claude-x",\n\s+"openai\/gpt-y"\n\s+\]/);
  const after = cellOf(dir);
  await replaySubmitQueue(after);
  assert.deepEqual(after.q.take()!.models, ['anthropic/claude-x', 'openai/gpt-y']);
});

test('TestSubmitReplayNeverRunsClaimedElsewhere', T, async (t) => {
  // an entry an older station wrote (an "intent" field the shape no longer has) still replays; whether the hub's CAS
  // lets the claim run is the dispatch's (E6) — the replay asks aihub nothing
  const dir = tempDir(t);
  const now = '2026-12-04T01:02:03.456789Z';
  writeFileSync(
    queuePath(dir),
    `{"version":1,"entries":[{"work_item_id":"wi_r_old_intent_key","intent":"claim","submitted_at":"${now}","enqueued_at":"${now}"},` +
      `{"work_item_id":"wi_r_ok","submitted_at":"${now}","enqueued_at":"${now}","origin":{"kind":""}}]}`,
  );
  const c = cellOf(dir);
  await replaySubmitQueue(c);
  assert.deepEqual(takeAll(c.q), ['wi_r_old_intent_key', 'wi_r_ok']);
  assert.ok(!readFileSync(queuePath(dir), 'utf8').includes('"intent"'), 'the rewrite carries only the shape');
});
