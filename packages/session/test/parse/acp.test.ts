import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AcpTranslator, acpCommands, acpContentText, acpPromptResult, acpResultUsage, acpTool, acpToolContent, acpUpdateOf,
  acpUsageUpdate, StreamParser, supportsUsage,
} from '../../src/parse/index.ts';
import { ContextReader } from '../../src/sessionjsonl/contextusage.ts';
import { watchTurn } from '../../src/service/watch.ts';
import { RecSink } from './helpers.ts';

const opts = { timeout: 10_000 };
type Frame = Record<string, unknown>;
const line = (message: Frame) => JSON.stringify({ jsonrpc: '2.0', ...message });
const update = (value: Frame) => line({ method: 'session/update', params: { sessionId: 's1', update: value } });
const response = (result: unknown) => line({ id: 'p1', result });
const notification = (update: Frame) => acpUpdateOf({
  kind: 'notification', method: 'session/update', params: { sessionId: 's1', update },
});
const request = (method: string, params: unknown) => ({ kind: 'request' as const, id: 'r1', method, params });

test('AcpTranslator maps chunks, tools, usage, permission and prompt results to Sink signals', opts, () => {
  const sink = new RecSink();
  const translator = new AcpTranslator(sink);
  assert.equal(translator.name(), 'acp');
  assert.equal(translator.granularity(), 'token');
  const feed = (message: Frame) => translator.feed(line(message));
  feed({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', kind: 'read', rawInput: { path: 'a' },
  } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress',
  } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed',
  } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed',
  } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 10, size: 100 } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } });
  feed({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } } });
  feed({ method: 'session/request_permission', params: { sessionId: 's1', toolCall: {}, options: [] } });
  feed({ method: 'fixture/unknown', params: {} });
  feed({ id: 'r1', method: 'session/request_permission', params: { sessionId: 's1' } });
  feed({ id: 'p1', result: { stopReason: 'end_turn' } });
  feed({ id: 'p2', result: { stopReason: 'cancelled' } });
  feed({ id: 'p3', result: { stopReason: 'refusal' } });
  feed({ id: 'i1', result: { protocolVersion: 1 } });
  feed({ id: 'e1', error: { code: -32000, message: 'boom' } });
  feed({ id: 'bad', error: { code: -1, message: '' } });
  translator.feed('not json');
  translator.exit({ code: 3 });
  assert.deepEqual(sink.log, [
    'output:text', 'output:thinking', 'tool_start:Read file:{"path":"a"}', 'tool_active:t1', 'tool_end:Read file',
    'waiting', 'noise', 'alive', 'noise', 'noise', 'noise', 'noise', 'alive',
    'turn_end:true:', 'turn_end:true:', 'turn_end:false:ACP stopReason=refusal', 'noise', 'error:boom', 'noise', 'noise', 'exit:3',
  ]);

  const rounds = new RecSink();
  const nextTurn = new AcpTranslator(rounds);
  const resultFirst = { method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'same', title: 'Same', status: 'in_progress',
  } } };
  nextTurn.feed(line(resultFirst));
  nextTurn.feed(line({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'same', status: 'completed',
  } } }));
  nextTurn.feed(line({ id: 'p1', result: { stopReason: 'end_turn' } }));
  nextTurn.feed(line(resultFirst));
  nextTurn.feed(line({ method: 'session/update', params: { sessionId: 's1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'same', status: 'completed',
  } } }));
  assert.deepEqual(rounds.log, [
    'tool_start:Same:', 'tool_active:same', 'tool_end:Same', 'waiting', 'turn_end:true:',
    'tool_start:Same:', 'tool_active:same', 'tool_end:Same', 'waiting',
  ]);
  assert.deepEqual(sink.ids, ['t1', 't1']);

  const first = new RecSink();
  new AcpTranslator(first).feed(update({
    sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Done first', status: 'completed',
  }));
  assert.deepEqual(first.log, ['tool_start:Done first:', 'tool_end:Done first', 'waiting']);
});

test('ACP record helpers parse update shapes, tools, commands, usage and prompt results', opts, () => {
  const sample = notification({
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' },
  });
  assert.deepEqual(sample, {
    sessionId: 's1', type: 'agent_message_chunk', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
  });
  assert.equal(acpUpdateOf({ kind: 'notification', method: 'other', params: {} }), null);
  assert.equal(acpUpdateOf({ kind: 'notification', method: 'session/update', params: { update: null } }), null);
  assert.equal(acpContentText({ type: 'text', text: 'abc' }), 'abc');
  assert.equal(acpContentText('raw'), 'raw');
  assert.equal(acpContentText({ type: 'image' }), '');
  assert.deepEqual(acpPromptResult({ kind: 'response', id: '1', result: { stopReason: 'end_turn' } }),
    { ok: true, stopReason: 'end_turn' });
  assert.deepEqual(acpPromptResult({ kind: 'response', id: '1', result: { stopReason: 'max_tokens' } }),
    { ok: true, stopReason: 'max_tokens', truncated: true });
  assert.deepEqual(acpPromptResult({ kind: 'response', id: '1', error: { code: -1, message: 'no' } }),
    { ok: false, stopReason: '', error: 'ACP session/prompt failed (-1): no' });
  assert.deepEqual(acpPromptResult({ kind: 'response', id: '1', result: {} }),
    { ok: false, stopReason: '', error: 'ACP session/prompt returned no stopReason' });
  assert.deepEqual(acpUsageUpdate({ used: 42, size: 100 }), { used: 42, size: 100 });
  assert.equal(acpUsageUpdate({ used: -1, size: 0 }), null);
  assert.deepEqual(acpResultUsage({ _meta: { usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 3 } } }),
    { input: 12, output: 4, cacheRead: 3, cacheWrite: 0 });
  assert.deepEqual(acpResultUsage({ _meta: { usage: {
    inputTokens: 2472, outputTokens: 40, cachedReadTokens: 10191, cachedWriteTokens: 2,
  } } }), { input: 2472, output: 40, cacheRead: 10191, cacheWrite: 2 });
  assert.equal(acpResultUsage({ _meta: { usage: {} } }), null);
  assert.deepEqual(acpCommands({ availableCommands: [{ name: 'review', description: ' Review ', source: 'command' }, { name: 'qa' }] }),
    [{ name: 'review', description: 'Review', source: 'command' }, { name: 'qa', source: 'command' }]);
  assert.deepEqual(acpCommands({ availableCommands: [{ name: 'hidden', source: 'prompt' }, { name: 'qa' }] }), [{ name: 'qa', source: 'command' }]);
  const tool = acpTool({ toolCallId: 't1', title: 'Read', kind: 'read', rawInput: { path: 'x' }, status: 'pending' });
  assert.deepEqual(tool, { id: 't1', name: 'Read', args: { path: 'x' }, status: 'pending', title: 'Read', kind: 'read' });
  assert.deepEqual(acpToolContent({ content: [
    { type: 'content', content: { type: 'text', text: 'a' } },
    { type: 'content', content: { type: 'image', data: 'x', mimeType: 'image/gif' } },
    { type: 'diff', path: 'f', newText: 'n' },
  ] }), [
    { type: 'text', text: 'a' }, { type: 'image', data: 'x', mimeType: 'image/gif' }, { type: 'text', text: 'f\nn' },
  ]);
  assert.deepEqual(acpToolContent({ rawOutput: 'plain' }), [{ type: 'text', text: 'plain' }]);
});

test('ACP usage and context folds count fresh tokens and usage_update; unknown protocols stay refused', opts, () => {
  assert.equal(supportsUsage('acp'), true);
  assert.equal(supportsUsage('unknown'), false);
  const parser = new StreamParser('acp');
  parser.feed(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } }));
  parser.feed(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } }));
  parser.feed(response({
    stopReason: 'end_turn',
    _meta: { usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 100, cacheWriteTokens: 2 } },
  }));
  parser.feed(response({ stopReason: 'end_turn', _meta: { usage: { inputTokens: 1, outputTokens: 1 } } }));
  assert.equal(parser.tokens(), 20);
  assert.equal(parser.text(), 'hello world');

  let now = new Date('2026-01-02T03:04:05Z');
  const reader = new ContextReader('acp', () => now);
  now = new Date('2026-01-02T03:04:06Z');
  const first = reader.feed(update({ sessionUpdate: 'usage_update', used: 42, size: 1048576 }));
  assert.deepEqual(first, { tokens: 42, tokensKnown: true, model: '', at: '2026-01-02T03:04:06Z' });
  assert.equal(reader.feed(update({ sessionUpdate: 'usage_update', used: -1 })), null);
  assert.equal(reader.feed('{"type":"agent_start"}'), null);
  assert.deepEqual(reader.context(), first);
  assert.throws(() => new ContextReader('unknown'), /Unsupported context protocol/);
  assert.throws(() => new StreamParser('unknown'), /Unsupported usage protocol/);
});

test('watchTurn accepts ACP and starts a model wait when a tool ends into silence', opts, t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('acp', { stallWindowMs: -1, stepTimeoutMs: 0, silenceWindowMs: 5000 }, (kind, cause) => events.push(`${kind}:${cause}`));
  watch.feed(update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', rawInput: {} }));
  t.mock.timers.tick(4000);
  watch.feed(update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' }));
  t.mock.timers.tick(4000);
  assert.deepEqual(events, []);
  watch.feed(update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }));
  assert.equal(watch.progress().ageSec, 8);
  t.mock.timers.tick(4999);
  assert.deepEqual(events, []);
  assert.equal(watch.progress().ageSec, 12);
  t.mock.timers.tick(1);
  assert.equal(watch.progress().ageSec, 13);
  assert.deepEqual(events, ['step.stalled:model_hung']);
  watch.close();
});
