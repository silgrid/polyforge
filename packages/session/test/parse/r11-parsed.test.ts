// Every recorded harness stream goes through the translators: the signals of each line and of the exit, and the Tracker's
// facts after the stream, must equal those in <stream>.parsed.json.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { ClaudeTranslator, PiTranslator } from '../../src/parse/index.ts';
import { type ExitInfo, type OutputKind, type Sink, type Translator } from '../../src/parse/index.ts';
import { defaultSilence, fillDefaults, Tracker } from '../../src/supervise/index.ts';
import { RecSink, readFixtureLines, readParsed, superviseTestdata, type ParsedLine } from './helpers.ts';

const opts = { timeout: 30_000 };

function fan(...sinks: Sink[]): Sink {
  return {
    alive: () => sinks.forEach(s => s.alive()),
    noise: () => sinks.forEach(s => s.noise()),
    waitingModel: () => sinks.forEach(s => s.waitingModel()),
    modelOutput: (k: OutputKind) => sinks.forEach(s => s.modelOutput(k)),
    toolStart: (id: string, n: string, a: string) => sinks.forEach(s => s.toolStart(id, n, a)),
    toolEnd: (id: string, n: string) => sinks.forEach(s => s.toolEnd(id, n)),
    toolActive: (id: string) => sinks.forEach(s => s.toolActive(id)),
    turnEnded: (ok: boolean, e: string) => sinks.forEach(s => s.turnEnded(ok, e)),
    errorSeen: (e: string) => sinks.forEach(s => s.errorSeen(e)),
    processExit: (i: ExitInfo) => sinks.forEach(s => s.processExit(i)),
    contextWindow: (m: string, w: number) => sinks.forEach(s => s.contextWindow(m, w)),
  };
}

/** In the parsed.json shape. */
function factsOf(tr: Tracker, at: Date): unknown {
  const s = tr.snapshot(at);
  return {
    work_signals: s.workSignals, noise_count: s.noiseCount, waiting: s.waiting, model_calls_completed: s.modelCallLatenciesMs.length,
    running_tools: s.tools.length ? s.tools.map(r => `${r.name}:${r.id}`) : null,
    turn_ended: s.turnEnded, turn_error: s.turnError, turn_error_text: s.turnErrText, last_error: s.lastError,
    exit: s.exit && { code: s.exit.code, ...(s.exit.signal ? { signal: s.exit.signal } : {}), ...(s.exit.lastError ? { last_error: s.exit.lastError } : {}) },
    context_windows: s.contextWindows && Object.fromEntries(s.contextWindows),
  };
}

/** Without the counters the Tracker no longer keeps; provenance-ok: the recorded files still carry them. */
function recordedTracker(parsed: { tracker: unknown }): unknown {
  const { tool_calls, recent_files, wait_calls, wait_seconds, wait_call_list, ...rest } = parsed.tracker as Record<string, unknown>;
  void tool_calls; void recent_files; void wait_calls; void wait_seconds; void wait_call_list;
  return rest;
}

const streams = readdirSync(superviseTestdata).filter(name => name.endsWith('.jsonl') && name !== 'pi-session-replay.jsonl').sort();

function translatorFor(name: string, sink: Sink): Translator {
  if (name.startsWith('claude-')) return new ClaudeTranslator(sink);
  if (name.startsWith('pi-')) return new PiTranslator(sink);
  throw new Error(`testdata/${name}: no translator is known for it (claude-* or pi-*)`);
}

for (const name of streams) {
  test(`${name}: every line's signals, the exit signals and the Tracker's facts equal Go's parsed.json`, opts, () => {
    const want = readParsed(name) as ReturnType<typeof readParsed> & { tracker: unknown };
    const rec = new RecSink();
    // As the files were recorded: Unix 1000, token granularity, the default Y and T.
    const clock = new Date(1_000_000);
    const def = fillDefaults({});
    const tr = new Tracker(1, () => clock);
    tr.begin({ kind: 'step_started', step: 's', spawnN: 1, harness: '', startedAt: clock,
      thresholds: { silenceMs: defaultSilence('token'), toolMs: def.toolMs, stepTimeoutMs: def.stepTimeoutMs } });
    const tl = translatorFor(name, fan(rec, tr));
    assert.equal(tl.name(), want.translator);
    assert.equal(tl.granularity(), want.granularity);
    const lines: ParsedLine[] = [];
    readFixtureLines(name).forEach((line, i) => {
      const before = rec.log.length;
      tl.feed(line);
      lines.push({ line: i + 1, signals: rec.log.slice(before) });
    });
    const before = rec.log.length;
    tl.exit({ code: 0 });
    assert.deepEqual(lines, want.lines);
    assert.deepEqual(rec.log.slice(before), want.exit_signals);
    assert.deepEqual(factsOf(tr, clock), recordedTracker(want));
  });
}
