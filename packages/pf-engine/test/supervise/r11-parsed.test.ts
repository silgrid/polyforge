// R11 acceptance (polyforge#286 dev.29 D3c; Go: parsed_export_test.go): the six testdata/*.parsed.json
// streams. For the five RPC / stream-json streams the recorded Go translator signals are fed into the TS
// Tracker on Go's fixed clock and its countable facts must equal the file's `tracker` object; for the real
// pi session stream the D15 mapping's signals, the per-record verdicts (none) and the positive control's
// cause must equal the file. The translators themselves are HX1's (harness).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import {
  type Snapshot,
  type StepDead,
  Tracker,
  defaultSilence,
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
  feedSignals,
  goTimeJSON,
  newTrackerAt,
  readFixtureLines,
  readParsed,
  recordTime,
  recordedStream,
  replaySignal,
  testdata,
  unix,
} from './helpers.ts';

/** Go: factsOf — the Tracker's countable facts after a stream, in parsed.json's JSON shape. */
function factsOf(tr: Tracker, at: Date): unknown {
  const s: Snapshot = tr.snapshot(at);
  const taken = tr.takeWaitCalls();
  const exit = s.exit === null ? null : { code: s.exit.code, ...(s.exit.signal ? { signal: s.exit.signal } : {}), ...(s.exit.lastError ? { last_error: s.exit.lastError } : {}) };
  return {
    work_signals: s.workSignals,
    noise_count: s.noiseCount,
    waiting: s.waiting,
    model_calls_completed: s.modelCallLatenciesMs.length,
    running_tools: s.tools.length === 0 ? null : s.tools.map((r) => r.name + ':' + r.id),
    tool_calls: s.toolCalls,
    recent_files: s.recentFiles.length === 0 ? null : s.recentFiles,
    wait_calls: s.waitCalls,
    wait_seconds: s.waitSeconds,
    wait_call_list:
      taken.length === 0
        ? null
        : taken.map((w) => ({
            Form: w.form,
            Seconds: w.seconds,
            Argv: w.argv,
            ToolCallID: w.toolCallId,
            At: goTimeJSON(w.at),
            WaitCalls: w.waitCalls,
            WaitSeconds: w.waitSeconds,
          })),
    turn_ended: s.turnEnded,
    turn_error: s.turnError,
    turn_error_text: s.turnErrText,
    last_error: s.lastError,
    exit,
    context_windows: s.contextWindows === null ? null : Object.fromEntries(s.contextWindows),
  };
}

const rpcStreams = readdirSync(testdata)
  .filter((n) => n.endsWith('.jsonl') && n !== 'pi-session-replay.jsonl')
  .sort();

test('R11 fixture set: five RPC streams and the session replay', { timeout: 10_000 }, () => {
  assert.deepEqual(rpcStreams, [
    'claude-real-agent-call.jsonl',
    'claude-stream-replay.jsonl',
    'claude-subagent-call.jsonl',
    'pi-rpc-waitcall.jsonl',
    'pi-subagent-call.jsonl',
  ]);
});

for (const name of rpcStreams) {
  test(`TestR11StreamParsesAreExported/${name}: Tracker facts equal parsed.json`, { timeout: 10_000 }, () => {
    const { lines, exitSignals, parsed } = recordedStream(name);
    assert.equal(parsed.granularity, 'token');
    const def = fillDefaults({});
    const c = new FixClock(unix(1000));
    const tr = newTrackerAt(c, { silenceMs: defaultSilence('token'), toolMs: def.toolMs, stepTimeoutMs: def.stepTimeoutMs });
    for (const l of lines) feedSignals(tr, l.signals, l.raw);
    feedSignals(tr, exitSignals);
    assert.deepEqual(factsOf(tr, c.now), parsed.tracker);
  });
}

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
