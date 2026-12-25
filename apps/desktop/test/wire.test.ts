import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveClaude, runtimeCapability, TurnRefused, WriteRefused } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { agentEvent, historyNotice, historyTool, message, randomUuid, sse } from '@polyforge/contract';
import { Workstation } from '@polyforge/ui/session/connection';
import { call } from '@polyforge/ui/kit/browser';
import type { Input, Transport } from '@polyforge/contract';

test('capability defaults', () => {
  assert.equal(runtimeCapability('pi', 'unknown'), null);
  assert.equal(runtimeCapability('claude', 'available'), null);
  assert.ok(runtimeCapability('claude', 'unknown'));
  assert.ok(runtimeCapability('unknown', 'available'));
  // Claude Code runs by the host's harness snapshot: installed, also while an update runs beside it.
  assert.equal(effectiveClaude('unknown', [{ id: 'claude', state: 'installing', updateStatus: 'updating' }]), 'available');
  assert.equal(effectiveClaude('unknown', [{ id: 'claude', state: 'installing' }]), 'unavailable');
  assert.equal(effectiveClaude('unknown', [{ id: 'pi', state: 'ready' }]), 'unknown');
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

test('a reply\'s start carries its stamp, which tells its tokens-per-second measurement from another reply\'s', () => {
  const at = 1_764_900_000_000;
  // Pi stamps the message when the request starts; Claude's adapter stamps its reply the same way (adapters/claude.ts).
  assert.deepEqual(agentEvent({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '流' }],
    timestamp: at, provider: 'zai', model: 'glm-5.3' } }, 's'),
  { type: 'snapshot', blocks: { 0: '流' }, reply: { timestamp: at, provider: 'zai', model: 'glm-5.3' } });
  assert.deepEqual(agentEvent({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: at } }, 's'),
    { type: 'snapshot', blocks: {}, reply: { timestamp: at } });
  // Without a time of its own the reply has no stamp; a model name that is no name is left out.
  assert.deepEqual(agentEvent({ type: 'message_start', message: { role: 'assistant', content: [], provider: 'p' } }, 's'),
    { type: 'snapshot', blocks: {} });
  assert.deepEqual(agentEvent({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: at, model: 'x'.repeat(129),
    provider: 7 } }, 's'), { type: 'snapshot', blocks: {}, reply: { timestamp: at } });
});

test('messages keep a native time and tool rows keep bounded details', () => {
  assert.deepEqual(message({ role: 'user', content: 'hi', timestamp: 1_796_000_000_000 }), { role: 'user', text: 'hi', timestamp: 1_796_000_000_000 });
  for (const timestamp of [0, -1, 1.5, '2026-11-30T09:41:00Z', Number.MAX_VALUE]) {
    assert.deepEqual(message({ role: 'assistant', content: 'x', timestamp }), { role: 'assistant', text: 'x' });
  }
  // A user requestId keeps any valid id, including the reply:<id> ids owner answers wear.
  assert.deepEqual(message({ role: 'user', content: '好', requestId: 'reply:abc' }), { role: 'user', text: '好', requestId: 'reply:abc' });
  assert.deepEqual(message({ role: 'user', content: '好', requestId: 'bad\u0001' }), { role: 'user', text: '好' });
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

test('a reply\'s thinking reaches the page: its deltas, its start so far and its message, apart from its text', () => {
  assert.deepEqual(agentEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '先想' } }, 'session'),
    { type: 'thinking-delta', index: 0, text: '先想' });
  assert.deepEqual(agentEvent({ type: 'message_start', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: '想到一半' }, { type: 'text', text: '先说' }, { type: 'thinking', thinking: '' }] } }, 'session'),
  { type: 'snapshot', blocks: { 1: '先说' }, thinking: { 0: '想到一半' } });
  assert.deepEqual(message({ role: 'assistant', content: [{ type: 'thinking', thinking: '甲', durationMs: 1200 },
    { type: 'thinking', thinking: '乙', durationMs: 800 }, { type: 'text', text: '答' }] }),
  { role: 'assistant', text: '答', thinking: '甲\n\n乙', thinkingMs: 2000 });
  // Thinking alone is a reply of its own; a user's message never has any; a block with no words is none.
  assert.deepEqual(message({ role: 'assistant', content: [{ type: 'thinking', thinking: '要读文件' }] }), { role: 'assistant', text: '', thinking: '要读文件' });
  assert.deepEqual(message({ role: 'user', content: [{ type: 'thinking', thinking: '不算' }, { type: 'text', text: '好' }] }), { role: 'user', text: '好' });
  assert.equal(message({ role: 'assistant', content: [{ type: 'thinking', thinking: '' }] }), null);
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
  // Statistics: a part outside the workstation's bounds is left out; statistics alone are a report too.
  const category = { id: 'system_prompt', name: 'System prompt', tokens: 7105, kind: 'used' };
  assert.deepEqual(agentEvent({ type: 'context_usage', usedTokens: 5150, stats: {
    model: 'claude-sonnet-4-5', autoCompact: 167_000, path: '/private',
    categories: [{ ...category, color: 'promptBorder' }, { ...category, id: 'x'.repeat(65) }, { ...category, kind: 'other' }, ...Array(25).fill(category)],
    totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 },
  } }, 's'), { type: 'usage', usage: { usedTokens: 5150, stats: {
    model: 'claude-sonnet-4-5', autoCompact: 167_000, categories: Array(18).fill(category),
    totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 },
  } } });
  assert.deepEqual(agentEvent({ type: 'context_usage', stats: { autoCompact: false, totals: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: -1 } } }, 's'),
    { type: 'usage', usage: { stats: { autoCompact: false, totals: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } } } });
  assert.equal(agentEvent({ type: 'context_usage', stats: { autoCompact: 0, categories: 'rows', totals: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } } }, 's'), undefined);
  assert.deepEqual(agentEvent({ type: 'queue_update', steeringCount: 1, followUpCount: 0, steering: ['先停一下'], followUp: [] }, 's'), {
    type: 'queue', steeringCount: 1, followUpCount: 0, steering: ['先停一下'], followUp: [],
  });
});

test('a tool frame projects bounded plain text and requires an explicit outcome', () => {
  const frame = (phase: 'start' | 'update' | 'end', id: string, name: string, fields: Record<string, unknown> = {}) =>
    agentEvent({ type: `tool_execution_${phase}`, toolCallId: id, toolName: name, ...fields }, 's');
  assert.equal(frame('start', '', 'read'), undefined);
  assert.equal(frame('start', 'a', 'read\n'), undefined);
  assert.deepEqual(frame('end', 'a', 'read', { isError: 'false' }),
    { type: 'tool', phase: 'end', toolCallId: 'a', toolName: 'read', output: undefined, isError: undefined });
  const partialResult = { content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'base64' }, { type: 'unknown' }], details: ['unused'] };
  assert.deepEqual(frame('update', 'a', 'read', { partialResult }), { type: 'tool', phase: 'update', toolCallId: 'a', toolName: 'read', output: 'hello\n[图片]' });
  assert.deepEqual(frame('end', 'a', 'read', { result: { content: [{ type: 'text', text: 'x'.repeat(24_000) }] }, isError: false }),
    { type: 'tool', phase: 'end', toolCallId: 'a', toolName: 'read', isError: false, output: `${'x'.repeat(16_000)}\n…（输出已截断）` });
});

test('transport binds authentication, disables redirects and rejects an incomplete request', async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, init });
    if (path === '/api/web-auth') return init.method === 'POST'
      ? Response.json({ ok: true }, { headers: { 'set-cookie': 'pi_web_session=test.token; Secure; HttpOnly' } })
      : Response.json({ enabled: true, authenticated: true });
    if (path === '/api/sessions') return Response.json({ sessions: [{ id: 'test-session', harness: 'pi' }] });
    return Response.json({ available: true });
  };
  const ws = new Workstation(url => new PageTransport(url, false, fetchImpl), () => undefined);
  const connection = await ws.call('connect', { address: 'https://host.local', auth: 'cookie', password: 'secret' });
  assert.ok(connection.ok && connection.value && typeof connection.value === 'object' && 'key' in connection.value);
  const { key, list } = connection.value;
  assert.deepEqual(list.sessions.map(item => item.id), ['test-session']);
  assert.equal((await ws.call('send', { key, id: 'test-session', text: 'test' } as Input<'send'>)).ok, false);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(entry => entry.init.redirect === 'error' && entry.init.credentials === 'omit'));
  assert.equal(new Headers(calls[2].init.headers).get('cookie'), 'pi_web_session=test.token');
  ws.close();
  assert.equal((await ws.call('list', { key })).ok, false);
});

test('randomUuid makes distinct RFC 4122 v4 ids without crypto.randomUUID (absent outside a secure context)', () => {
  Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    const ids = Array.from({ length: 200 }, () => randomUuid());
    for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    delete (crypto as { randomUUID?: unknown }).randomUUID;
  }
  assert.equal(typeof crypto.randomUUID, 'function');
});

test('a lost login on the cards or a dispatch change is the login\'s error, not a read or write failure', async () => {
  const api = new PageTransport('https://work.example', false, async () => Response.json({}, { status: 401 }));
  const expired = { status: 401, message: '主机认证失败或已过期，请重新连接。' };
  await assert.rejects(api.jobs(), expired);
  await assert.rejects(api.jobOverride('wi_A1', 'lab', 'merge', { action: 'skip' }), expired);
});

test('a steer the runtime or the host refuses until its turn ends reads as such, with its reason', async () => {
  for (const [reason, text] of [['claude-self-started', '这一轮由 Claude 自行发起，暂不能插话；这一轮结束后自动发送。'],
    ['claude-steer-not-ready', 'Claude 还没准备好接收插话；这一轮结束后自动发送。'], ['pi-compacting', '正在压缩上下文；压缩结束后自动发送。'],
    ['turn-ended', '这一轮刚结束；接着作为下一条消息自动发送。'], ['turn-starting', '这一轮还在启动，暂不能插话；这一轮结束后自动发送。'],
    ['turn-stopping', '这一轮正在停止；停止后自动发送。'], ['turn-busy', '会话正在处理别的请求，暂不能插话；这一轮结束后自动发送。'],
    ['session-busy', '会话正在处理另一条命令，请稍后再试。'],
    ['steer-unsupported', '当前 Harness 不支持在回复中插话；这一轮结束后自动发送。'],
    ['lifecycle', '会话正在切换；可用后自动发送。']]) {
    const api = new PageTransport('https://work.example', false, async () => Response.json({ accepted: false, reason }, { status: 409 }));
    await assert.rejects(api.command('s1', { type: 'prompt', message: '插话', streamingBehavior: 'steer' }),
      (error: Error) => error instanceof TurnRefused && error.message === text
        && error.waitAvailability === (reason === 'session-busy' || reason === 'lifecycle'));
  }
});

test('a temporary availability refusal keeps its waiting flag through the transport reply', async () => {
  const replying = (reply: object) => ({ call: async () => reply }) as unknown as Transport;
  const send = { key: 'k', id: 's1', watch: 'w', text: '插话', images: [] };
  await assert.rejects(call(replying({ ok: false, error: '等可用', outcome: 'refused', afterTurn: true, waitAvailability: true }), 'send', send),
    (error: Error) => error instanceof TurnRefused && error.message === '等可用' && error.waitAvailability);
  await assert.rejects(call(replying({ ok: false, error: '等这一轮', outcome: 'refused', afterTurn: true }), 'send', send),
    (error: Error) => error instanceof TurnRefused && !error.waitAvailability);
});

test('a refusal until the turn ends crosses the page\'s transport as one', { timeout: 5_000 }, async () => {
  const replying = (reply: object) => ({ call: async () => reply }) as unknown as Transport;
  const send = { key: 'k', id: 's1', watch: 'w', text: '插话', images: [] };
  await assert.rejects(call(replying({ ok: false, error: '等这一轮', outcome: 'refused', afterTurn: true }), 'send', send),
    (error: Error) => error instanceof TurnRefused && error.message === '等这一轮');
  await assert.rejects(call(replying({ ok: false, error: '拒绝', outcome: 'refused' }), 'send', send),
    (error: Error) => error instanceof WriteRefused && !(error instanceof TurnRefused));
});

test('a message keeps the history row it names, and a user message the send it echoes; a malformed id is dropped', { timeout: 5_000 }, () => {
  assert.deepEqual(message({ role: 'user', content: '看一下', entryId: 'row-1', requestId: 'send-1' }),
    { role: 'user', text: '看一下', entryId: 'row-1', requestId: 'send-1' });
  // A reply echoes no send.
  assert.deepEqual(message({ role: 'assistant', content: '好', entryId: 'row-2', requestId: 'send-1' }), { role: 'assistant', text: '好', entryId: 'row-2' });
  assert.deepEqual(message({ role: 'user', content: '看一下', entryId: '../x', requestId: 'a'.repeat(513) }), { role: 'user', text: '看一下' });
});

test('runtimeCapability never borrows Claude availability for an unknown harness and reads Antigravity health', () => {
  const unsupported = runtimeCapability('mystery' as never, 'unavailable');
  assert.ok(unsupported);
  assert.match(unsupported, /未知 Harness/);
  assert.doesNotMatch(unsupported, /Claude Code/);
  assert.match(runtimeCapability('antigravity', 'available') ?? '', /无法确认 Antigravity/);
  assert.match(runtimeCapability('antigravity', 'unavailable', [{ id: 'antigravity', state: 'failed' }]) ?? '', /没有可用的 Antigravity/);
  assert.match(runtimeCapability('antigravity', 'unknown', [{ id: 'antigravity', state: 'missing' }]) ?? '', /没有可用的 Antigravity/);
  assert.equal(runtimeCapability('antigravity', 'available', [{ id: 'antigravity', state: 'ready', version: '1.6.1' }]), null);
});

test('a retry names which one it is, of how many; an error the history has a row of says so', { timeout: 5_000 }, () => {
  assert.deepEqual(agentEvent({ type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 300, errorMessage: '503' }, 's'),
    { type: 'retry', attempt: 2, maxAttempts: 3 });
  assert.equal(agentEvent({ type: 'auto_retry_start', attempt: '2', maxAttempts: 3 }, 's'), undefined);
  assert.deepEqual(agentEvent({ type: 'auto_retry_end', success: false, attempt: 3, finalError: '503' }, 's'), { type: 'retry-end' });
  assert.deepEqual(agentEvent({ type: 'prompt_error', errorMessage: '503', recorded: true }, 's'), { type: 'notice', text: '503', recorded: true });
  assert.deepEqual(agentEvent({ type: 'prompt_error', errorMessage: '503' }, 's'), { type: 'notice', text: '503' });
  assert.equal(historyNotice({ role: 'notice', source: 'error', content: [{ type: 'text', text: '模型限流了' }] }, 'e')?.source, 'error');
});
