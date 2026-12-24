// The real pi session stream of testdata: the D15 mapping's signals, the per-record verdicts (none) and the positive
// control's cause must equal its .parsed.json. The five RPC / stream-json streams are test/parse/r11-parsed.test.ts's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  type StepDead,
  Tracker,
  fillDefaults,
  silenceFor,
  judge,
  type Thresholds,
} from '../../src/supervise/index.ts';
import {
  FixClock,
  HOUR,
  RecSink,
  fan,
  readFixtureLines,
  readParsed,
  recordTime,
  replaySignal,
} from './helpers.ts';

/** Go: replayUntilFirstNormalTurnEnd — the positive control of the D15 replay. */
function replayUntilFirstNormalTurnEnd(th: Thresholds): StepDead | null {
  const clock = new FixClock(new Date(0));
  let tr: Tracker | null = null;
  for (const line of readFixtureLines('pi-session-replay.jsonl')) {
    const rec = JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string } };
    if (rec.type === 'session') {
      clock.now = recordTime(line);
      tr = new Tracker(1, clock.get);
      tr.begin({ kind: 'step_started', step: 'replay', spawnN: 1, harness: '', startedAt: clock.now, thresholds: th });
      continue;
    }
    if (tr === null) continue;
    clock.now = recordTime(line);
    if (rec.type === 'message' && rec.message?.role === 'assistant' && rec.message.stopReason === 'stop') {
      replaySignal(tr, line);
      clock.advance(HOUR);
      return judge(tr.snapshot(clock.now), clock.now, 60_000);
    }
    replaySignal(tr, line);
  }
  return null;
}

test('TestR11SessionReplayParseIsExported: signals, verdicts and control equal parsed.json', { timeout: 30_000 }, () => {
  const parsed = readParsed('pi-session-replay.jsonl');
  const def = fillDefaults({});
  const th: Thresholds = { silenceMs: silenceFor(def, 'message'), toolMs: def.toolMs, stepTimeoutMs: def.stepTimeoutMs };
  // Go's Thresholds JSON: nanoseconds, the omitempty keys absent
  assert.deepEqual(parsed.thresholds, {
    silence: th.silenceMs! * 1e6,
    tool: th.toolMs! * 1e6,
    step_timeout: th.stepTimeoutMs! * 1e6,
    prior_runtime: 0,
  });
  const lines: { line: number; signals: string[] }[] = [];
  const verdicts: { line: number; dispatch: number; cause: string }[] = [];
  const clock = new FixClock(new Date(0));
  const rec = new RecSink();
  let spawnN = 0;
  let tr: Tracker | null = null;
  readFixtureLines('pi-session-replay.jsonl').forEach((line, i) => {
    if ((JSON.parse(line) as { type?: string }).type === 'session') {
      spawnN++;
      tr = new Tracker(spawnN, clock.get);
      clock.now = recordTime(line);
      tr.begin({ kind: 'step_started', step: 'replay', spawnN, harness: '', startedAt: clock.now, thresholds: th });
    }
    assert.ok(tr !== null, 'a record before the first session record');
    clock.now = recordTime(line);
    const before = rec.log.length;
    replaySignal(fan(rec, tr), line);
    lines.push({ line: i + 1, signals: rec.log.slice(before) });
    const v = judge((tr as Tracker).snapshot(clock.now), clock.now, def.modelErrorGraceMs);
    if (v !== null) verdicts.push({ line: i + 1, dispatch: spawnN, cause: v.cause });
  });
  assert.deepEqual(lines, parsed.lines);
  assert.deepEqual(verdicts, parsed.verdicts);
  assert.equal(replayUntilFirstNormalTurnEnd(th)?.cause ?? '', parsed.positive_control_cause);
});
