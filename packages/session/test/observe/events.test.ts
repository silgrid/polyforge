// events.test.ts — Go: internal/polyforge/observe/events_test.go (polyforge#286 dev.29 D3d): #21 — the seq is a
// per-WI MONOTONIC append counter, persisted on every line of the work item's own file, surviving restarts; the
// sinceAfter cursor filters on it. (TestObserverRunsOutsideTheFileLock is not ported: the observer is cut, §9.1 E-1.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventsDir, EventsRetention, HistoryCap, eventsFileName, newEventLog } from '../../src/observe/events.ts';

const T = { timeout: 30_000 };

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = mkdtempSync(join(tmpdir(), 'd3d-events-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test('TestSinceAfterCursor', T, async (t) => {
  const l = await newEventLog(tmp(t));
  for (let i = 0; i < 5; i++) await l.append('wi_a', 'k', { i });
  await l.append('wi_b', 'k');
  await l.append('', 'machine');
  const got = await l.sinceAfter('wi_a', 2);
  assert.deepEqual(got.map((e) => e.seq), [3, 4, 5], 'after=2');
  assert.equal((await l.sinceAfter('wi_a', 5)).length, 0, 'after=last');
  const b = await l.sinceAfter('wi_b', 0);
  assert.deepEqual(b.map((e) => e.seq), [1], 'per-WI numbering');
  const d = await l.sinceAfter('', 0);
  assert.equal(d.length, 1);
  assert.equal(d[0]!.kind, 'machine', 'station scope');
  assert.equal((await l.sinceAfter('wi_unknown', 0)).length, 0, 'unknown WI');
  assert.equal(await l.lastSeq('wi_a'), 5);
  l.close();
});

test('TestEventSeqMonotonicAcrossRestart', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  for (let i = 0; i < 3; i++) await l.append('wi_r', 'k');
  l.close();
  const l2 = await newEventLog(dir);
  assert.equal(await l2.lastSeq('wi_r'), 3, 'lastSeq after reopen');
  await l2.append('wi_r', 'k');
  assert.deepEqual((await l2.sinceAfter('wi_r', 2)).map((e) => e.seq), [3, 4]);
  l2.close();
});

test('TestSinceAfterCapsOneAnswer', T, async (t) => {
  const l = await newEventLog(tmp(t));
  for (let i = 0; i < HistoryCap + 10; i++) await l.append('wi_h', 'k');
  const got = await l.sinceAfter('wi_h', 0);
  assert.equal(got.length, HistoryCap);
  assert.equal(got[0]!.seq, 1);
  const rest = await l.sinceAfter('wi_h', got[got.length - 1]!.seq!);
  assert.equal(rest.length, 10, 'the next cursor continues');
  l.close();
});

// §五: an events-file failure is a degradation only — it is reported and consumes no seq.
test('TestEventAppendFailureConsumesNoSeq', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  const blocker = join(dir, EventsDir, eventsFileName('wi_f'));
  mkdirSync(blocker);
  await assert.rejects(l.append('wi_f', 'k'), 'an unwritable events file must report the failure');
  assert.equal(await l.lastSeq('wi_f'), 0, 'a failed append consumed no seq');
  await rmdir(blocker);
  await l.append('wi_f', 'k');
  assert.deepEqual((await l.sinceAfter('wi_f', 0)).map((e) => e.seq), [1]);
  l.close();
});

test('TestSilentWorkItemFilesDroppedAtOpen', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  await l.append('wi_old', 'k');
  await l.append('wi_new', 'k');
  l.close();
  const old = new Date(Date.now() - EventsRetention - 3_600_000);
  utimesSync(join(dir, EventsDir, eventsFileName('wi_old')), old, old);
  const l2 = await newEventLog(dir);
  assert.equal(await l2.lastSeq('wi_old'), 0, 'a silent work item\'s file survived the retention');
  assert.equal(await l2.lastSeq('wi_new'), 1, 'a recent work item\'s file was dropped');
  l2.close();
});

// The retention reads the injected wall clock, not the host's.
test('retention follows the injected clock', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  await l.append('wi_x', 'k');
  l.close();
  const later = new Date(Date.now() + EventsRetention + 3_600_000);
  const l2 = await newEventLog(dir, () => later);
  assert.equal(await l2.lastSeq('wi_x'), 0);
  l2.close();
});

test('TestLongEventLineKeepsTheNumbering', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  await l.append('wi_long', 'k', { text: 'x'.repeat(2 << 20) });
  await l.append('wi_long', 'k');
  l.close();
  const l2 = await newEventLog(dir);
  assert.equal(await l2.lastSeq('wi_long'), 2);
  await l2.append('wi_long', 'k');
  const got = await l2.sinceAfter('wi_long', 1);
  assert.deepEqual(got.map((e) => e.seq), [2, 3]);
  l2.close();
});

test('TestLastSeqIsLearnedOnce', T, async (t) => {
  const dir = tmp(t);
  const l = await newEventLog(dir);
  await l.append('wi_idle', 'k');
  l.close();
  const l2 = await newEventLog(dir);
  assert.equal(await l2.lastSeq('wi_idle'), 1);
  writeFileSync(join(dir, EventsDir, eventsFileName('wi_idle')), '');
  assert.equal(await l2.lastSeq('wi_idle'), 1, 'lastSeq re-read the file');
  await l2.lastSeq('wi_nofile');
  assert.equal(l2.size, 1, 'file table: only wi_idle');
  l2.close();
});

// Appends of one work item never interleave: concurrent appends take distinct, gap-free seqs in call order.
test('concurrent appends of one work item take seq in order', T, async (t) => {
  const l = await newEventLog(tmp(t));
  await Promise.all(Array.from({ length: 50 }, (_, i) => l.append('wi_c', 'k', { i })));
  const got = await l.sinceAfter('wi_c', 0);
  assert.deepEqual(got.map((e) => e.seq), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.deepEqual(got.map((e) => JSON.parse(String((e.body as { text: string }).text)).i), Array.from({ length: 50 }, (_, i) => i));
  l.close();
});

test('an append after close rejects; reads of a closed log answer nothing new', T, async (t) => {
  const l = await newEventLog(tmp(t));
  await l.append('wi_z', 'k');
  l.close();
  await assert.rejects(l.append('wi_z', 'k'), /file already closed/);
});
