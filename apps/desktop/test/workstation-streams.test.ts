import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { EventPacket, Session, SessionList } from '@polyforge/contract';
import { connectionSnapshot, retryConnections } from '@polyforge/ui/kit/browser';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { Workstation } from '@polyforge/ui/session/connection';
import { replying, type StationReply } from './station-reply.ts';

const sessionIds = ['pi-a', 'claude-b', 'pi-c', ...Array.from({ length: 14 }, (_, index) => `pi-${index + 4}`)];
const address = 'https://station.example';
const idle = { running: false, awaitingInput: false };
const running = { running: true, awaitingInput: false };
const awaiting = { running: true, awaitingInput: true };
const watched = { ok: true, value: undefined };
const sent = { ok: true, value: { success: true } };
const nativeRequest = { type: 'extension_ui_request', id: 'shared', method: 'confirm', title: 'Confirm', message: 'Proceed?' };

function fixtureStream(id: string, signal: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: value => { controller = value; } });
  signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
  const write = (...frames: unknown[]) => {
    controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  };
  write({ type: 'stream', id });
  return {
    id, signal,
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    emit(channel: string, ...events: unknown[]) { write(...events.map(event => ({ channel, event }))); },
    write,
    fail() { controller.error(new Error('fixture stream failed')); },
  };
}

type Post = { stream: string; action: string; body: Record<string, unknown> };

function fixture() {
  const packets: EventPacket[] = [];
  const streams: ReturnType<typeof fixtureStream>[] = [];
  const posts: Post[] = [];
  const commands: { id: string; body: unknown }[] = [];
  const ensures: { query: Record<string, string>; body: unknown }[] = [];
  const workflows = new Map<string, string>();
  let workflowSerial = 0;
  const leases = new Map<string, typeof idle>();
  const mock = {
    status: (id: string): typeof idle | Promise<typeof idle> => leases.get(id) ?? idle,
    statusResponse: (_id: string): Response | Promise<Response> | undefined => undefined,
    forwarded: (_path: string): Response | Promise<Response> | undefined => undefined,
    harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'ready' }],
    open: 200,
    reply: (_post: Post): Response | Promise<Response> | undefined => undefined,
    command: (): Response | Promise<Response> | undefined => undefined,
  };
  let requests = 0;
  const keys: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    requests++;
    const url = new URL(String(input));
    assert.ok([address, 'https://other.example'].includes(url.origin));
    const forwarded = mock.forwarded(url.pathname);
    if (forwarded) return forwarded;
    if (url.pathname === '/api/web-auth') return Response.json({ enabled: false, authenticated: true });
    if (url.pathname === '/api/harnesses') return Response.json({ harnesses: mock.harnesses });
    if (url.pathname === '/api/lanes/sessions' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { id: string };
      ensures.push({ query: Object.fromEntries(url.searchParams), body });
      const id = workflows.get(body.id) ?? `wf-session-${++workflowSerial}`;
      workflows.set(body.id, id);
      return Response.json({ success: true, sessionId: id, harness: 'codex', cwd: `/fixture/data/custom-workflows/_drafts/${body.id}` });
    }
    if (url.pathname === '/api/sessions') return Response.json({ sessions: sessionIds.map(id => ({
      id, harness: id.startsWith('pi') ? 'pi' : 'claude', cwd: '/fixture', name: id,
    })) });
    if (url.pathname === '/api/stream') {
      assert.equal(init?.method, 'GET');
      if (mock.open !== 200) return Response.json({ error: 'refused' }, { status: mock.open });
      const stream = fixtureStream(`stream-${streams.length + 1}`, init!.signal!);
      streams.push(stream);
      return stream.response;
    }
    const short = /^\/api\/stream\/([\w-]+)\/(watch|shell|close)$/.exec(url.pathname);
    if (short) {
      assert.equal(init?.method, 'POST');
      const post = { stream: short[1], action: short[2], body: JSON.parse(String(init!.body)) };
      posts.push(post);
      return await mock.reply(post) ?? Response.json({ ok: true });
    }
    const history = /^\/api\/sessions\/([\w-]+)$/.exec(url.pathname);
    if (history && init?.method === 'PATCH') return Response.json({ name: history[1] });
    if (history) return Response.json({ sessionId: history[1], context: { messages: [], entryIds: [] } });
    const work = /^\/api\/sessions\/step-1\/background\/([\w-]+)\/(output|transcript)$/.exec(url.pathname);
    if (work) return Response.json(work[2] === 'output' ? { text: '日志', startByte: 0, endByte: 6, totalBytes: 6 }
      : { agentId: work[1], context: { messages: [{ role: 'assistant', content: [{ type: 'text', text: '第一处已核对。' }] }] } });
    const match = /^\/api\/agent\/([\w-]+)(?:\/(lease))?$/.exec(url.pathname);
    assert.ok(match && init?.signal, `Unexpected mock request: ${url}`);
    const [, id, endpoint] = match;
    assert.ok(sessionIds.includes(id) || id === 'step-1' || id === 'draft-session' || [...workflows.values()].includes(id));
    assert.equal(init.method, 'POST');
    if (endpoint === 'lease') {
      const refused = await mock.statusResponse(id);
      if (refused) return refused;
      return Response.json({ success: true, ...await mock.status(id) });
    }
    commands.push({ id, body: JSON.parse(String(init.body)) });
    keys.push(new Headers(init.headers).get('idempotency-key'));
    return await mock.command() ?? Response.json({ success: true });
  };
  const ws = replying(new Workstation(origin => new PageTransport(origin, false, fetchImpl), packet => packets.push(packet)));
  async function connect(origin = address) {
    const reply = await ws.call('connect', { address: origin, auth: 'none', password: '' });
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'key' in reply.value);
    return reply.value.key;
  }
  const watches = () => posts.filter(post => post.action === 'watch').map(post => [post.body.channel, post.body.session]);
  const closes = () => posts.filter(post => post.action === 'close').map(post => post.body.channel);
  return { ws, connect, streams, posts, watches, closes, packets, commands, ensures, keys, leases, mock, requests: () => requests };
}

async function settle() {
  for (let i = 0; i < 20; i++) await setImmediate();
}

test('views of one topic share a channel beside the session and resume on the next page stream', async t => {
  const { ws, connect, streams, posts, closes } = fixture();
  t.after(() => ws.close());
  let count = 0;
  const leave = ws.subscribeTopic('host', () => count++);
  const key = await connect();
  const stop = ws.subscribeTopic('host', () => count++);
  await ws.call('watch', { key, id: 'pi-a', watch: 'pi-view' });
  await settle();
  const channels = () => posts.filter(post => post.body.topics);
  assert.equal(streams.length, 1);
  assert.equal(channels().length, 1);
  const channel = String(channels()[0].body.channel);
  const cursor = { epoch: 'abc', seq: 9 };
  streams[0].emit(channel, { ...cursor, reset: true, snapshot: { host: {} } });
  await settle();
  assert.equal(count, 2);
  leave();
  assert.deepEqual(closes(), []);
  streams[0].fail();
  await settle();
  retryConnections();
  await settle();
  assert.equal(channels().length, 2);
  assert.equal(channels()[1].stream, streams[1].id);
  assert.deepEqual(channels()[1].body.since, cursor);
  const resumed = String(channels()[1].body.channel);
  streams[1].emit(resumed, { ...cursor, seq: 10, topic: 'host', kind: 'slots.changed' });
  await settle();
  assert.equal(count, 3);
  stop();
  await settle();
  assert.deepEqual(closes(), [resumed]);
});

const connected = (sessionId: string, isStreaming = true) => ({ type: 'connected', sessionId, isStreaming });
const answer = { requestId: 'shared', answer: { confirmed: true } };

function rejected(reply: StationReply<unknown>, pattern: RegExp) {
  assert.ok(!reply.ok);
  assert.match(reply.error, pattern);
}

test('one page stream carries every watch; events reach their own session by channel', async t => {
  const { ws, connect, streams, watches, packets, commands, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  assert.equal(streams.length, 0, 'no stream before the first watch');
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  assert.deepEqual(await Promise.all([ws.call('watch', pi), ws.call('watch', claude)]), [watched, watched]);
  await settle();
  assert.equal(streams.length, 1);
  assert.deepEqual(watches(), [[pi.watch, pi.id], [claude.watch, claude.id]]);
  rejected(await ws.call('resume', pi), /事件流/);
  const [stream] = streams;
  stream.emit(pi.watch, connected(pi.id), { type: 'agent_start' }, { type: 'queue_update', steeringCount: 1, followUpCount: 2 }, nativeRequest);
  stream.emit(claude.watch, connected(claude.id), { type: 'agent_start' }, { type: 'queue_update', steeringCount: 3, followUpCount: 0 });
  stream.write({ type: 'heartbeat' }, { channel: 'unknown', event: { type: 'agent_start' } });
  await settle();
  assert.deepEqual(packets.filter(packet => packet.watch === pi.watch).map(({ event }) => event.type), ['connected', 'started', 'queue', 'dialog']);
  assert.deepEqual(packets.filter(packet => packet.watch === claude.watch).map(({ event }) => event.type), ['connected', 'started', 'queue']);
  assert.equal(packets.length, 7);
  leases.set(pi.id, awaiting);
  leases.set(claude.id, awaiting);
  rejected(await ws.call('answer', { ...pi, watch: claude.watch, ...answer }), /事件流/);
  rejected(await ws.call('answer', { ...claude, ...answer }), /已关闭/);
  stream.emit(claude.watch, nativeRequest);
  await settle();
  assert.deepEqual(await Promise.all([ws.call('answer', { ...pi, ...answer }), ws.call('answer', { ...claude, ...answer })]), [watched, watched]);
  rejected(await ws.call('answer', { ...pi, ...answer }), /已提交/);
  leases.set(pi.id, running);
  leases.set(claude.id, running);
  assert.deepEqual(await ws.call('send', { ...pi, text: 'pi queued', delivery: 'followUp' }), sent);
  assert.deepEqual(commands, [
    { id: pi.id, body: { type: 'extension_ui_response', id: 'shared', confirmed: true } },
    { id: claude.id, body: { type: 'extension_ui_response', id: 'shared', confirmed: true } },
    { id: pi.id, body: { type: 'prompt', message: 'pi queued', streamingBehavior: 'followUp' } },
  ]);
  assert.equal(streams.length, 1);
});

test('unwatch closes only its channel; a lost stream reaches every watch, and the next watch opens a new stream', async t => {
  const { ws, connect, streams, watches, closes, packets, commands, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', pi);
  await ws.call('watch', claude);
  await settle();
  streams[0].emit(pi.watch, connected(pi.id));
  streams[0].emit(claude.watch, connected(claude.id));
  await settle();
  leases.set(pi.id, running);
  assert.deepEqual(await ws.call('unwatch', { key, watch: pi.watch }), watched);
  await settle();
  assert.deepEqual(closes(), [pi.watch]);
  assert.equal(streams[0].signal.aborted, false);
  rejected(await ws.call('resume', pi), /事件流/);
  assert.deepEqual(await ws.call('stop', { key, id: pi.id }), { ok: true, value: 'requested' });
  streams[0].emit(pi.watch, { type: 'agent_start' });
  streams[0].emit(claude.watch, { type: 'agent_start' });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: claude.watch, event: { type: 'started' } });
  assert.ok(packets.every(({ watch, event }) => watch !== pi.watch || event.type === 'connected'));

  streams[0].fail();
  await settle();
  assert.deepEqual(packets.filter(({ event }) => event.type === 'lost'), [{ watch: claude.watch, event: { type: 'lost', text: 'fixture stream failed' } }]);
  rejected(await ws.call('resume', claude), /事件流/);
  const again = { ...claude, watch: 'claude-again' };
  await ws.call('watch', again);
  await settle();
  assert.equal(streams.length, 2);
  assert.deepEqual(watches().at(-1), [again.watch, claude.id]);
  streams[1].emit(again.watch, connected(claude.id, false));
  await settle();
  assert.deepEqual(await ws.call('resume', again), watched);
  assert.deepEqual(commands, [{ id: pi.id, body: { type: 'abort' } }, { id: claude.id, body: { type: 'resume' } }]);
});

test('sixteen watches fit; the host ends a channel with end', async t => {
  const { ws, connect, streams, packets } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const views = sessionIds.map(id => ({ key, id, watch: `${id}-view` }));
  const [first, second] = views, extra = views[16];
  assert.deepEqual(await ws.call('watch', first), watched);
  assert.deepEqual(await ws.call('watch', first), watched);
  rejected(await ws.call('watch', { ...second, watch: first.watch }), /标识/);
  for (const input of views.slice(1, 16)) assert.deepEqual(await ws.call('watch', input), watched);
  rejected(await ws.call('watch', extra), /上限/);
  await settle();
  assert.equal(streams.length, 1);

  streams[0].write({ channel: second.watch, end: true });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: second.watch, event: { type: 'lost', text: '事件流已关闭。可刷新历史并重新连接会话。' } });
  assert.deepEqual(await ws.call('watch', extra), watched);
});

test('a refused watch, a refused stream and an event the watch cannot read end only what they concern', async t => {
  const { ws, connect, streams, closes, packets, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  mock.open = 401;
  await ws.call('watch', { key, id: 'pi-a', watch: 'expired' });
  await settle();
  assert.deepEqual(packets, [{ watch: 'expired', event: { type: 'lost', text: '主机认证失败或已过期，请重新连接。' } }]);
  mock.open = 200;
  mock.reply = post => post.body.channel === 'busy' ? Response.json({ error: 'An event stream watches at most 16 sessions.' }, { status: 429 }) : undefined;
  await ws.call('watch', { key, id: 'pi-a', watch: 'busy' });
  await ws.call('watch', { key, id: 'claude-b', watch: 'kept' });
  await settle();
  const busy = packets.find(packet => packet.watch === 'busy')?.event;
  assert.ok(busy?.type === 'lost' && /HTTP 429/.test(busy.text), JSON.stringify(busy));
  assert.equal(streams.length, 1);
  streams[0].emit('kept', connected('claude-b', false));
  streams[0].emit('kept', connected('pi-a', false));
  await settle();
  assert.deepEqual(packets.at(-1), { watch: 'kept', event: { type: 'lost', text: '事件流的会话标识或状态不匹配。' } });
  assert.deepEqual(closes(), ['kept']);
  assert.equal(streams[0].signal.aborted, false);
});

test('a watch closed while the host opens it is closed again once the open is confirmed', async t => {
  const { ws, connect, closes, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const opening = Promise.withResolvers<Response>();
  mock.reply = post => post.action === 'watch' ? opening.promise : undefined;
  await ws.call('watch', { key, id: 'pi-a', watch: 'quick' });
  await settle();
  await ws.call('unwatch', { key, watch: 'quick' });
  await settle();
  assert.deepEqual(closes(), ['quick']);
  opening.resolve(Response.json({ ok: true }));
  await settle();
  assert.deepEqual(closes(), ['quick', 'quick']);
});

test('a terminal is a channel of the same stream: open, output, input, exit and close', async t => {
  const { ws, connect, streams, posts, packets } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  await ws.call('watch', { key, id: 'pi-a', watch: 'pane' });
  assert.deepEqual(await ws.call('openTerminal', { key, id: 'pi-c', terminal: 'term-1', cols: 80, rows: 24 }), watched);
  assert.equal(streams.length, 1);
  assert.deepEqual(posts.find(post => post.action === 'shell')?.body, { channel: 'term-1', type: 'open', session: 'pi-c', cols: 80, rows: 24 });
  rejected(await ws.call('openTerminal', { key, id: 'pi-c', terminal: 'pane', cols: 80, rows: 24 }), /已被使用/);
  streams[0].emit('term-1', { type: 'ready' }, { type: 'output', data: btoa('hi') });
  await settle();
  assert.deepEqual(packets, [{ watch: 'term-1', event: { type: 'terminal-ready' } }, { watch: 'term-1', event: { type: 'terminal-output', data: btoa('hi') } }]);
  assert.deepEqual(await ws.call('terminalInput', { key, terminal: 'term-1', type: 'input', data: 'ls\r' }), watched);
  assert.deepEqual(await ws.call('terminalInput', { key, terminal: 'term-1', type: 'resize', cols: 100, rows: 30 }), watched);
  assert.deepEqual(posts.filter(post => post.action === 'shell').slice(1).map(post => post.body), [
    { channel: 'term-1', type: 'input', data: 'ls\r' }, { channel: 'term-1', type: 'resize', cols: 100, rows: 30 },
  ]);
  streams[0].emit('term-1', { type: 'exit', code: 7, reason: 'exited' });
  streams[0].write({ channel: 'term-1', end: true });
  await settle();
  assert.deepEqual(packets.slice(2), [
    { watch: 'term-1', event: { type: 'terminal-exit', code: 7, reason: 'exited' } },
    { watch: 'term-1', event: { type: 'lost', text: '事件流已关闭。可刷新历史并重新连接会话。' } },
  ]);
  rejected(await ws.call('terminalInput', { key, terminal: 'term-1', type: 'input', data: 'x' }), /终端已关闭/);

  rejected(await ws.call('openTerminal', { key, id: 'missing', terminal: 'term-2', cols: 80, rows: 24 }), /会话不在/);
  assert.deepEqual(await ws.call('openTerminal', { key, terminal: 'term-2', cols: 80, rows: 24 }), watched);
  assert.deepEqual(posts.filter(post => post.action === 'shell').at(-1)?.body, { channel: 'term-2', type: 'open', cols: 80, rows: 24 });
  assert.deepEqual(await ws.call('closeTerminal', { key, terminal: 'term-2' }), watched);
  await settle();
  assert.deepEqual(posts.at(-1), { stream: 'stream-1', action: 'close', body: { channel: 'term-2' } });
  rejected(await ws.call('terminalInput', { key, terminal: 'term-2', type: 'input', data: 'x' }), /终端已关闭/);
});

test('a terminal whose stream dropped is attached on a new stream; a close names it; the host saying it is gone answers gone', async t => {
  const { ws, connect, streams, posts, packets, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const host = '5a802bde-aec9-4389-a1e3-96992cd7db0e';
  assert.deepEqual(await ws.call('openTerminal', { key, terminal: 'term-1', cols: 80, rows: 24 }), watched);
  streams[0].emit('term-1', { type: 'ready', terminal: host, offset: 0 });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: 'term-1', event: { type: 'terminal-ready', terminal: host, offset: 0 } });
  streams[0].fail();
  await settle();
  assert.equal(packets.at(-1)?.event.type, 'lost');
  assert.deepEqual(await ws.call('openTerminal', { key, terminal: 'term-1', cols: 80, rows: 24, attach: { terminal: host, since: 42 } }), watched);
  assert.equal(streams.length, 2);
  assert.deepEqual(posts.at(-1), { stream: 'stream-2', action: 'shell', body: { channel: 'term-1', type: 'attach', terminal: host, since: 42 } });
  streams[1].emit('term-1', { type: 'ready', terminal: host, offset: 50 }, { type: 'output', data: btoa('x') });
  await settle();
  assert.deepEqual(packets.slice(-2), [{ watch: 'term-1', event: { type: 'terminal-ready', terminal: host, offset: 50 } },
    { watch: 'term-1', event: { type: 'terminal-output', data: btoa('x') } }]);
  assert.deepEqual(await ws.call('closeTerminal', { key, terminal: 'term-1', host }), watched);
  await settle();
  assert.deepEqual(posts.at(-1), { stream: 'stream-2', action: 'close', body: { channel: 'term-1', terminal: host } });
  assert.deepEqual(await ws.call('closeTerminal', { key, terminal: 'term-9', host }), watched);
  await settle();
  assert.deepEqual(posts.at(-1), { stream: 'stream-2', action: 'close', body: { channel: 'term-9', terminal: host } });

  mock.reply = post => post.action === 'shell' ? Response.json({ error: 'Terminal not found.', code: 'terminal-gone' }, { status: 404 }) : undefined;
  assert.deepEqual(await ws.call('openTerminal', { key, terminal: 'term-3', cols: 80, rows: 24, attach: { terminal: host, since: 0 } }),
    { ok: true, value: 'gone' });
  mock.reply = post => post.action === 'shell' ? Response.json({ error: 'Event stream not found.' }, { status: 404 }) : undefined;
  rejected(await ws.call('openTerminal', { key, terminal: 'term-3', cols: 80, rows: 24, attach: { terminal: host, since: 0 } }), /HTTP 404/);
  mock.reply = () => undefined;
  assert.deepEqual(await ws.call('openTerminal', { key, terminal: 'term-5', cols: 80, rows: 24 }), watched);
  streams[1].emit('term-5', { type: 'ready' });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: 'term-5', event: { type: 'terminal-ready' } });
});

test('a refused terminal fails its call with the host text', async t => {
  const { ws, connect, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  mock.reply = () => Response.json({ error: '每个页面最多运行 4 个终端。' }, { status: 429 });
  rejected(await ws.call('openTerminal', { key, terminal: 'term', cols: 80, rows: 24 }), /HTTP 429）：每个页面最多运行 4 个终端。/);
  rejected(await ws.call('terminalInput', { key, terminal: 'term', type: 'input', data: 'x' }), /终端已关闭/);
});

test('same-session send guard spans token re-registration, while another session can send', async t => {
  const { ws, connect, streams, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const first = { key, id: 'pi-a', watch: 'pi-view' };
  const second = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', first);
  await ws.call('watch', second);
  await settle();
  streams[0].emit(first.watch, connected(first.id, false));
  streams[0].emit(second.watch, connected(second.id, false));
  await settle();
  const lease = Promise.withResolvers<typeof idle>();
  let held = false;
  mock.status = id => {
    if (id !== first.id || held) return idle;
    held = true;
    return lease.promise;
  };
  t.after(() => lease.resolve(idle));
  const oldSend = ws.call('send', { ...first, text: 'stale' });
  await ws.call('unwatch', { key, watch: first.watch });
  assert.deepEqual(await ws.call('watch', first), watched);
  await settle();
  streams[0].emit(first.watch, connected(first.id, false));
  await settle();
  rejected(await ws.call('send', { ...first, text: 'duplicate' }), /正在提交/);
  assert.deepEqual(await ws.call('send', { ...second, text: 'independent' }), sent);
  lease.resolve(idle);
  rejected(await oldSend, /事件流/);
  assert.deepEqual(await ws.call('send', { ...first, text: 'current' }), sent);
  assert.deepEqual(commands, [
    { id: second.id, body: { type: 'prompt', message: 'independent' } },
    { id: first.id, body: { type: 'prompt', message: 'current' } },
  ]);
});

test('switch and disconnect end the stream and reject stale actions', async t => {
  const { ws, connect, streams, packets, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', pi);
  await ws.call('watch', claude);
  await settle();
  const lease = Promise.withResolvers<typeof idle>();
  mock.status = () => lease.promise;
  const oldStop = ws.call('stop', { key, id: pi.id });
  const switched = await connect('https://other.example');
  assert.notEqual(switched, key);
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true]);
  lease.resolve(running);
  rejected(await oldStop, /连接已切换/);
  rejected(await ws.call('watch', pi), /连接已切换/);
  await ws.call('watch', { ...pi, key: switched });
  await ws.call('watch', { ...claude, key: switched });
  rejected(await ws.call('unwatch', claude), /连接已切换/);
  await settle();
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, false]);
  assert.deepEqual(await ws.call('disconnect', null), watched);
  assert.ok(streams.every(({ signal }) => signal.aborted));
  rejected(await ws.call('stop', { key: switched, id: pi.id }), /连接已切换/);
  await settle();
  assert.deepEqual(packets, []);
  assert.deepEqual(commands, []);
});

test('an answer that comes after a switch of hosts: a write to a session still succeeded, a read or a workspace change is an error', async t => {
  const { ws, connect, streams, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].emit(view.watch, connected(view.id, false));
  await settle();
  const switched = Promise.withResolvers<void>();
  t.after(() => switched.resolve());
  const answers: [RegExp, unknown][] = [
    [/\/background\/task\/steer$/, { ok: true, disposition: 'queued' }], [/\/background\/task\/stop$/, { ok: true }],
    [/\/polyforge\/cards$/, { cards: [], failures: [] }],
    [/\/workspaces\/binding$/, { workspace: { path: '/fixture/w', name: 'w', bindings: [] }, init: null, configHash: null }],
  ];
  const asked: string[] = [];
  mock.forwarded = path => {
    const answer = answers.find(([route]) => route.test(path))?.[1];
    if (!answer) return;
    asked.push(path);
    return switched.promise.then(() => Response.json(answer));
  };
  mock.command = () => switched.promise.then(() => Response.json({ success: true }));
  const task = { key, id: view.id, taskId: 'task' };
  const steer = ws.call('steerBackground', { ...task, message: '插话' }), stop = ws.call('stopBackground', task);
  const send = ws.call('send', { ...view, text: 'sent' });
  const jobs = ws.call('jobs', { key });
  const bind = ws.call('bindWorkspace', { key, path: '/fixture/w', profile: 'default', projects: [], expectHash: null });
  await settle();
  assert.deepEqual([asked.length, commands.length], [4, 1], 'every request is on its way');
  await connect('https://other.example');
  switched.resolve();
  assert.deepEqual(await Promise.all([steer, stop, send]), [watched, watched, sent]);
  rejected(await jobs, /主机连接已切换/);
  rejected(await bind, /主机连接已切换/);
});

test('a steer to a session whose harness cannot run is refused here: the host gets no request', async t => {
  const { ws, connect, requests, mock } = fixture();
  t.after(() => ws.close());
  mock.harnesses = [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'missing' }];
  const key = await connect();
  const sent = requests();
  rejected(await ws.call('steerBackground', { key, id: 'claude-b', taskId: 'task', message: '插话' }), /没有可用的 Claude Code/);
  assert.equal(requests(), sent);
});

const epoch = '6f1c2b0e-8d4a-4c3e-9b1f-2a7d5e6c8b90';
const journaled = (sessionId: string, seq: number, resumed = false, isStreaming = true) =>
  ({ type: 'connected', sessionId, isStreaming, epoch, seq, resumed });
const streamDown = () => connectionSnapshot().sources.includes('stream');

test('a stream that ends under its channels takes the stream link down; its retry opens one at once; the first frame brings it up', async t => {
  const { ws, connect, streams } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  await ws.call('watch', { key, id: 'pi-a', watch: 'pi-view' });
  await settle();
  streams[0].emit('pi-view', connected('pi-a'));
  await settle();
  assert.equal(streamDown(), false);
  streams[0].fail();
  await settle();
  assert.equal(streamDown(), true);
  assert.equal(connectionSnapshot().detail, 'fixture stream failed');
  retryConnections();
  await settle();
  assert.equal(streams.length, 2, 'opened at once, not after a backoff');
  assert.equal(streamDown(), false);
  await ws.call('watch', { key, id: 'pi-a', watch: 'pi-view-2' });
  await settle();
  ws.close();
  await settle();
  assert.equal(connectionSnapshot().down, false);
});

test('a host without a journal (no epoch) makes a watch that cannot catch up: its connected says nothing of it', async t => {
  const { ws, connect, streams, packets, posts } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].emit(view.watch, connected(view.id), { type: 'agent_start' });
  await settle();
  assert.deepEqual(packets[0], { watch: view.watch, event: { type: 'connected', running: true } });
  streams[0].fail();
  await settle();
  await ws.call('watch', { ...view, resume: true });
  await settle();
  assert.deepEqual(posts.at(-1)?.body, { channel: view.watch, session: view.id });
});

test('a dropped watch resumes from the last seq it saw: the host sends only what it missed, and its open input request stays answerable', async t => {
  const { ws, connect, streams, posts, packets, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].write({ channel: view.watch, event: journaled(view.id, 4) }, { channel: view.watch, seq: 5, event: { type: 'agent_start' } },
    { channel: view.watch, seq: 6, event: nativeRequest });
  await settle();
  streams[0].fail();
  await settle();
  assert.deepEqual(packets.at(-1), { watch: view.watch, event: { type: 'lost', text: 'fixture stream failed' } });

  assert.deepEqual(await ws.call('watch', { ...view, resume: true }), watched);
  await settle();
  assert.deepEqual(posts.at(-1)?.body, { channel: view.watch, session: view.id, epoch, since: 6 });
  streams[1].write({ channel: view.watch, event: journaled(view.id, 7, true) },
    { channel: view.watch, seq: 7, event: { type: 'queue_update', steeringCount: 1, followUpCount: 0 } });
  await settle();
  const events = packets.filter(packet => packet.watch === view.watch).map(({ event }) => event);
  assert.deepEqual(events.map(event => event.type), ['connected', 'started', 'dialog', 'lost', 'connected', 'dialog', 'queue']);
  assert.deepEqual(events[0], { type: 'connected', running: true, resumable: true });
  assert.deepEqual(events[4], { type: 'connected', running: true, resumed: true, resumable: true });
  assert.deepEqual(events[5], events[2]);
  leases.set(view.id, awaiting);
  assert.deepEqual(await ws.call('answer', { ...view, ...answer }), watched);

  streams[1].fail();
  await settle();
  await ws.call('watch', { ...view, resume: true });
  await settle();
  assert.deepEqual(posts.at(-1)?.body, { channel: view.watch, session: view.id, epoch, since: 7 });
  streams[2].write({ channel: view.watch, event: { ...journaled(view.id, 40), epoch: '00000000-0000-4000-8000-000000000000' } });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: view.watch, event: { type: 'connected', running: true, resumable: true } });
  await ws.call('unwatch', { key, watch: view.watch });
  await ws.call('watch', { ...view, watch: 'fresh', resume: true });
  await settle();
  assert.deepEqual(posts.at(-1)?.body, { channel: 'fresh', session: view.id });
});

test('a send carries its request ID; a resend of an unknown outcome skips the state check and keeps the ID; a lost answer says so', async t => {
  const { ws, connect, streams, keys, commands, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].emit(view.watch, connected(view.id, false));
  await settle();
  assert.deepEqual(await ws.call('send', { ...view, text: 'first', requestId: 'req-1' }), sent);
  leases.set(view.id, running);
  rejected(await ws.call('send', { ...view, text: 'first', requestId: 'req-1' }), /状态已变化/);
  assert.deepEqual(await ws.call('send', { ...view, text: 'first', requestId: 'req-1', retry: true }), sent);
  assert.deepEqual(keys, ['req-1', 'req-1']);
  assert.equal(commands.length, 2);
  mock.command = () => { throw new TypeError('fetch failed'); };
  leases.set(view.id, idle);
  const lost = await ws.call('send', { ...view, text: 'second', requestId: 'req-2' });
  assert.ok(!lost.ok && lost.outcome === 'unknown' && lost.answerLost, JSON.stringify(lost));
});

test('a message still queued when its session is archived (归档) is refused here: the host gets no request at all', async t => {
  const { ws, connect, streams, commands, requests } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].emit(view.watch, connected(view.id, false));
  await settle();
  assert.deepEqual(await ws.call('archiveSession', { key, id: view.id, archived: true }), watched);
  const sent = requests();
  rejected(await ws.call('send', { ...view, text: 'queued' }), /归档会话无法发送/);
  assert.equal(requests(), sent);
  assert.deepEqual(commands, []);
});

test('a message the host refuses says whether it may go once the turn ends, once the session is free, or not at all', async t => {
  const { ws, connect, streams, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ws.call('watch', view);
  await settle();
  streams[0].emit(view.watch, connected(view.id));
  await settle();
  leases.set(view.id, running);
  const steer = { ...view, text: '插话', delivery: 'steer' as const };
  mock.command = () => Response.json({ accepted: false, reason: 'turn-ended' }, { status: 409 });
  assert.deepEqual(await ws.call('send', steer), { ok: false, error: '这一轮刚结束；接着作为下一条消息自动发送。', outcome: 'refused', afterTurn: true });
  mock.command = () => Response.json({ accepted: false, reason: 'session-busy' }, { status: 409 });
  assert.deepEqual(await ws.call('send', steer),
    { ok: false, error: '会话正在处理另一条命令，请稍后再试。', outcome: 'refused', afterTurn: true, waitAvailability: true });
  mock.command = () => Response.json({ accepted: false, reason: 'edit-gone', error: '这条消息已经不能编辑。' }, { status: 409 });
  assert.deepEqual(await ws.call('send', steer), { ok: false, error: '这条消息已经不能编辑。', outcome: 'refused' });
});

test('a Step session outside the list allows history, status, watch and reading its background work; every interactive action stays refused', async t => {
  const { ws, connect, streams, packets, posts, closes, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const id = 'step-1';
  assert.deepEqual(await ws.call('history', { key, id }),
    { ok: true, value: { messages: [], tools: [], entryIds: [], hasMore: false, before: undefined } });
  mock.statusResponse = target => target === id ? Response.json({ error: 'Session is not running.' }, { status: 409 }) : undefined;
  rejected(await ws.call('status', { key, id }), /Session is not running/);
  mock.statusResponse = target => target === id ? Response.json({ error: 'Session is not running.', code: 'not-running' }, { status: 409 }) : undefined;
  assert.deepEqual(await ws.call('status', { key, id }), { ok: true, value: { running: false, awaiting: false } });
  mock.statusResponse = () => undefined;
  assert.deepEqual(await ws.call('watch', { key, id, watch: 'step-view' }), watched);
  await settle();
  assert.deepEqual(posts.filter(post => post.action === 'watch').map(post => [post.body.channel, post.body.session]), [['step-view', id]]);
  mock.statusResponse = target => target === id ? Response.json({ error: 'Session is not running.', code: 'not-running' }, { status: 409 }) : undefined;
  assert.deepEqual(await ws.call('status', { key, id }), { ok: true, value: { running: false, awaiting: false } });
  await settle();
  assert.ok(closes().includes('step-view'));
  assert.deepEqual(packets.at(-1), { watch: 'step-view', event: { type: 'lost', text: '步骤会话未运行。', notRunning: true } });
  mock.statusResponse = () => undefined;
  mock.reply = post => post.body.channel === 'not-live'
    ? Response.json({ error: 'Session is not running.', code: 'not-running' }, { status: 409 }) : undefined;
  assert.deepEqual(await ws.call('watch', { key, id, watch: 'not-live' }), watched);
  await settle();
  assert.deepEqual(packets.at(-1), { watch: 'not-live', event: { type: 'lost', text: '步骤会话未运行。', notRunning: true } });
  mock.reply = () => undefined;
  assert.deepEqual(await ws.call('watch', { key, id, watch: 'step-again' }), watched);
  assert.deepEqual(await ws.call('unwatch', { key, watch: 'step-view' }), watched);
  await settle();
  assert.equal(streams.length, 1);
  assert.deepEqual(await ws.call('backgroundOutput', { key, id, taskId: 'task' }),
    { ok: true, value: { text: '日志', startByte: 0, endByte: 6, totalBytes: 6 } });
  const transcript = await ws.call('backgroundTranscript', { key, id, taskId: 'agent' });
  assert.ok(transcript.ok, JSON.stringify(transcript));
  assert.match(JSON.stringify(transcript.value), /第一处已核对。/);
  const before = commands.length;
  const actions = ['deleteSession', 'deleteSessionWithHistory', 'renameSession', 'archiveSession', 'publishSession', 'pinSession', 'markSessionSeen',
    'sessionWorktrees', 'fork', 'harnessOptions', 'configureHarness', 'sessionCommands', 'reloadSession', 'send', 'stop', 'resume', 'answer',
    'stopBackground', 'detachAgent', 'steerBackground', 'subagentWorktree', 'removeSubagentWorktree', 'openTerminal'];
  for (const action of actions) {
    const input = { key, id, watch: 'step-view', taskId: 'task', text: 'x', terminal: 'term', cols: 80, rows: 24 };
    const reply = await (ws.call as (action: string, input: unknown) => Promise<StationReply<unknown>>)(action, input);
    rejected(reply, /会话不在当前主机的列表中/);
  }
  assert.equal(commands.length, before);
});

test('the editing session of an agent draft takes messages and stop without being listed', async t => {
  const { ws, connect, streams, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect(), id = 'draft-session';
  mock.forwarded = path => path === '/api/agent/new'
    ? Response.json({ success: true, sessionId: id, harness: 'pi', cwd: '/fixture/data/agent-drafts/d1' })
    : path === `/api/agent/${id}` ? Response.json({ success: true }) : undefined;
  const made = await ws.call('agentDraftSession', { key, draft: 'd1' });
  assert.ok(made.ok);
  assert.equal(made.value.id, id);
  assert.deepEqual(await ws.call('watch', { key, id, watch: 'draft-view' }), watched);
  await settle();
  streams[0].emit('draft-view', connected(id, false));
  await settle();
  mock.statusResponse = () => Response.json({ success: true, running: false, awaiting: false });
  assert.deepEqual(await ws.call('send', { key, id, watch: 'draft-view', text: '帮我写一个' }), sent);
  mock.statusResponse = () => Response.json({ success: true, running: true, awaiting: false });
  assert.deepEqual(await ws.call('stop', { key, id }), { ok: true, value: 'requested' });
});

test('a workflow session ensured by this page allows interactive actions; fork, unensured ids and Step stay refused', async t => {
  const { ws, connect, streams, commands, ensures, leases, mock } = fixture();
  t.after(() => ws.close());
  mock.harnesses.push({ id: 'codex', state: 'ready' });
  const key = await connect();
  const copy = 'wf_0123456789abcdef';
  rejected(await ws.call('send', { key, id: 'wf-session-1', watch: 'wf-view', text: '未打开' }), /会话不在当前主机的列表中/);
  const ensured = await ws.call('ensureWorkflowSession', { key, id: copy });
  assert.deepEqual(ensured, { ok: true, value: { id: 'wf-session-1', harness: 'codex',
    cwd: `/fixture/data/custom-workflows/_drafts/${copy}`, title: '', archived: false,
    workspace: null, general: false, kind: 'workflow' } });
  assert.deepEqual(ensures[0], { query: {}, body: { id: copy } });
  const again = await ws.call('ensureWorkflowSession', { key, id: copy });
  assert.ok(again.ok);
  assert.equal((again.value as Session).id, 'wf-session-1');
  const id = 'wf-session-1';
  const listed = await ws.call('list', { key });
  assert.ok(listed.ok);
  assert.ok(!(listed.value as SessionList).sessions.some(row => row.id === id));
  assert.deepEqual(await ws.call('history', { key, id }),
    { ok: true, value: { messages: [], tools: [], entryIds: [], hasMore: false, before: undefined } });
  assert.deepEqual(await ws.call('status', { key, id }), { ok: true, value: { running: false, awaiting: false } });
  assert.deepEqual(await ws.call('watch', { key, id, watch: 'wf-view' }), watched);
  await settle();
  streams[0].emit('wf-view', connected(id, false));
  await settle();
  assert.deepEqual(await ws.call('send', { key, id, watch: 'wf-view', text: '改工作流' }), sent);
  leases.set(id, running);
  assert.deepEqual(await ws.call('stop', { key, id }), { ok: true, value: 'requested' });
  leases.set(id, idle);
  assert.deepEqual(await ws.call('resume', { key, id, watch: 'wf-view' }), watched);
  mock.command = () => Response.json({ locked: false, requested: {}, runtime: {} });
  const options = { requested: { model: undefined, effort: undefined }, runtime: { model: undefined, effort: undefined, efforts: undefined }, locked: false };
  assert.deepEqual(await ws.call('harnessOptions', { key, id }), { ok: true, value: options });
  assert.deepEqual(await ws.call('configureHarness', { key, id, change: { effort: 'high' } }), { ok: true, value: options });
  mock.command = () => Response.json({ commands: [] });
  assert.deepEqual(await ws.call('sessionCommands', { key, id }), { ok: true, value: { commands: [] } });
  mock.command = () => undefined;
  leases.set(id, awaiting);
  streams[0].emit('wf-view', nativeRequest);
  await settle();
  leases.set(id, awaiting);
  assert.deepEqual(await ws.call('answer', { key, id, watch: 'wf-view', requestId: 'shared', answer: { confirmed: true } }), watched);
  const before = commands.length;
  rejected(await ws.call('fork', { key, id, entryId: 'entry-1' }), /工作流会话不能分叉/);
  assert.equal(commands.length, before);
  rejected(await ws.call('renameSession', { key, id, name: '改名' }), /工作流会话不在会话列表中/);
  rejected(await ws.call('send', { key, id: 'wf-session-99', watch: 'wf-view', text: '未打开' }), /会话不在当前主机的列表中/);
  const bodies = commands.map(command => command.body as { type: string });
  assert.deepEqual(bodies.map(body => body.type), ['prompt', 'abort', 'resume', 'get_harness_options', 'set_harness_options', 'get_commands', 'extension_ui_response']);
  assert.deepEqual(bodies[0], { type: 'prompt', message: '改工作流' });
  assert.deepEqual(bodies[4], { type: 'set_harness_options', change: { effort: 'high' } });
  assert.deepEqual(bodies.at(-1), { type: 'extension_ui_response', id: 'shared', confirmed: true });
});

test('one session shown in two places: each watch hears the session and sends; closing one leaves the other', async t => {
  const { ws, connect, streams, watches, closes, packets, commands, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const page = { key, id: 'pi-a', watch: 'page-view' };
  const panel = { key, id: 'pi-a', watch: 'panel-view' };
  await ws.call('watch', page);
  await ws.call('watch', panel);
  await settle();
  assert.deepEqual([watches(), closes()], [[[page.watch, page.id], [panel.watch, panel.id]], []]);
  streams[0].emit(page.watch, connected(page.id, false));
  streams[0].emit(panel.watch, connected(panel.id, false));
  await settle();
  assert.deepEqual(await ws.call('send', { ...page, text: 'from the page' }), sent);
  assert.deepEqual(await ws.call('send', { ...panel, text: 'from the panel' }), sent);
  await ws.call('unwatch', { key, watch: panel.watch });
  streams[0].emit(page.watch, { type: 'agent_start' });
  await settle();
  assert.deepEqual(packets.at(-1), { watch: page.watch, event: { type: 'started' } });
  leases.set(page.id, running);
  assert.deepEqual(await ws.call('send', { ...page, text: 'more', delivery: 'steer' }), sent);
  assert.equal(commands.length, 3);
});

test('a dialog whose answer was lost re-enables after a fresh watch replays it, even if the old answer fails late', async t => {
  const { ws, connect, streams, packets, commands, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const first = { key, id: 'pi-a', watch: 'pi-view-1' };
  await ws.call('watch', first);
  await settle();
  streams[0].emit(first.watch, connected(first.id), nativeRequest);
  await settle();
  leases.set(first.id, awaiting);
  const pending = Promise.withResolvers<Response>();
  mock.command = () => pending.promise;
  const oldAnswer = ws.call('answer', { ...first, ...answer });
  await settle();
  assert.equal(commands.length, 1);

  streams[0].fail();
  await settle();
  const second = { key, id: 'pi-a', watch: 'pi-view-2' };
  await ws.call('watch', second);
  await settle();
  streams[1].emit(second.watch, connected(second.id), nativeRequest);
  await settle();
  const replayed = packets.filter(packet => packet.watch === second.watch && packet.event.type === 'dialog').at(-1)?.event;
  assert.ok(replayed?.type === 'dialog');
  assert.equal(replayed.attempted, undefined);

  pending.reject(new TypeError('fetch failed'));
  const failed = await oldAnswer;
  assert.ok(!failed.ok && failed.outcome === 'unknown');

  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...second, ...answer }), watched);
  assert.equal(commands.length, 2);
});

async function resumedAttemptedDialog(t: test.TestContext, holdCommand = false) {
  const ctx = fixture();
  t.after(() => ctx.ws.close());
  const key = await ctx.connect();
  const view = { key, id: 'pi-a', watch: 'pi-view' };
  await ctx.ws.call('watch', view);
  await settle();
  ctx.streams[0].write({ channel: view.watch, event: journaled(view.id, 4) }, { channel: view.watch, seq: 5, event: nativeRequest });
  await settle();
  ctx.leases.set(view.id, awaiting);
  let held: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let oldAnswer: Promise<StationReply<unknown>> | undefined;
  if (holdCommand) {
    held = Promise.withResolvers<Response>();
    ctx.mock.command = () => held!.promise;
    oldAnswer = ctx.ws.call('answer', { ...view, ...answer });
    await settle();
  } else {
    ctx.mock.command = () => { throw new TypeError('fetch failed'); };
    const lost = await ctx.ws.call('answer', { ...view, ...answer });
    assert.ok(!lost.ok && lost.outcome === 'unknown');
  }

  ctx.streams[0].fail();
  await settle();
  await ctx.ws.call('watch', { ...view, resume: true });
  await settle();
  ctx.streams[1].write({ channel: view.watch, event: journaled(view.id, 7, true) });
  await settle();
  const locked = ctx.packets.filter(packet => packet.watch === view.watch).at(-1)?.event;
  assert.ok(locked?.type === 'dialog' && locked.attempted === true);
  rejected(await ctx.ws.call('answer', { ...view, ...answer }), /已提交/);
  return { ...ctx, view, held, oldAnswer, beforeBatch2: ctx.packets.length };
}

test('a resumed watch that receives extension_ui_closed while catching up closes the dialog without re-enabling it', async t => {
  const { ws, streams, packets, view, beforeBatch2 } = await resumedAttemptedDialog(t);
  streams[1].write(
    { channel: view.watch, seq: 6, event: { type: 'queue_update', steeringCount: 0, followUpCount: 0 } },
    { channel: view.watch, seq: 7, event: { type: 'extension_ui_closed', id: 'shared' } },
  );
  await settle();
  const batch2 = packets.slice(beforeBatch2).map(({ event }) => event);
  assert.deepEqual(batch2.map(event => event.type), ['queue', 'dialog-closed']);
  rejected(await ws.call('answer', { ...view, ...answer }), /已关闭/);
});

test('a resumed watch unlocks a previously attempted dialog once unrelated events reach the connected head', async t => {
  const { ws, streams, packets, mock, view, beforeBatch2 } = await resumedAttemptedDialog(t);
  streams[1].write(
    { channel: view.watch, seq: 6, event: { type: 'queue_update', steeringCount: 1, followUpCount: 0 } },
    { channel: view.watch, seq: 7, event: { type: 'queue_update', steeringCount: 0, followUpCount: 0 } },
  );
  await settle();
  const batch2 = packets.slice(beforeBatch2).map(({ event }) => event);
  assert.deepEqual(batch2.map(event => event.type), ['queue', 'queue', 'dialog']);
  const unlocked = batch2.at(-1);
  assert.ok(unlocked?.type === 'dialog' && unlocked.attempted === undefined);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...view, ...answer }), watched);
});

test('a late WriteRefused from the previous watch does not unlock before head or prevent unlocking at head', async t => {
  const { ws, streams, packets, mock, view, held, oldAnswer, beforeBatch2 } = await resumedAttemptedDialog(t, true);
  held!.resolve(Response.json({ accepted: false, error: 'refused' }, { status: 401 }));
  const refused = await oldAnswer!;
  assert.ok(!refused.ok && refused.outcome === 'refused');
  rejected(await ws.call('answer', { ...view, ...answer }), /已提交/);

  streams[1].write(
    { channel: view.watch, seq: 6, event: { type: 'queue_update', steeringCount: 0, followUpCount: 0 } },
    { channel: view.watch, seq: 7, event: { type: 'queue_update', steeringCount: 0, followUpCount: 0 } },
  );
  await settle();
  const batch2 = packets.slice(beforeBatch2).map(({ event }) => event);
  assert.deepEqual(batch2.map(event => event.type), ['queue', 'queue', 'dialog']);
  const unlocked = batch2.at(-1);
  assert.ok(unlocked?.type === 'dialog' && unlocked.attempted === undefined);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...view, ...answer }), watched);
});

test('a resumed watch unlocks at head even when the final frame produces no UI event', async t => {
  const { ws, streams, packets, mock, view, beforeBatch2 } = await resumedAttemptedDialog(t);
  streams[1].write(
    { channel: view.watch, seq: 6, event: { type: 'queue_update', steeringCount: 0, followUpCount: 0 } },
    { channel: view.watch, seq: 7, event: { type: 'turn_start' } },
  );
  await settle();
  const batch2 = packets.slice(beforeBatch2).map(({ event }) => event);
  assert.deepEqual(batch2.map(event => event.type), ['queue', 'dialog']);
  const unlocked = batch2.at(-1);
  assert.ok(unlocked?.type === 'dialog' && unlocked.attempted === undefined);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...view, ...answer }), watched);
});

test('two concurrent live watches share duplicate-answer prevention while a reconnected watch can retry', async t => {
  const { ws, connect, streams, packets, commands, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const child = { key, id: 'pi-a', watch: 'child-view' };
  const parent = { key, id: 'pi-a', watch: 'parent-view' };
  await ws.call('watch', child);
  await ws.call('watch', parent);
  await settle();
  streams[0].emit(child.watch, connected(child.id), nativeRequest);
  streams[0].emit(parent.watch, connected(parent.id), nativeRequest);
  await settle();
  leases.set('pi-a', awaiting);
  mock.command = () => { throw new TypeError('fetch failed'); };
  const lost = await ws.call('answer', { ...child, ...answer });
  assert.ok(!lost.ok && lost.outcome === 'unknown');
  assert.equal(commands.length, 1);

  rejected(await ws.call('answer', { ...parent, ...answer }), /已提交/);
  rejected(await ws.call('answer', { ...child, ...answer }), /已提交/);
  assert.equal(commands.length, 1);

  await ws.call('unwatch', { key, watch: child.watch });
  const retry = { key, id: 'pi-a', watch: 'child-retry' };
  await ws.call('watch', retry);
  await settle();
  streams[0].emit(retry.watch, connected(retry.id), nativeRequest);
  await settle();
  const replayed = packets.filter(packet => packet.watch === retry.watch && packet.event.type === 'dialog').at(-1)?.event;
  assert.ok(replayed?.type === 'dialog' && replayed.attempted === undefined);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...retry, ...answer }), watched);
  assert.equal(commands.length, 2);
});

test('a sibling closing an answered dialog does not unguard a detached watch resuming before head', async t => {
  const { ws, connect, streams, packets, commands, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const detached = { key, id: 'pi-a', watch: 'detached-view' };
  const sibling = { key, id: 'pi-a', watch: 'sibling-view' };
  const other = { ...nativeRequest, id: 'other' };
  await ws.call('watch', detached);
  await ws.call('watch', sibling);
  await settle();
  for (const view of [detached, sibling]) {
    streams[0].write(
      { channel: view.watch, event: journaled(view.id, 4) },
      { channel: view.watch, seq: 5, event: nativeRequest },
      { channel: view.watch, seq: 6, event: other },
    );
  }
  await settle();
  leases.set('pi-a', awaiting);
  mock.command = () => { throw new TypeError('fetch failed'); };
  const lost = await ws.call('answer', { ...detached, ...answer });
  assert.ok(!lost.ok && lost.outcome === 'unknown');
  assert.equal(commands.length, 1);

  await ws.call('unwatch', { key, watch: detached.watch });
  streams[0].write({ channel: sibling.watch, seq: 7, event: { type: 'extension_ui_closed', id: 'shared' } });
  await settle();

  await ws.call('watch', { ...detached, resume: true });
  await settle();
  const beforeResume = packets.length;
  streams[0].write({ channel: detached.watch, event: journaled(detached.id, 7, true) });
  await settle();
  const resumedDialogs = packets.slice(beforeResume).filter(packet => packet.watch === detached.watch && packet.event.type === 'dialog')
    .map(({ event }) => event.type === 'dialog' ? [event.dialog.id, event.attempted] : []);
  assert.deepEqual(resumedDialogs, [['shared', true], ['other', undefined]]);
  rejected(await ws.call('answer', { ...detached, ...answer }), /已提交/);
  assert.equal(commands.length, 1);

  const beforeClose = packets.length;
  streams[0].write({ channel: detached.watch, seq: 7, event: { type: 'extension_ui_closed', id: 'shared' } });
  await settle();
  const batch2 = packets.slice(beforeClose).filter(packet => packet.watch === detached.watch).map(({ event }) => event.type);
  assert.deepEqual(batch2, ['dialog-closed']);
  rejected(await ws.call('answer', { ...detached, ...answer }), /已关闭/);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...detached, requestId: 'other', answer: { confirmed: true } }), watched);
  assert.equal(commands.length, 2);
});

test('a detached watch resuming across a sibling-answered dialog in the gap stays guarded until head', async t => {
  const { ws, connect, streams, packets, commands, leases, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const detached = { key, id: 'pi-a', watch: 'detached-early' };
  const sibling = { key, id: 'pi-a', watch: 'sibling-early' };
  const other = { ...nativeRequest, id: 'other' };
  await ws.call('watch', detached);
  await ws.call('watch', sibling);
  await settle();
  for (const view of [detached, sibling]) {
    streams[0].write(
      { channel: view.watch, event: journaled(view.id, 4) },
      { channel: view.watch, seq: 5, event: other },
    );
  }
  await settle();
  await ws.call('unwatch', { key, watch: detached.watch });

  streams[0].write({ channel: sibling.watch, seq: 6, event: nativeRequest });
  await settle();
  leases.set('pi-a', awaiting);
  mock.command = () => { throw new TypeError('fetch failed'); };
  const lost = await ws.call('answer', { ...sibling, ...answer });
  assert.ok(!lost.ok && lost.outcome === 'unknown');
  assert.equal(commands.length, 1);
  streams[0].write({ channel: sibling.watch, seq: 7, event: { type: 'extension_ui_closed', id: 'shared' } });
  await settle();

  await ws.call('watch', { ...detached, resume: true });
  await settle();
  const beforeReplay = packets.length;
  streams[0].write(
    { channel: detached.watch, event: journaled(detached.id, 7, true) },
    { channel: detached.watch, seq: 6, event: nativeRequest },
  );
  await settle();
  const replayed = packets.slice(beforeReplay).filter(packet => packet.watch === detached.watch && packet.event.type === 'dialog')
    .map(({ event }) => event.type === 'dialog' ? [event.dialog.id, event.attempted] : []);
  assert.deepEqual(replayed, [['other', undefined], ['shared', true]]);
  rejected(await ws.call('answer', { ...detached, ...answer }), /已提交/);
  assert.equal(commands.length, 1);

  const beforeClose = packets.length;
  streams[0].write({ channel: detached.watch, seq: 7, event: { type: 'extension_ui_closed', id: 'shared' } });
  await settle();
  const batch2 = packets.slice(beforeClose).filter(packet => packet.watch === detached.watch).map(({ event }) => event.type);
  assert.deepEqual(batch2, ['dialog-closed']);
  rejected(await ws.call('answer', { ...detached, ...answer }), /已关闭/);
  mock.command = () => undefined;
  assert.deepEqual(await ws.call('answer', { ...detached, requestId: 'other', answer: { confirmed: true } }), watched);
  assert.equal(commands.length, 2);
});
