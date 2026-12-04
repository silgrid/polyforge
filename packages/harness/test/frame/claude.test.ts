// The claude stream-json frames (polyforge#286 dev.29 HX2, F12b) against the Go test double's claude persona (the
// fake the Go e2e suites inject with --claude-bin) and Node stand-ins for the shapes it never produces. Go:
// runtime/claudespawn_test.go TestClaudeSpawnStreamJSONPromptKeepsStdinOpen, TestClaudeSendMessageMidTurnIsQueued,
// TestClaudeSendMessageUnacknowledgedIsBoundedByCtx, TestClaudeLoneCompletedIsNotDelivered;
// claude_disposition_test.go TestClaudeDispositionFollowsTheStreamNotTheWakeUp.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DispositionQueued, DispositionStarted, messageText } from '@polyforge/pf-engine/spawn';
import {
  attachClaude, ClaudeControlError, ClaudeLifecycleCompleted, ClaudeStreamInputArgs, ClaudeStreamOutputArgs, claudeUserMessage,
} from '@polyforge/harness/frame';
import type { ClaudeRecord } from '@polyforge/harness/parse';
import { capsule, eventually, journal, node, startFake, until } from './helpers.ts';

const T = { timeout: 60_000 };

const types = (records: readonly ClaudeRecord[]) => records.map(r => r.subtype ? `${r.type}/${r.subtype}` : r.type);

test('the transport flags and the user message line (Go claudeUserMessage, V userInput)', T, () => {
  assert.deepEqual(ClaudeStreamOutputArgs, ['--output-format', 'stream-json', '--verbose', '--include-partial-messages']);
  assert.deepEqual(ClaudeStreamInputArgs, ['--input-format', 'stream-json']);
  assert.equal(ClaudeLifecycleCompleted, 'completed');
  assert.equal(claudeUserMessage('pf-init-1', 'do <it> & "go"'),
    '{"type":"user","uuid":"pf-init-1","message":{"role":"user","content":"do <it> & \\"go\\""}}');
  // V's prompt with an image: content blocks
  assert.equal(claudeUserMessage('u', [{ type: 'text', text: 'see' }]),
    '{"type":"user","uuid":"u","message":{"role":"user","content":[{"type":"text","text":"see"}]}}');
});

test('fakeclaude round trip: the prompt opens a turn, stdin stays open, an idle message starts its own turn, EOF ends it (Go TestClaudeSpawnStreamJSONPromptKeepsStdinOpen)', T, async t => {
  const c = await capsule(t);
  const child = await startFake(t, c, 'claude');
  const records: ClaudeRecord[] = [];
  const claude = attachClaude(child, r => records.push(r));
  await claude.send('pf-init-1', 'build the thing');
  await until('the prompt turn never ended', () => types(records).includes('result/success'));
  assert.deepEqual(types(records), ['system/init', 'assistant', 'result/success']);
  assert.equal(claude.turnRunning(), false);
  // the fake took the prompt as a stream-json message whose uuid is the dispatch's init id
  const spawned = await eventually('no spawn journal', async () => (await journal(c, 'claude')).filter(e => e.type === 'spawn'));
  assert.equal(spawned[0]!.stdin_stream_json, true);
  assert.equal(spawned[0]!.init_uuid, 'pf-init-1');
  // idle: queued (not while a turn runs), then started — started
  const text = messageText({ key: 'k1', text: 'owner: one more thing' });
  assert.deepEqual(await claude.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', text), { commandID: 'pf-msg-1-1', disposition: DispositionStarted });
  await until('the message turn never ended', () => types(records).filter(x => x === 'result/success').length === 2);
  assert.deepEqual(records.filter(r => r.type === 'command_lifecycle').map(r => r.raw.state), ['queued', 'started', 'completed']);
  const messages = await eventually('the message was not journaled', async () => (await journal(c, 'claude')).filter(e => e.type === 'message'));
  assert.equal(messages[0]!.text, text);
  // EOF while idle: claude exits 0
  claude.closeInput();
  const exit = await claude.exited;
  assert.deepEqual(exit, { code: 0, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false });
  const exits = await eventually('no exit journal', async () => (await journal(c, 'claude')).filter(e => e.type === 'exit'));
  assert.equal(exits[0]!.reason, 'stdin_eof');
});

test('a message while a turn runs is queued at once (the running turn takes it after its tool call) (Go TestClaudeSendMessageMidTurnIsQueued)', T, async t => {
  const c = await capsule(t, { actions: [{ do: 'envelope', id: 'build', tool_hang: true }] });
  const child = await startFake(t, c, 'claude');
  const records: ClaudeRecord[] = [];
  const claude = attachClaude(child, r => records.push(r));
  await claude.send('pf-init-1', 'build the thing');
  await until('the tool call never started', () => records.some(r => r.type === 'assistant'));
  assert.equal(claude.turnRunning(), true);
  assert.deepEqual(await claude.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'owner: stop'), { commandID: 'pf-msg-1-1', disposition: DispositionQueued });
  assert.equal(claude.turnRunning(), true);
});

/** A Node stand-in for claude: for each stdin user message, writes answer(uuid) (records, one per line). */
function claudeStandIn(t: Parameters<typeof node>[0], answer: string, before = '') {
  return node(t, `
    const answer = ${answer};
    const lc = (id, state) => JSON.stringify({ type: 'command_lifecycle', command_uuid: id, state });
    process.stdout.write(${JSON.stringify(before)});
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        const m = JSON.parse(buffer.slice(0, end));
        const out = answer(m);
        if (out.length) process.stdout.write(out.join('\\n') + '\\n');
      }
    });
    process.stdin.on('end', () => process.exit(0));`);
}

const init = '{"type":"system","subtype":"init","session_id":"s"}';
const result = '{"type":"result","subtype":"success","is_error":false}';

test('the disposition follows the stream, not the wake-up (Go TestClaudeDispositionFollowsTheStreamNotTheWakeUp)', T, async t => {
  // idle: queued, started and the new turn's init in one write — started, although a turn runs by the time anyone looks
  const idle = attachClaude(claudeStandIn(t, `m => [lc(m.uuid, 'queued'), lc(m.uuid, 'started'), ${JSON.stringify(init)}]`, `${init}\n${result}\n`), () => {});
  await until('the stand-in never settled', () => !idle.turnRunning());
  assert.equal((await idle.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'words')).disposition, DispositionStarted);
  assert.equal(idle.turnRunning(), true);
  // mid-turn: queued, started, then the turn's result — queued, although the turn is over by then
  const midTurn = attachClaude(claudeStandIn(t, `m => [lc(m.uuid, 'queued'), lc(m.uuid, 'started'), ${JSON.stringify(result)}]`, `${init}\n`), () => {});
  await until('the stand-in never opened its turn', () => midTurn.turnRunning());
  assert.equal((await midTurn.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'words')).disposition, DispositionQueued);
  assert.equal(midTurn.turnRunning(), false);
});

test('a lone completed (a uuid the session already holds) is not delivered (Go TestClaudeLoneCompletedIsNotDelivered)', T, async t => {
  const claude = attachClaude(claudeStandIn(t, `m => [lc(m.uuid, 'completed')]`), () => {});
  await assert.rejects(claude.steer(AbortSignal.timeout(5000), 'pf-msg-2-1', 'did you get this?'), {
    message: 'runtime: harness dropped message pf-msg-2-1: claude completed it without queuing or starting it (a uuid its session already holds?)',
  });
  // completed after queued is the normal end of a taken message
  const taken = attachClaude(claudeStandIn(t, `m => [lc(m.uuid, 'queued'), lc(m.uuid, 'completed')]`), () => {});
  assert.equal((await taken.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'x')).disposition, DispositionStarted);
});

test('unacknowledged within the signal: an error; queued while idle and then the signal ends: queued; an exit ends the wait (Go TestClaudeSendMessageUnacknowledgedIsBoundedByCtx)', T, async t => {
  const mute = attachClaude(claudeStandIn(t, `m => []`), () => {});
  await assert.rejects(mute.steer(AbortSignal.timeout(300), 'pf-msg-1-1', 'anyone?'),
    { message: 'runtime: harness message pf-msg-1-1 unacknowledged: context deadline exceeded' });
  const queuedOnly = attachClaude(claudeStandIn(t, `m => [lc(m.uuid, 'queued')]`), () => {});
  assert.deepEqual(await queuedOnly.steer(AbortSignal.timeout(300), 'pf-msg-1-1', 'later'), { commandID: 'pf-msg-1-1', disposition: DispositionQueued });
  const dying = attachClaude(node(t, `process.stdin.once('data', () => process.exit(1))`), () => {});
  await assert.rejects(dying.steer(AbortSignal.timeout(5000), 'pf-msg-1-1', 'x'),
    { message: 'runtime: harness exited before acknowledging message pf-msg-1-1' });
  await assert.rejects(dying.steer(AbortSignal.timeout(5000), 'pf-msg-1-2', 'x'), /^Error: runtime: harness process \d+ is gone$/);
});

test('control requests pair with their control_response; an error answer is a ClaudeControlError', T, async t => {
  const child = node(t, `
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        const m = JSON.parse(buffer.slice(0, end));
        if (m.type !== 'control_request') continue;
        const response = m.request.subtype === 'set_model'
          ? { subtype: 'success', request_id: m.request_id, response: { model: m.request.model } }
          : { subtype: 'error', request_id: m.request_id, error: 'Unsupported control request' };
        // an unrelated response first: nobody's
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'other' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
      }
    });`);
  const records: ClaudeRecord[] = [];
  const claude = attachClaude(child, r => records.push(r));
  assert.deepEqual(await claude.control(AbortSignal.timeout(5000), { subtype: 'set_model', model: 'opus' }, 'req-1'), { model: 'opus' });
  const refused = await claude.control(AbortSignal.timeout(5000), { subtype: 'interrupt' }).then(() => null, (e: unknown) => e);
  assert.ok(refused instanceof ClaudeControlError);
  assert.equal(refused.message, 'Unsupported control request');
  assert.match(refused.requestID, /^[0-9a-f-]{36}$/);
  // every record reached the sink, ours included
  assert.equal(records.filter(r => r.type === 'control_response').length, 4);
  const silent = attachClaude(node(t, 'setInterval(() => {}, 1000)'), () => {});
  await assert.rejects(silent.control(AbortSignal.timeout(200), { subtype: 'get_context_usage' }, 'r'),
    { message: 'runtime: harness control request r unanswered: context deadline exceeded' });
});
