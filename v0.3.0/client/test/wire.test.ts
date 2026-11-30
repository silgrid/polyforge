import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeCapability } from '../src/shared/contract.ts';
import { httpsOrigin, PiWeb } from '../src/shared/pi-web.ts';
import { agentEvent, historyTool, message, sse } from '../src/shared/wire.ts';
import { Workstation } from '../src/shared/workstation.ts';

test('HTTPS origin validation and capability defaults', () => {
  assert.equal(httpsOrigin(' https://work.example:8443/ '), 'https://work.example:8443');
  for (const url of ['http://work.example', 'https://pi:pw@work.example', 'https://work.example/api', 'https://work.example/?', 'file:///tmp/x']) {
    assert.throws(() => httpsOrigin(url), /HTTPS/);
  }
  assert.equal(runtimeCapability('pi', 'unknown'), null);
  assert.equal(runtimeCapability('claude', 'available'), null);
  assert.ok(runtimeCapability('claude', 'unknown'));
  assert.ok(runtimeCapability('unknown', 'available'));
});

test('SSE decodes fragmented UTF-8 and CRLF and projects documented event fields', async () => {
  const raw = ': ping\r\n\r\ndata: {"type":"message_update",\r\ndata: "assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"中文"}}\r\n\r\n';
  const data = new TextEncoder().encode(raw);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of data) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events: unknown[] = [];
  for await (const item of sse(stream)) events.push(item);
  assert.deepEqual(events.map(item => agentEvent(item, 'session')), [{ type: 'delta', index: 0, text: '中文' }]);
  assert.throws(() => agentEvent({ type: 'connected', sessionId: 'elsewhere', isStreaming: false }, 'session'), /不匹配/);
  assert.equal(agentEvent({ type: 'heartbeat' }, 'session'), undefined);
  assert.deepEqual(message({ role: 'assistant', content: [{ type: 'thinking' }, { type: 'text', text: '纯文本' }] }), { role: 'assistant', text: '纯文本' });
});

test('messages keep a native time and tool rows keep bounded details', () => {
  assert.deepEqual(message({ role: 'user', content: 'hi', timestamp: 1_796_000_000_000 }), { role: 'user', text: 'hi', timestamp: 1_796_000_000_000 });
  for (const timestamp of [0, -1, 1.5, '2026-11-30T09:41:00Z', Number.MAX_VALUE]) {
    assert.deepEqual(message({ role: 'assistant', content: 'x', timestamp }), { role: 'assistant', text: 'x' });
  }
  const key = '00000000-0000-4000-8000-000000000001';
  const agent = { status: 'running', toolCount: 3, tools: [{ name: 'Read', args: { file_path: 'a.md' }, status: 'success' }], result: '进行中' };
  const diff = { patch: '@@\n-a\n+b', added: 1, removed: 1 };
  assert.deepEqual(historyTool({ type: 'tool', toolKey: key, toolName: 'Edit', ended: true, isError: false, output: 'ok', args: { file_path: 'a.md' }, diff, agent }, 'row'), {
    entryId: 'row', key, name: 'Edit', ended: true, status: 'success', result: 'ok', args: { file_path: 'a.md' }, diff, agent,
  });
  // Malformed details are dropped one by one; the call itself stays.
  assert.deepEqual(historyTool({
    type: 'tool', toolKey: key, toolName: 'Agent', args: 'text', diff: { patch: '@@', added: -1, removed: 0 },
    agent: { ...agent, tools: [{ name: 'Read', status: 'done' }] },
  }, 'row'), { entryId: 'row', key, name: 'Agent', status: 'unknown' });
  assert.equal(historyTool({ type: 'tool', toolKey: key, toolName: 'Big', args: { text: 'x'.repeat(9_000) } }, 'row')?.args, undefined);
});

test('tool, sub-agent, queue and usage events project their documented fields', () => {
  const identity = { toolCallId: 'call', toolName: 'Agent' };
  assert.deepEqual(agentEvent({ type: 'tool_execution_start', ...identity, args: { description: '复核' } }, 's'), {
    type: 'tool', ...identity, phase: 'start', args: { description: '复核' },
  });
  assert.deepEqual(agentEvent({ type: 'tool_execution_end', ...identity, isError: false, result: 'ok', diff: { patch: '@@\n+a', added: 1, removed: 0 } }, 's'), {
    type: 'tool', ...identity, phase: 'end', output: 'ok', isError: false, diff: { patch: '@@\n+a', added: 1, removed: 0 },
  });
  const agent = { status: 'failed', toolCount: 1, tools: [], result: 'Tests failed.' };
  assert.deepEqual(agentEvent({ type: 'subagent_update', ...identity, agent }, 's'), { type: 'tool', ...identity, phase: 'agent', agent });
  assert.equal(agentEvent({ type: 'subagent_update', ...identity, agent: { ...agent, status: 'paused' } }, 's'), undefined);
  assert.deepEqual(agentEvent({ type: 'context_usage', usedTokens: 1550 }, 's'), { type: 'usage', usage: { usedTokens: 1550 } });
  assert.deepEqual(agentEvent({ type: 'context_usage', contextWindow: 200_000 }, 's'), { type: 'usage', usage: { contextWindow: 200_000 } });
  assert.equal(agentEvent({ type: 'context_usage', usedTokens: -1, contextWindow: 0 }, 's'), undefined);
  assert.deepEqual(agentEvent({ type: 'queue_update', steeringCount: 1, followUpCount: 0, steering: ['先停一下'], followUp: [] }, 's'), {
    type: 'queue', steeringCount: 1, followUpCount: 0, steering: ['先停一下'], followUp: [],
  });
});

test('transport binds authentication, disables redirects and rejects arbitrary IPC operations', async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, init });
    if (path === '/api/web-auth') return init.method === 'POST'
      ? Response.json({ ok: true }, { headers: { 'set-cookie': 'pi_web_session=test.token; Secure; HttpOnly' } })
      : Response.json({ enabled: true, authenticated: true });
    if (path === '/api/sessions') return Response.json({ sessions: [{ id: 'test-session' }, { id: '../agent/new' }] });
    return Response.json({ available: true });
  };
  const ws = new Workstation(url => new PiWeb(httpsOrigin(url), false, fetchImpl), () => undefined);
  const connection = await ws.call('connect', { address: 'https://host.local', auth: 'cookie', password: 'secret' });
  assert.ok(connection.ok && connection.value && typeof connection.value === 'object' && 'key' in connection.value);
  const { key, list } = connection.value;
  assert.deepEqual(list.sessions.map(item => item.id), ['test-session']);
  assert.equal((await ws.call('history', { key, id: '../agent/new' })).ok, false);
  assert.equal((await ws.call('fetch', { key, id: 'test-session', path: '/api/files' })).ok, false);
  assert.equal((await ws.call('send', { key, id: 'test-session', text: 'test' })).ok, false);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(entry => entry.init.redirect === 'error' && entry.init.credentials === 'omit'));
  assert.equal(new Headers(calls[2].init.headers).get('cookie'), 'pi_web_session=test.token');
  ws.close();
  assert.equal((await ws.call('list', { key })).ok, false);
});
