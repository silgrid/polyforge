import assert from 'node:assert/strict';
import test from 'node:test';
import { watchTurn } from '../src/service/watch.ts';

test('stall resets on work, never on chatter, and closes with the turn', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: 100 }, kind => events.push(kind));
  t.mock.timers.tick(80);
  watch.feed('{"type":"agent_start"}');
  t.mock.timers.tick(80);
  watch.feed('{"type":"response"}');
  assert.deepEqual(events, []);
  t.mock.timers.tick(21);
  assert.deepEqual(events, ['step.stalled']);
  watch.close();
  t.mock.timers.tick(10_000_000);
  assert.equal(events.length, 1);
});

test('UI chatter loses to silence before a simultaneous stall and timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: 5000, silenceWindowMs: 5000, stepTimeoutMs: 5000 },
    (kind, cause) => events.push(`${kind}:${cause}`));
  t.mock.timers.tick(4999);
  watch.feed('{"type":"extension_ui_request"}');
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  t.mock.timers.tick(60_000);
  assert.deepEqual(events, ['step.ended:harness_silent']);
});

test('model deltas keep the turn alive, but a heartbeat cannot extend the model deadline', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const causes: unknown[] = [];
  const watch = watchTurn('claude', { silenceWindowMs: 5000 }, (_, cause) => causes.push(cause));
  watch.feed('{"type":"system","subtype":"init"}');
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4000);
    watch.feed('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta"}}}');
  }
  t.mock.timers.tick(4999);
  watch.feed('{"type":"stream_event","event":{"type":"ping"}}');
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(causes, ['model_hung']);
});

test('a live tool gets its full window even when silence is shorter', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const causes: unknown[] = [];
  const watch = watchTurn('pi', { silenceWindowMs: 1000, toolWindowMs: 30000 }, (_, cause) => causes.push(cause));
  watch.feed('{"type":"turn_start"}');
  watch.feed('{"type":"tool_execution_start","toolCallId":"t","toolName":"bash"}');
  t.mock.timers.tick(29999);
  watch.feed('{"type":"tool_execution_update","toolCallId":"t","toolName":"bash"}');
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(causes, ['tool_hung']);
});

test('an unacknowledged final turn observes the grace but a provider retry is not final', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { modelErrorGraceMs: 750 }, (kind, cause) => events.push(`${kind}:${cause}`));
  const messages = [{ role: 'assistant', stopReason: 'error', errorMessage: '429 Too Many Requests' }];
  watch.feed(JSON.stringify({ type: 'agent_end', messages, willRetry: true }));
  t.mock.timers.tick(1000);
  watch.feed(JSON.stringify({ type: 'agent_end', messages, willRetry: false }));
  t.mock.timers.tick(749);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.ended:model_error']);
});

test('a model waiting for quota gets one reminder after an hour', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: -1, stepTimeoutMs: 0 }, kind => events.push(kind));
  watch.feed(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limit (429)' } }));
  t.mock.timers.tick(3_599_999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.model_wait']);
  watch.close();
});

test('a continued request restores model waiting without resetting the tracker start or step budget', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { silenceWindowMs: 5000, stepTimeoutMs: 3000, stallWindowMs: -1 }, (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  t.mock.timers.tick(1000);
  watch.requestStarted();
  assert.equal(watch.progress().ageSec, 1);
  t.mock.timers.tick(1999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.equal(events.length, 1);
  assert.match(events[0]!, /^step\.overtime:step_timeout_/);
  watch.close();
});

test('a waiting round suppresses no-output verdicts but keeps the step budget', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { silenceWindowMs: 100, modelErrorGraceMs: 100, stepTimeoutMs: 1000, stallWindowMs: -1 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  watch.feed('{"type":"agent_end","messages":[]}');
  watch.waiting();
  t.mock.timers.tick(500);
  assert.deepEqual(events, []);
  t.mock.timers.tick(500);
  assert.match(events[0] ?? '', /^step\.overtime:step_timeout_/);
  watch.close();
});

test('a waiting round deadline cause at budget expiry is not a no-output cause', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const watch = watchTurn('pi', { silenceWindowMs: 100, modelErrorGraceMs: 100, stepTimeoutMs: 1000, stallWindowMs: -1 }, () => {});
  watch.feed('{"type":"agent_end","messages":[]}');
  watch.waiting();
  t.mock.timers.tick(500);
  assert.equal(watch.deadlineCause(1000), undefined);
  watch.close();
});

test('updating limits keeps a running tool in the tracker', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { silenceWindowMs: 100, toolWindowMs: 300, stepTimeoutMs: 0, stallWindowMs: -1 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  watch.feed('{"type":"tool_execution_start","toolCallId":"t","toolName":"bash"}');
  t.mock.timers.tick(250);
  watch.updateLimits({ silenceWindowMs: 100, toolWindowMs: 300, stepTimeoutMs: 0, stallWindowMs: -1 });
  t.mock.timers.tick(49);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.equal(events.length, 1);
  assert.match(events[0]!, /^step\.stalled:tool_hung/);
  t.mock.timers.tick(10_000);
  assert.equal(events.length, 1);
  watch.close();
});

test('held time is neither judged nor counted', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('claude', { stallWindowMs: 1000, silenceWindowMs: 5000, stepTimeoutMs: 8000, modelErrorGraceMs: 500 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  watch.feed('{"type":"system","subtype":"init"}');
  t.mock.timers.tick(900);
  watch.feed('{"type":"assistant","error":"rate_limit","message":{"role":"assistant","content":[{"type":"text","text":"You\'ve hit your 5-hour limit"}]}}');
  watch.feed('{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"You\'ve hit your 5-hour limit"}');
  watch.hold();
  t.mock.timers.tick(10 * 3_600_000);
  assert.deepEqual(events, []);
  assert.equal(watch.heldMs(), 10 * 3_600_000);
  watch.requestStarted();
  assert.equal(watch.progress().ageSec, 0);
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(900);
    watch.feed('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta"}}}');
  }
  assert.deepEqual(events, []);
  assert.equal(watch.heldMs(), 10 * 3_600_000);
  t.mock.timers.tick(800);
  assert.match(events[0] ?? '', /^step\.overtime:step_timeout_/);
  assert.equal(events.length, 1);
  watch.close();
});

test('a Pi sub-agent at work outlasts the tool window, a silent one does not', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  function run(toolName: string, updates: boolean) {
    const events: string[] = [];
    const watch = watchTurn('pi', { toolWindowMs: 300, silenceWindowMs: 60_000, stallWindowMs: -1 }, (kind, cause) => events.push(`${kind} ${cause}`));
    watch.feed(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c', toolName, args: {} }));
    for (let ms = 0; ms < 700; ms += 50) {
      t.mock.timers.tick(50);
      if (updates) watch.feed(JSON.stringify({ type: 'tool_execution_update', toolCallId: 'c', toolName, partialResult: {} }));
    }
    watch.close();
    return events;
  }
  assert.deepEqual(run('Agent', true), []);
  assert.deepEqual(run('Agent', false), ['step.stalled tool_hung']);
  assert.deepEqual(run('bash', true), ['step.stalled tool_hung']);
});

test('ACP backgrounded command stays exempt during commandActive including chained commands and keeps step budget', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('acp', { silenceWindowMs: 5000, toolWindowMs: 10_000, stepTimeoutMs: 60_000, stallWindowMs: 4000 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  const acpUpdate = (update: Record<string, unknown>) => JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update },
  });
  watch.feed(acpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run_command', rawInput: {} }));
  watch.feed(acpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }));
  watch.commandActive(true);
  t.mock.timers.tick(15_000);
  assert.deepEqual(events, []);
  watch.commandActive(false);
  t.mock.timers.tick(3000);
  assert.deepEqual(events, []);
  watch.commandActive(true);
  t.mock.timers.tick(15_000);
  assert.deepEqual(events, []);
  t.mock.timers.tick(27_000);
  assert.equal(events.length, 1);
  assert.match(events[0]!, /^step\.overtime:step_timeout_/);
  watch.close();
});

test('ending a command longer than stallWindowMs refreshes lastWork for a full new window', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('acp', { stallWindowMs: 1000, silenceWindowMs: 5000, stepTimeoutMs: 0 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  const thought = JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working' } } },
  });
  watch.feed(thought);
  watch.commandActive(true);
  t.mock.timers.tick(3000);
  assert.deepEqual(events, []);
  watch.commandActive(false);
  assert.deepEqual(events, []);
  t.mock.timers.tick(999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.stalled:']);
  watch.close();

  const noExemption: string[] = [];
  const plain = watchTurn('acp', { stallWindowMs: 1000, silenceWindowMs: 5000, stepTimeoutMs: 0 },
    (kind, cause) => noExemption.push(`${kind}:${cause ?? ''}`));
  plain.feed(thought);
  t.mock.timers.tick(1000);
  assert.deepEqual(noExemption, ['step.stalled:']);
  plain.close();
});

test('an open tool with model output during commandActive does not fire model_hung on command end and restarts wait on tool end', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('acp', { silenceWindowMs: 1000, toolWindowMs: 10_000, stepTimeoutMs: 0, stallWindowMs: -1 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  const acpUpdate = (update: Record<string, unknown>) => JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update },
  });
  watch.feed(acpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', rawInput: {} }));
  watch.commandActive(true);
  t.mock.timers.tick(100);
  watch.feed(acpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still running' } }));
  t.mock.timers.tick(5000);
  assert.deepEqual(events, []);
  watch.commandActive(false);
  assert.deepEqual(events, []);
  t.mock.timers.tick(500);
  assert.deepEqual(events, []);
  watch.feed(acpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }));
  t.mock.timers.tick(999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.stalled:model_hung']);
  watch.close();
});

test('model_hung and tool_hung notify step.stalled once without spinning, re-arm on new work and keep stepTimeoutMs and deadlineCause', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('claude', { silenceWindowMs: 1000, toolWindowMs: 3000, stepTimeoutMs: 20_000, stallWindowMs: -1 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  watch.feed('{"type":"system","subtype":"init"}');
  t.mock.timers.tick(1000);
  assert.deepEqual(events, ['step.stalled:model_hung']);
  assert.equal(watch.deadlineCause(20_000), 'model_hung');
  t.mock.timers.tick(5000);
  assert.deepEqual(events, ['step.stalled:model_hung']);
  watch.feed('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta"}}}');
  t.mock.timers.tick(999);
  assert.deepEqual(events, ['step.stalled:model_hung']);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.stalled:model_hung', 'step.stalled:model_hung']);
  t.mock.timers.tick(13_000);
  assert.equal(events.length, 3);
  assert.match(events[2]!, /^step\.overtime:step_timeout_/);
  watch.close();

  const toolEvents: string[] = [];
  const toolWatch = watchTurn('pi', { silenceWindowMs: 1000, toolWindowMs: 2000, stepTimeoutMs: 10_000, stallWindowMs: -1 },
    (kind, cause) => toolEvents.push(`${kind}:${cause ?? ''}`));
  toolWatch.feed('{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash"}');
  t.mock.timers.tick(2000);
  assert.deepEqual(toolEvents, ['step.stalled:tool_hung']);
  assert.equal(toolWatch.deadlineCause(10_000), 'tool_hung');
  t.mock.timers.tick(8000);
  assert.equal(toolEvents.length, 2);
  assert.match(toolEvents[1]!, /^step\.overtime:step_timeout_/);
  toolWatch.close();
});

test('a stall reminder before initial work does not suppress harness_silent', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: 100, silenceWindowMs: 500, stepTimeoutMs: 5000 },
    (kind, cause) => events.push(`${kind}:${cause ?? ''}`));
  t.mock.timers.tick(100);
  assert.deepEqual(events, ['step.stalled:']);
  t.mock.timers.tick(400);
  assert.deepEqual(events, ['step.stalled:', 'step.ended:harness_silent']);
  watch.close();
});

test('mixed silence windows notify step.stalled once per quiet interval and rearm on same-tool output', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const acpEvents: string[] = [];
  const acp = watchTurn('acp', { silenceWindowMs: 1000, toolWindowMs: 3000, stallWindowMs: -1, stepTimeoutMs: 10_000 },
    (kind, cause) => acpEvents.push(`${kind}:${cause ?? ''}`));
  const acpUpdate = (update: Record<string, unknown>) => JSON.stringify({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update },
  });
  acp.feed(acpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash' }));
  t.mock.timers.tick(100);
  acp.feed(acpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still running' } }));
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1900);
  assert.deepEqual(acpEvents, ['step.stalled:model_hung']);
  t.mock.timers.tick(7000);
  assert.deepEqual(acpEvents, ['step.stalled:model_hung', 'step.overtime:step_timeout_long_task']);
  acp.close();

  const shortStallEvents: string[] = [];
  const shortStall = watchTurn('pi', { silenceWindowMs: 1000, toolWindowMs: 3000, stallWindowMs: 500, stepTimeoutMs: 10_000 },
    (kind, cause) => shortStallEvents.push(`${kind}:${cause ?? ''}`));
  shortStall.feed(JSON.stringify({ type: 'turn_start' }));
  t.mock.timers.tick(500);
  t.mock.timers.tick(500);
  assert.deepEqual(shortStallEvents, ['step.stalled:']);
  t.mock.timers.tick(9000);
  assert.deepEqual(shortStallEvents, ['step.stalled:', 'step.overtime:step_timeout_long_task']);
  shortStall.close();

  const rearmEvents: string[] = [];
  const rearm = watchTurn('pi', { silenceWindowMs: 1000, toolWindowMs: 3000, stallWindowMs: 3000, stepTimeoutMs: 10_000 },
    (kind, cause) => rearmEvents.push(`${kind}:${cause ?? ''}`));
  rearm.feed(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }));
  t.mock.timers.tick(3000);
  assert.deepEqual(rearmEvents, ['step.stalled:tool_hung']);
  t.mock.timers.tick(1000);
  rearm.feed(JSON.stringify({
    type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'new output' }] },
  }));
  assert.deepEqual(rearmEvents, ['step.stalled:tool_hung']);
  t.mock.timers.tick(3000);
  assert.deepEqual(rearmEvents, ['step.stalled:tool_hung', 'step.stalled:']);
  t.mock.timers.tick(3000);
  assert.deepEqual(rearmEvents, ['step.stalled:tool_hung', 'step.stalled:', 'step.overtime:step_timeout_long_task']);
  rearm.close();
});
