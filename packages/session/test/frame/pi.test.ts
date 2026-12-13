// The pi RPC frames (polyforge#286 dev.29 HX2, F12b) against the Go test double test/fakepi — the pi persona the
// Go e2e suites inject with --pi-bin — and small Node stand-ins for the shapes it never produces (a handled or
// refused message, silence, an early exit). Go: runtime/spawn_message_test.go, spawn_test.go TestPiRPCInitialPrompt,
// TestSpawnOnRecordFeedsEveryStdoutRecord.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DispositionHandled, DispositionQueued, DispositionStarted } from '../../src/frame/index.ts';
import { messageText } from '../../src/spawn/index.ts';
import { attachPi, PiCommandError, type PiFrames } from '../../src/frame/index.ts';
import type { PiRecord } from '../../src/parse/index.ts';
import { capsule, eventually, journal, logLines, node, startFake, until } from './helpers.ts';

const T = { timeout: 60_000 };

/** Every record the sink saw, in order. */
function recorder() {
  const records: PiRecord[] = [];
  const lines: string[] = [];
  return { records, lines, sink: (r: PiRecord, line: string) => { records.push(r); lines.push(line); } };
}

const types = (records: readonly PiRecord[]) => records.map(r => r.type);

test('a prompt to fakepi answers with its first frame (Go TestPiRPCInitialPrompt)', T, async t => {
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
  const prompts = await eventually('the prompt was not journaled', async () => (await journal(c, 'pi')).filter(e => e.type === 'prompt'));
  assert.equal(prompts[0]!.n_in_session, 1);
  assert.equal(prompts[0]!.prompt_bytes, 'begin the step'.length);
});

test('fakepi round trip: prompt → turn → settle; an idle message starts a turn; the process stays resident (Go TestPiSendMessageIdleStartsTurn, TestPiTurnRunningFollowsRunBoundary, TestPiHandleFaces)', T, async t => {
  const c = await capsule(t);
  const child = await startFake(t, c, 'pi');
  const seen = recorder();
  // the run state as each record arrives: the sink runs before the frames read the record, so it shows the state the
  // records before it left
  const running: boolean[] = [];
  let pi: PiFrames | undefined;
  pi = attachPi(child, record => {
    running.push(pi!.turnRunning());
    seen.sink(record, '');
  });
  await until('fakepi announced its idle session', () => types(seen.records).includes('agent_settled'));
  assert.equal(pi.turnRunning(), false);
  await pi.send({ id: 'pf-init', type: 'prompt', message: 'begin the step' });
  await until('the initial run never settled', () => types(seen.records).filter(x => x === 'agent_settled').length === 2);
  assert.deepEqual(types(seen.records), ['agent_settled', 'response', 'message_start', 'message_end', 'agent_start', 'turn_start', 'message_start',
    'message_update', 'message_update', 'message_update', 'message_update', 'message_end', 'turn_end', 'agent_end',
    'agent_settled']);
  const message = { role: 'user', content: [{ type: 'text', text: 'begin the step' }] };
  assert.deepEqual(seen.records[2]!.raw, { type: 'message_start', message });
  assert.deepEqual(seen.records[3]!.raw, { type: 'message_end', message });
  // The sink observes the state before agent_start (index 4) and before agent_settled (index 14) clears it.
  assert.deepEqual(running, [false, false, false, false, false, ...Array<boolean>(10).fill(true)]);
  assert.equal(pi.turnRunning(), false);
  // the step's first owner message (Go pf-msg-<spawn_n>-<n>, the marker on its own line)
  const text = messageText({ key: '2026-11-10T12:00:00.000Z', text: 'owner: carry on\n' });
  const d = await pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', text);
  assert.deepEqual(d, { commandID: 'pf-msg-1-1', disposition: DispositionStarted });
  await until('the message run never settled', () => types(seen.records).filter(x => x === 'agent_settled').length === 3);
  const d2 = await pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-2', 'owner: and this');
  assert.deepEqual(d2, { commandID: 'pf-msg-1-2', disposition: DispositionStarted });
  const prompts = await eventually('three prompts', async () => {
    const got = (await journal(c, 'pi')).filter(e => e.type === 'prompt');
    return got.length === 3 ? got : [];
  });
  assert.deepEqual(prompts.map(p => p.n_in_session), [1, 2, 3]);
  assert.equal(prompts[1]!.prompt_bytes, Buffer.byteLength(text));
  assert.equal(pi.done(), false);
  // fakepi parks on stdin EOF (it outlives a daemon crash); the station's teardown kills it
  pi.closeInput();
  await assert.rejects(pi.steer(AbortSignal.timeout(1000), 'pf-msg-1-3', 'late'), { message: 'runtime: agent stdio closed' });
  process.kill(-child.pid!, 'SIGKILL');
  const exit = await pi.exited;
  assert.equal(exit.code, -1);
  assert.equal(exit.signal, 'killed');
  await assert.rejects(pi.steer(AbortSignal.timeout(1000), 'pf-msg-1-4', 'gone'), { message: `runtime: harness process ${child.pid} is gone` });
});

test('mid-run a message is queued, never refused; a bare prompt mid-run is refused with pi\'s words (Go TestPiSendMessageMidRunQueued)', T, async t => {
  const c = await capsule(t, { actions: [{ do: 'envelope', id: 'build', park: true }] });
  const child = await startFake(t, c, 'pi');
  const seen = recorder();
  const pi = attachPi(child, seen.sink);
  await until('the parked run never opened', () => pi.turnRunning(), 10_000);
  const d = await pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'owner: stop and read this');
  assert.deepEqual(d, { commandID: 'pf-msg-1-1', disposition: DispositionQueued });
  assert.equal(pi.turnRunning(), true);
  const refused = await pi.request(AbortSignal.timeout(5000), { id: 'bare', type: 'prompt', message: 'hello' }).then(() => null, (err: unknown) => err);
  assert.ok(refused instanceof PiCommandError);
  assert.equal(refused.id, 'bare');
  assert.equal(refused.command, 'prompt');
  assert.match(refused.message, /^Agent is already processing\. Specify streamingBehavior/);
});

/** A Node stand-in for pi --mode rpc: answers each command with answer(command) (a JSON value, or null for silence). */
function piStandIn(t: Parameters<typeof node>[0], answer: string) {
  return node(t, `
    const answer = ${answer};
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        const command = JSON.parse(buffer.slice(0, end));
        const out = answer(command);
        if (out) process.stdout.write(out);
      }
    });
    process.stdin.on('end', () => process.exit(0));`);
}

const rec = (o: object) => `JSON.stringify(${JSON.stringify(o)}) + '\\n'`;

test('a message an input handler consumed is handled', T, async t => {
  const child = piStandIn(t, `c => JSON.stringify({ id: c.id, type: 'response', command: c.type, success: true, data: { disposition: 'handled' } }) + '\\n'`);
  const pi = attachPi(child, () => {});
  assert.deepEqual(await pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', '/compact'), { commandID: 'pf-msg-1-1', disposition: DispositionHandled });
});

test('a refused message is an error carrying pi\'s text, and leaves nothing pending (Go TestPiSendMessageRefusedIsError)', T, async t => {
  const child = piStandIn(t, `c => JSON.stringify({ id: c.id, type: 'response', command: c.type, success: false, error: 'Agent is already processing.' }) + '\\n'`);
  const pi = attachPi(child, () => {});
  await assert.rejects(pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'hello'),
    { message: 'runtime: harness refused message pf-msg-1-1: Agent is already processing.' });
  // a late duplicate response for the same id is nobody's
  await assert.rejects(pi.steer(AbortSignal.timeout(5000), 'pf-msg-1-2', 'again'), /refused message pf-msg-1-2/);
});

test('no response within the signal: the wait ends unanswered; an exit ends it too (Go TestPiSendMessageUnansweredIsBoundedByCtx)', T, async t => {
  const silent = attachPi(piStandIn(t, 'c => null'), () => {});
  const started = Date.now();
  await assert.rejects(silent.steer(AbortSignal.timeout(300), 'pf-msg-1-1', 'anyone there'),
    { message: 'runtime: harness command pf-msg-1-1 unanswered: context deadline exceeded' });
  assert.ok(Date.now() - started < 3000);
  const controller = new AbortController();
  const waiting = silent.request(controller.signal, { type: 'get_state' });
  controller.abort();
  await assert.rejects(waiting, { message: 'runtime: harness command 1 unanswered: context canceled' });

  const dying = attachPi(node(t, `process.stdin.once('data', () => process.exit(4))`), () => {});
  await assert.rejects(dying.request(AbortSignal.timeout(5000), { id: 'x', type: 'get_state' }),
    { message: 'runtime: harness exited before answering command x' });
  assert.equal((await dying.exited).code, 4);
});

test('the response settles at its place in the stream, before the records after it reach the sink', T, async t => {
  // one write carries the response and the run's first record (pi's wire order)
  const child = piStandIn(t, `c => ${rec({ id: '1', type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } })} + ${rec({ type: 'agent_start' })}`);
  const seen: string[] = [];
  const pi = attachPi(child, r => seen.push(r.type));
  let atResponse: string[] = [];
  const response = await pi.request(AbortSignal.timeout(5000), { type: 'prompt', message: 'go' }, () => { atResponse = [...seen]; });
  assert.deepEqual(atResponse, ['response']);
  assert.deepEqual(response.data, { disposition: 'started' });
});

test('ids: assigned "1", "2", … when absent; a response naming another command is refused; a fire-and-forget refusal is logged', T, async t => {
  const child = piStandIn(t, `c => c.type === 'get_commands'
    ? JSON.stringify({ id: c.id, type: 'response', command: 'get_state', success: true }) + '\\n'
    : JSON.stringify({ id: c.id, type: 'response', command: c.type, success: c.id !== 'pf-init', error: 'no model', data: {} }) + '\\n'`);
  const { log, lines } = logLines();
  const lines2: string[] = [];
  const pi = attachPi(child, (_, line) => lines2.push(line), { log });
  assert.equal((await pi.request(AbortSignal.timeout(5000), { type: 'get_state' })).id, '1');
  assert.equal((await pi.request(AbortSignal.timeout(5000), { type: 'get_state' })).id, '2');
  const mismatch = await pi.request(AbortSignal.timeout(5000), { type: 'get_commands' }).then(() => null, (e: unknown) => e);
  assert.ok(mismatch instanceof PiCommandError);
  assert.equal(mismatch.message, 'Invalid Pi RPC response');
  await pi.send({ id: 'pf-init', type: 'prompt', message: 'begin' });
  await until('the refusal was not logged', () => lines.length === 1);
  assert.deepEqual(lines, ['runtime: harness command pf-init failed: no model']);
});

test('the wire: one JSON line per command, id first then type then its fields (Go piCommand order)', T, async t => {
  const child = node(t, `
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        process.stdout.write(JSON.stringify({ type: 'echo', line: buffer.slice(0, end) }) + '\\n');
      }
    });`);
  const echoed: string[] = [];
  const pi = attachPi(child, r => echoed.push(String(r.raw.line)));
  await pi.send({ id: 'pf-init', type: 'prompt', message: 'begin <the> step & "go"' });
  void pi.steer(AbortSignal.timeout(200), 'pf-msg-1-1', 'owner').catch(() => {});
  await pi.write({ type: 'extension_ui_response', id: 'd1', cancelled: true });
  await until('three lines echoed', () => echoed.length === 3);
  assert.deepEqual(echoed, [
    '{"id":"pf-init","type":"prompt","message":"begin <the> step & \\"go\\""}',
    '{"id":"pf-msg-1-1","type":"prompt","message":"owner","streamingBehavior":"steer"}',
    '{"type":"extension_ui_response","id":"d1","cancelled":true}',
  ]);
});
