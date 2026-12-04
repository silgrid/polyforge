// r11-parsed.test.ts — Go: internal/polyforge/supervise/parsed_export_test.go (polyforge#286 dev.29 HX1, gate G1/R11).
//
// Every harness stream under Go supervise's testdata goes through the TS translators line by line; the signals of
// each line and of the process exit (code 0) must equal the ones Go wrote to <stream>.parsed.json. The real pi session
// stream goes through the session-storage mapping (Go replay_test.go replaySignal) the same way. The tracker facts in
// the same files are D3c's (its Tracker), not the parse half's.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { newClaude, newPi } from '@polyforge/harness/parse';
import type { Translator, Sink } from '@polyforge/pf-engine/supervise';
import { RecSink, readFixtureLines, readParsed, superviseTestdata, type ParsedLine } from './helpers.ts';
import { replaySignal } from './replay.ts';

const opts = { timeout: 30_000 };

const streams = readdirSync(superviseTestdata).filter(name => name.endsWith('.jsonl') && name !== 'pi-session-replay.jsonl').sort();

function translatorFor(name: string, sink: Sink): Translator {
  if (name.startsWith('claude-')) return newClaude(sink);
  if (name.startsWith('pi-')) return newPi(sink);
  throw new Error(`testdata/${name}: no translator is known for it (claude-* or pi-*)`);
}

test('R11: the testdata holds the five harness streams and the session replay', opts, () => {
  assert.deepEqual(streams, [
    'claude-real-agent-call.jsonl', 'claude-stream-replay.jsonl', 'claude-subagent-call.jsonl',
    'pi-rpc-waitcall.jsonl', 'pi-subagent-call.jsonl',
  ]);
});

test('R11 red-green slice: the first line of claude-stream-replay.jsonl is life and a model call', opts, () => {
  const rec = new RecSink();
  newClaude(rec).feed(readFixtureLines('claude-stream-replay.jsonl')[0]!);
  assert.deepEqual(rec.log, readParsed('claude-stream-replay.jsonl').lines[0]!.signals);
  assert.deepEqual(rec.log, ['alive', 'waiting']);
});

for (const name of streams) {
  test(`R11 ${name}: every line's signals and the exit signals equal Go's parsed.json`, opts, () => {
    const want = readParsed(name);
    const rec = new RecSink();
    const tl = translatorFor(name, rec);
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
  });
}

test('R11 pi-session-replay.jsonl: the session-storage mapping equals Go replaySignal record for record', opts, () => {
  const name = 'pi-session-replay.jsonl';
  const want = readParsed(name);
  const rec = new RecSink();
  const lines: ParsedLine[] = [];
  readFixtureLines(name).forEach((line, i) => {
    const before = rec.log.length;
    replaySignal(rec, line);
    lines.push({ line: i + 1, signals: rec.log.slice(before) });
  });
  assert.equal(lines.length, 500);
  assert.deepEqual(lines, want.lines);
});
