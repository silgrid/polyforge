// The pi RPC frames (polyforge#286 dev.29 HX2, F12b) against the Go test double test/fakepi — the pi persona the
// Go e2e suites inject with --pi-bin — and small Node stand-ins for the shapes it never produces (a handled or
// refused message, silence, an early exit). Go: runtime/spawn_message_test.go, spawn_test.go TestPiRPCInitialPrompt,
// TestSpawnOnRecordFeedsEveryStdoutRecord.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DispositionHandled, DispositionQueued, DispositionStarted, messageText } from '@polyforge/pf-engine/spawn';
import { attachPi, PiCommandError, type PiFrames } from '@polyforge/harness/frame';
import type { PiRecord } from '@polyforge/harness/parse';
import { capsule, eventually, journal, logLines, node, startFake, until } from './helpers.ts';

const T = { timeout: 60_000 };

/** Every record the sink saw, in order. */
function recorder() {
  const records: PiRecord[] = [];
  const lines: string[] = [];
  return { records, lines, sink: (r: PiRecord, line: string) => { records.push(r); lines.push(line); } };
}

const types = (records: readonly PiRecord[]) => records.map(r => r.type);

test('a prompt to fakepi answers with its first frame', T, async t => {
  const c = await capsule(t);
  const child = await startFake(t, c, 'pi');
  const seen = recorder();
  const pi = attachPi(child, seen.sink);
  await until('fakepi announced its idle session', () => types(seen.records).includes('agent_settled'));
  const before = seen.records.length;
  await pi.send({ id: 'pf-init', type: 'prompt', message: 'begin the step' });
  await until('no frame after the prompt', () => seen.records.length > before);
  const first = seen.records[before]!;
  assert.equal(first.type, 'response');
  assert.deepEqual(first.raw, { id: 'pf-init', type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
  // the fake took it as the dispatch's first prompt, verbatim
  const prompts = await eventually('the prompt was not journaled', async () => (await journal(c, 'pi')).filter(e => e.kind === 'prompt'));
  assert.equal(prompts[0]!.n_in_session, 1);
  assert.equal(prompts[0]!.prompt_bytes, 'begin the step'.length);
});
