// job_finished.test.ts — Go: internal/polyforge/observe/job_finished_test.go (polyforge#286 dev.29 D3d): every
// runtime release leaves one job_finished event naming the reason the runtime actually ended with; a local seal the
// hub never confirmed is marked unconfirmed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { protocol } from '@polyforge/pf-core/contract';
import { Queue } from '../../src/supervise/index.ts';
import { EvJobFinished } from '../../src/observe/events.ts';
import { newObserve } from '../../src/observe/observe.ts';
import { RTFinished } from '../../src/observe/monitor.ts';
import { T, bodyOf, tempDir } from './fake.ts';

// Go: protocol.FinishWrapped / FinishFailed / FinishBlocked / FinishPaused / FinishSuperseded (protocol.go:93-106).
// TS: the reason literals are spelled here — the observe port speaks them only as opaque RTMsg.reason strings.
const FinishWrapped = 'wrapped';
const FinishFailed = 'failed';
const FinishBlocked = 'blocked';
const FinishPaused = 'paused';
const FinishSuperseded = 'superseded';

/** The raw body bytes of an event (Go: string(e.Body)). */
function bodyText(e: protocol.EventEntry): string {
  return (e.body as { text?: string } | undefined)?.text ?? '';
}

// TestRTFinishedRecordsItsActualReason (code review): every runtime release — a close whose final reason degraded
// (a wrap whose push failed ends blocked), a bounded-fail block, a pause, a supersede — leaves one job_finished event
// naming the reason the runtime actually ended with, so the daemon's decision feed records what happened, not what
// was asked.
test('TestRTFinishedRecordsItsActualReason', T, async (t) => {
  const o = await newObserve({ rt: new Queue<protocol.RTMsg>(), ob: new Queue<protocol.OBMsg>(), dataDir: tempDir(t), agent: () => null });
  t.after(() => o.events().close());
  const reasons = [FinishWrapped, FinishFailed, FinishBlocked, FinishPaused, FinishSuperseded];
  for (const r of reasons) {
    await o.onRT({ kind: RTFinished, work_item: 'wi_' + r, spawn_n: 0, reason: r });
  }
  for (const r of reasons) {
    const es = await o.events().sinceAfter('wi_' + r, 0);
    assert.ok(es.length === 1 && es[0]!.kind === EvJobFinished, `${r}: events = ${JSON.stringify(es)}`);
    assert.equal(bodyOf(es[0]!)?.reason, r, `${r}: body = ${bodyText(es[0]!)}`);
  }
});

// TestRTFinishedUnconfirmedIsMarked: a local seal the hub never confirmed (finishSealLocally) carries its requested
// reason marked unconfirmed.
test('TestRTFinishedUnconfirmedIsMarked', T, async (t) => {
  const o = await newObserve({ rt: new Queue<protocol.RTMsg>(), ob: new Queue<protocol.OBMsg>(), dataDir: tempDir(t), agent: () => null });
  t.after(() => o.events().close());
  await o.onRT({ kind: RTFinished, work_item: 'wi_u', spawn_n: 0, reason: FinishWrapped, unconfirmed: true });
  const es = await o.events().sinceAfter('wi_u', 0);
  assert.ok(es.length === 1 && bodyText(es[0]!) === '{"reason":"wrapped","unconfirmed":true}', `events = ${JSON.stringify(es)}`);
});
