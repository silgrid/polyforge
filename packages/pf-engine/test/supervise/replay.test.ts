// The D15 replay (polyforge#286 dev.29 D3c; Go: replay_test.go): the real collected pi session record stream,
// mapped to signals by the replay's own mapping (replaySignal), folded into a Tracker and judged tick by tick
// at the records' own timestamps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CauseEndedWithoutResult, Tracker, fillDefaults, judge, silenceFor, type Thresholds } from '../../src/supervise/index.ts';
import { FixClock, HOUR, MIN, readFixtureLines, recordTime, replaySignal } from './helpers.ts';

/** Replays the stream, one tracker per session record; answers the first verdict (or null) and the dispatches. */
function replay(th: Thresholds, grace: number): { first: { cause: string; evidence: string; dispatch: number } | null; dispatches: number } {
  const clock = new FixClock(new Date(0));
  let spawnN = 0;
  let tr: Tracker | null = null;
  for (const line of readFixtureLines('pi-session-replay.jsonl')) {
    if ((JSON.parse(line) as { type?: string }).type === 'session') {
      spawnN++;
      tr = new Tracker(spawnN, clock.get);
      clock.now = recordTime(line);
      tr.begin({ kind: 'step_started', step: 'replay', spawnN, harness: '', startedAt: clock.now, thresholds: th });
    }
    assert.ok(tr !== null, `replay record before the first session record: ${line}`);
    clock.now = recordTime(line);
    replaySignal(tr, line);
    const v = judge(tr.snapshot(clock.now), clock.now, grace);
    if (v !== null) return { first: { cause: v.cause, evidence: v.evidence, dispatch: spawnN }, dispatches: spawnN };
  }
  return { first: null, dispatches: spawnN };
}

test('TestD15ReplayRealSessionRecords', { timeout: 30_000 }, () => {
  const lines = readFixtureLines('pi-session-replay.jsonl');
  assert.ok(lines.length >= 10, `the fixture carries only ${lines.length} records`);
  const def = fillDefaults({});
  const th: Thresholds = { silenceMs: silenceFor(def, 'message'), toolMs: def.toolMs, stepTimeoutMs: def.stepTimeoutMs };
  const { first, dispatches } = replay(th, def.modelErrorGraceMs);
  assert.equal(first, null, 'the existing judgment fired at a real tick');
  assert.ok(dispatches > 1, `${dispatches} dispatches replayed`);

  // positive control: up to the first normally ended turn, then past every grace
  const clock = new FixClock(new Date(0));
  let tr: Tracker | null = null;
  let control: string | null = null;
  for (const line of lines) {
    const rec = JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string } };
    if (rec.type === 'session') {
      clock.now = recordTime(line);
      tr = new Tracker(1, clock.get);
      tr.begin({ kind: 'step_started', step: 'replay', spawnN: 1, harness: '', startedAt: clock.now, thresholds: th });
      continue;
    }
    if (tr === null) continue;
    clock.now = recordTime(line);
    replaySignal(tr, line);
    if (rec.type === 'message' && rec.message?.role === 'assistant' && rec.message.stopReason === 'stop') {
      clock.advance(HOUR);
      control = judge(tr.snapshot(clock.now), clock.now, def.modelErrorGraceMs)?.cause ?? null;
      break;
    }
  }
  assert.equal(control, CauseEndedWithoutResult);
});

test('TestD15ReplayRealGapsAreJudged', { timeout: 30_000 }, () => {
  const def = fillDefaults({});
  const th: Thresholds = { silenceMs: silenceFor(def, 'message'), toolMs: 10 * MIN, stepTimeoutMs: def.stepTimeoutMs };
  const { first } = replay(th, def.modelErrorGraceMs);
  assert.ok(first !== null, 'the real 15-minute inter-record gap did not trip any rule');
});
