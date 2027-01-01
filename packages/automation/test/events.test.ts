import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EVENT_DATA_MAX_BYTES, type AutomationEvent, type AutomationTrialEvent } from '@polyforge/contract';
import { createEventStore, DEDUP_RETENTION_MS, EVENT_RETENTION_MS, type EventTarget } from '../index.ts';

const dayMs = 24 * 60 * 60 * 1000;

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pf-automation-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('event send validates topic, id, title, and 16 KB data limit', t => {
  const store = createEventStore(makeDir(t));
  assert.throws(() => store.send({ topic: 'bad topic', id: '1', title: 't' }), /topic/);
  assert.throws(() => store.send({ topic: 'a'.repeat(65), id: '1', title: 't' }), /topic/);
  assert.throws(() => store.send({ id: '   ', title: 't' }), /id/);
  assert.throws(() => store.send({ id: '1', title: '   ' }), /title/);
  const big = 'x'.repeat(EVENT_DATA_MAX_BYTES);
  assert.throws(() => store.send({ id: '1', title: 't', data: { big } }), /16 KB/);

  const exact = 'a'.repeat(EVENT_DATA_MAX_BYTES - 2);
  const res = store.send({ id: 'ok-1', title: 'within limit', data: exact });
  assert.equal(res.ok, true);
  assert.equal(res.topic, 'default');
  assert.equal(res.deduped, false);
  assert.equal(res.noListener, true);
});

test('live events persist to 0600 events.jsonl, deduplicate per topic, and isolate multiple listeners', t => {
  const dir = makeDir(t);
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  const live: AutomationEvent[] = [];
  const listenersByTopic = new Map<string, EventTarget[]>([
    ['github.review', [{ listenerId: 'lst-1', agentId: 'review' }, { listenerId: 'lst-2', agentId: 'audit' }]],
  ]);
  const store = createEventStore(dir, {
    now: () => now,
    listenersFor: topic => listenersByTopic.get(topic) ?? [],
    onLiveEvent: event => live.push(event),
  });

  const first = store.send({ topic: 'github.review', id: 'pr-1', title: 'Fix login', data: { url: 'https://example/1' } });
  assert.equal(first.deduped, false);
  assert.equal(first.noListener, undefined);
  assert.ok(first.eventId);
  assert.equal(live.length, 1);
  assert.equal(statSync(join(dir, 'events.jsonl')).mode & 0o777, 0o600);

  for (let i = 0; i < 9; i++) {
    const dup = store.send({ topic: 'github.review', id: 'pr-1', title: 'Fix login' });
    assert.equal(dup.deduped, true);
    assert.equal(dup.eventId, undefined);
  }
  assert.equal(live.length, 1);

  const otherTopic = store.send({ topic: 'ci.fail', id: 'pr-1', title: 'CI failed' });
  assert.equal(otherTopic.deduped, false);
  assert.equal(otherTopic.noListener, true);

  const implicitDefault = store.send({ id: 'd-1', title: 'Default 1' });
  assert.equal(implicitDefault.topic, 'default');
  assert.equal(store.send({ topic: 'default', id: 'd-1', title: 'Default 1' }).deduped, true);

  const lst1Pending = store.pendingFor('lst-1');
  const lst2Pending = store.pendingFor('lst-2');
  assert.equal(lst1Pending.length, 1);
  assert.equal(lst2Pending.length, 1);
  assert.equal(store.markConsumed(first.eventId!, 'lst-1'), true);
  assert.equal(store.markConsumed(first.eventId!, 'lst-1'), false);
  assert.equal(store.pendingFor('lst-1').length, 0);
  assert.equal(store.pendingFor('lst-2').length, 1);

  listenersByTopic.set('ci.fail', [{ listenerId: 'lst-late', agentId: 'ops' }]);
  assert.equal(store.pendingFor('lst-late').length, 0);

  const reloaded = createEventStore(dir, { now: () => now });
  assert.equal(reloaded.send({ topic: 'github.review', id: 'pr-1', title: 'Fix login' }).deduped, true);
  assert.equal(reloaded.pendingFor('lst-1').length, 0);
  assert.equal(reloaded.pendingFor('lst-2').length, 1);
  assert.equal(reloaded.get(otherTopic.eventId!)?.noListener, true);
});

test('trial and draft modes do not persist or pollute dedup, while markSeen blocks future live triggers', t => {
  const dir = makeDir(t);
  const live: AutomationEvent[] = [];
  const trials: Array<AutomationTrialEvent & { mode: 'trial' | 'draft'; runId?: string; sessionId?: string }> = [];
  const store = createEventStore(dir, {
    listenersFor: () => [{ listenerId: 'lst-1', agentId: 'review' }],
    onLiveEvent: event => live.push(event),
    onTrialEvent: event => trials.push(event),
  });

  const t1 = store.send({ topic: 'github.review', id: 'pr-10', title: 'First trial', mode: 'trial', runId: 'run-1' });
  const t2 = store.send({ topic: 'github.review', id: 'pr-10', title: 'Second trial', mode: 'trial', runId: 'run-2' });
  const d1 = store.send({ topic: 'github.review', id: 'pr-10', title: 'Draft run', mode: 'draft', sessionId: 'sess-1' });
  assert.deepEqual([t1.deduped, t2.deduped, d1.deduped], [false, false, false]);
  assert.deepEqual([t1.mode, t2.mode, d1.mode], ['trial', 'trial', 'draft']);
  assert.equal(live.length, 0);
  assert.equal(store.list().length, 0);
  assert.equal(trials.length, 3);
  assert.deepEqual(trials.map(item => [item.mode, item.seen, item.runId, item.sessionId]), [
    ['trial', false, 'run-1', undefined],
    ['trial', false, 'run-2', undefined],
    ['draft', false, undefined, 'sess-1'],
  ]);

  assert.equal(store.markSeen([{ topic: 'github.review', id: 'pr-10' }]), 1);
  assert.equal(store.isSeen('github.review', 'pr-10'), true);
  assert.equal(store.list().length, 0);

  const t3 = store.send({ topic: 'github.review', id: 'pr-10', title: 'After markSeen', mode: 'trial', runId: 'run-3' });
  assert.equal(t3.deduped, true);
  assert.equal(trials.at(-1)?.seen, true);

  const liveAfter = store.send({ topic: 'github.review', id: 'pr-10', title: 'Live after markSeen' });
  assert.equal(liveAfter.deduped, true);
  assert.equal(live.length, 0);

  const reloaded = createEventStore(dir);
  assert.equal(reloaded.isSeen('github.review', 'pr-10'), true);
  assert.equal(reloaded.send({ topic: 'github.review', id: 'pr-10', title: 'After restart' }).deduped, true);
});

test('delivery lifecycle tracks session assignment, retry backoff, exhaustion, manual retry, and consumption', t => {
  const dir = makeDir(t);
  let now = Date.UTC(2027, 0, 1, 10, 0, 0);
  const store = createEventStore(dir, {
    now: () => now,
    listenersFor: () => [{ listenerId: 'lst-1', agentId: 'coder' }],
  });

  const sent = store.send({ topic: 'ci.fail', id: 'build-1', title: 'Build broken' });
  const eventId = sent.eventId!;

  assert.equal(store.assignSession(eventId, 'lst-1', 'sess-empty'), true);
  assert.equal(store.pendingFor('lst-1')[0]?.delivery.sessionId, 'sess-empty');
  assert.equal(store.retryDelivery(eventId, 'lst-1'), false);
  assert.equal(store.pendingFor('lst-1')[0]?.delivery.sessionId, 'sess-empty');

  const retryAt = now + 60_000;
  assert.equal(store.recordFailure(eventId, 'lst-1', { error: '未登录', nextRetryAt: retryAt, clearSession: true }), true);
  assert.equal(store.retryDelivery(eventId, 'lst-1'), false);
  const afterFail = store.pendingFor('lst-1')[0]!.delivery;
  assert.equal(afterFail.attempts, 1);
  assert.equal(afterFail.lastError, '未登录');
  assert.equal(afterFail.nextRetryAt, retryAt);
  assert.equal(afterFail.sessionId, undefined);
  assert.equal(store.pendingFor('lst-1', { readyAt: now + 30_000 }).length, 0);
  assert.equal(store.pendingFor('lst-1', { readyAt: retryAt }).length, 1);
  assert.equal(store.allPending({ readyAt: retryAt }).length, 1);

  assert.equal(store.recordFailure(eventId, 'lst-1', { error: '未登录', notifiedFailed: true, clearSession: true }), true);
  assert.equal(store.pendingFor('lst-1', { readyAt: now + dayMs }).length, 0);
  assert.equal(store.pendingFor('lst-1').length, 1);

  assert.equal(store.retryDelivery(eventId, 'lst-1'), true);
  const retried = store.pendingFor('lst-1', { readyAt: now })[0]!.delivery;
  assert.equal(retried.attempts, 0);
  assert.equal(retried.retryRound, 1);
  assert.equal(retried.lastError, undefined);
  assert.equal(retried.notifiedFailed, undefined);

  assert.equal(store.assignSession(eventId, 'lst-1', 'sess-good'), true);
  assert.equal(store.markConsumed(eventId, 'lst-1', { sessionId: 'sess-good' }), true);

  const reloaded = createEventStore(dir, { now: () => now });
  const delivery = reloaded.get(eventId)!.deliveries[0]!;
  assert.equal(delivery.status, 'consumed');
  assert.equal(delivery.sessionId, 'sess-good');
  assert.equal(delivery.retryRound, 1);
  assert.equal(reloaded.allPending().length, 0);
});

test('daily prune retains events for 30 days and dedup keys for 90 days from last seen, renewing on repeat sends', t => {
  const dir = makeDir(t);
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  assert.equal(EVENT_RETENTION_MS, 30 * dayMs);
  assert.equal(DEDUP_RETENTION_MS, 90 * dayMs);

  const store = createEventStore(dir, { now: () => now });
  const first = store.send({ topic: 'github.review', id: 'pr-99', title: 'Old PR' });
  assert.equal(first.deduped, false);

  now += 31 * dayMs;
  const pruned31 = store.prune();
  assert.equal(pruned31.prunedEvents, 1);
  assert.equal(pruned31.prunedSeen, 0);
  assert.equal(store.list().length, 0);
  assert.equal(store.send({ topic: 'github.review', id: 'pr-99', title: 'Still seen at day 31' }).deduped, true);

  now += 29 * dayMs;
  assert.equal(store.send({ topic: 'github.review', id: 'pr-99', title: 'Renewed at day 60' }).deduped, true);

  now += 31 * dayMs;
  const pruned91 = store.prune();
  assert.equal(pruned91.prunedSeen, 0);
  assert.equal(store.send({ topic: 'github.review', id: 'pr-99', title: 'Still seen at day 91' }).deduped, true);

  const reloaded = createEventStore(dir, { now: () => now });
  assert.equal(reloaded.isSeen('github.review', 'pr-99'), true);

  now += 91 * dayMs;
  const pruned182 = reloaded.prune();
  assert.equal(pruned182.prunedSeen, 1);
  assert.equal(reloaded.isSeen('github.review', 'pr-99'), false);
  const fresh = reloaded.send({ topic: 'github.review', id: 'pr-99', title: 'Fresh after 90d quiet' });
  assert.equal(fresh.deduped, false);
});

test('crash-truncated tail line in events.jsonl is recovered cleanly on reload', t => {
  const dir = makeDir(t);
  const store = createEventStore(dir);
  const first = store.send({ topic: 'default', id: 'e-1', title: 'Committed' });
  const file = join(dir, 'events.jsonl');
  const before = readFileSync(file, 'utf8');
  appendFileSync(file, '{"op":"event","event":{"eventId":"half');

  const recovered = createEventStore(dir);
  assert.equal(recovered.get(first.eventId!)?.title, 'Committed');
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('startup prunes expired events and compacts events.jsonl immediately on reload', t => {
  const dir = makeDir(t);
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  const store = createEventStore(dir, {
    now: () => now,
    listenersFor: () => [{ listenerId: 'lst-1', agentId: 'review' }],
  });
  const old = store.send({ topic: 'github.review', id: 'old-pr', title: 'Old PR' });
  store.assignSession(old.eventId!, 'lst-1', 'sess-1');
  store.markConsumed(old.eventId!, 'lst-1', { sessionId: 'sess-1' });

  now += 31 * dayMs;
  const fresh = store.send({ topic: 'github.review', id: 'fresh-pr', title: 'Fresh PR' });
  const beforeLines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').length;
  assert.ok(beforeLines > 2);

  const reloaded = createEventStore(dir, { now: () => now });
  assert.equal(reloaded.get(old.eventId!), undefined);
  assert.equal(reloaded.get(fresh.eventId!)?.title, 'Fresh PR');
  assert.equal(reloaded.isSeen('github.review', 'old-pr'), true);
  const afterLines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').length;
  assert.equal(afterLines, 2);
});

test('repeated sends within one day do not grow events.jsonl, while 90-day renewal still holds across restart', t => {
  const dir = makeDir(t);
  const file = join(dir, 'events.jsonl');
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  const store = createEventStore(dir, { now: () => now });
  store.send({ topic: 'github.review', id: 'pr-repeat', title: 'Repeat PR' });
  const initialSize = statSync(file).size;

  for (let minute = 1; minute <= 60; minute++) {
    now += 60_000;
    assert.equal(store.send({ topic: 'github.review', id: 'pr-repeat', title: 'Repeat PR' }).deduped, true);
  }
  assert.equal(statSync(file).size, initialSize);

  now = Date.UTC(2027, 0, 1, 0, 0, 0) + 60 * dayMs + 12 * 3_600_000;
  assert.equal(store.send({ topic: 'github.review', id: 'pr-repeat', title: 'Renewed at day 60.5' }).deduped, true);
  const afterOneDaySize = statSync(file).size;
  assert.ok(afterOneDaySize > initialSize);

  now += 6 * 3_600_000;
  assert.equal(store.send({ topic: 'github.review', id: 'pr-repeat', title: 'Same day in-memory only' }).deduped, true);
  assert.equal(statSync(file).size, afterOneDaySize);

  now = Date.UTC(2027, 0, 1, 0, 0, 0) + 91 * dayMs;
  const restarted = createEventStore(dir, { now: () => now });
  assert.equal(restarted.isSeen('github.review', 'pr-repeat'), true);
  assert.equal(restarted.send({ topic: 'github.review', id: 'pr-repeat', title: 'Day 91 after restart' }).deduped, true);

  now = Date.UTC(2027, 0, 1, 0, 0, 0) + 150 * dayMs;
  assert.equal(restarted.isSeen('github.review', 'pr-repeat'), true);
});

test('compaction writes one complete row per event and preserves every delivery state identically across reload', t => {
  const dir = makeDir(t);
  let now = Date.UTC(2027, 0, 1, 8, 0, 0);
  const listeners = [
    { listenerId: 'lst-pending', agentId: 'a1' },
    { listenerId: 'lst-assigned', agentId: 'a2' },
    { listenerId: 'lst-reassigned', agentId: 'a3' },
    { listenerId: 'lst-failed', agentId: 'a4' },
    { listenerId: 'lst-exhausted', agentId: 'a5' },
    { listenerId: 'lst-consumed', agentId: 'a6' },
  ];
  const store = createEventStore(dir, {
    now: () => now,
    listenersFor: topic => (topic === 'ci.fail' ? listeners : []),
  });

  store.send({ topic: 'empty.topic', id: 'none-1', title: 'No listener event' });
  const multi = store.send({ topic: 'ci.fail', id: 'job-1', title: 'All states', data: { build: 42 } });
  const eid = multi.eventId!;

  now += 1_000;
  store.assignSession(eid, 'lst-assigned', 'sess-2');

  store.assignSession(eid, 'lst-reassigned', 'sess-3a');
  store.recordFailure(eid, 'lst-reassigned', { error: '未登录', nextRetryAt: now + 60_000, notifiedFailed: true, clearSession: true });
  assert.equal(store.get(eid)!.deliveries.find(d => d.listenerId === 'lst-reassigned')!.deliveredAt, undefined);
  now += 60_000;
  store.assignSession(eid, 'lst-reassigned', 'sess-3b');
  const reassigned = store.get(eid)!.deliveries.find(d => d.listenerId === 'lst-reassigned')!;
  assert.equal(reassigned.lastError, undefined);
  assert.equal(reassigned.notifiedFailed, undefined);
  assert.equal(reassigned.attempts, 1);

  store.assignSession(eid, 'lst-failed', 'sess-4');
  store.recordFailure(eid, 'lst-failed', { error: '限流', nextRetryAt: now + 300_000, clearSession: true });
  assert.equal(store.get(eid)!.deliveries.find(d => d.listenerId === 'lst-failed')!.deliveredAt, undefined);

  store.recordFailure(eid, 'lst-exhausted', { error: '没额度', notifiedFailed: true, clearSession: true });
  store.assignSession(eid, 'lst-consumed', 'sess-6');
  store.markConsumed(eid, 'lst-consumed', { sessionId: 'sess-6' });

  const before = store.list();
  store.prune();
  const compactedLines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(compactedLines.length, 2);

  const reloaded = createEventStore(dir, { now: () => now });
  assert.deepEqual(reloaded.list(), before);
});

test('startDailyPrune logs prune errors instead of swallowing them', async t => {
  const dir = makeDir(t);
  const logged = Promise.withResolvers<string>();
  const store = createEventStore(dir, { log: line => logged.resolve(line) });
  mkdirSync(join(dir, 'events.jsonl'));
  const stop = store.startDailyPrune(5);
  t.after(stop);
  const line = await logged.promise;
  stop();
  assert.match(line, /daily prune failed/);
});
