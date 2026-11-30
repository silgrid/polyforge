import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { EventPacket } from '../src/shared/contract.ts';
import { PiWeb } from '../src/shared/pi-web.ts';
import { Workstation } from '../src/shared/workstation.ts';

const sessionIds = ['pi-a', 'claude-b', 'pi-c', 'pi-d', 'pi-e'];
const address = 'https://station.example';
const idle = { running: false, awaitingInput: false };
const running = { running: true, awaitingInput: false };
const awaiting = { running: true, awaitingInput: true };
const watched = { ok: true, value: undefined };
const nativeRequest = { type: 'extension_ui_request', id: 'shared', method: 'confirm', title: 'Confirm', message: 'Proceed?' };

function fixtureStream(id: string, token: string, signal: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: value => { controller = value; } });
  signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
  return {
    id, token, signal,
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    emit(...frames: unknown[]) {
      controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
    },
    fail() { controller.error(new Error('fixture stream failed')); },
  };
}

function fixture() {
  const packets: EventPacket[] = [];
  const streams: ReturnType<typeof fixtureStream>[] = [];
  const commands: { id: string; body: unknown }[] = [];
  const leases = new Map<string, typeof idle>();
  const mock = { status: (id: string): typeof idle | Promise<typeof idle> => leases.get(id) ?? idle };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok([address, 'https://other.example'].includes(url.origin));
    if (url.pathname === '/api/web-auth') return Response.json({ enabled: false, authenticated: true });
    if (url.pathname === '/api/claude') return Response.json({ available: true });
    if (url.pathname === '/api/sessions') return Response.json({ sessions: sessionIds.map(id => ({
      id, harness: id.startsWith('pi') ? 'pi' : 'claude', cwd: '/fixture', name: id,
    })) });
    const match = /^\/api\/agent\/([\w-]+)(?:\/(events|lease))?$/.exec(url.pathname);
    assert.ok(match && init?.signal, `Unexpected mock request: ${url}`);
    const [, id, endpoint] = match;
    assert.ok(sessionIds.includes(id));
    if (endpoint === 'events') {
      assert.equal(init.method, 'GET');
      const token = url.searchParams.get('holder');
      assert.ok(token);
      const stream = fixtureStream(id, token, init.signal);
      streams.push(stream);
      return stream.response;
    }
    assert.equal(init.method, 'POST');
    if (endpoint === 'lease') return Response.json({ success: true, ...await mock.status(id) });
    commands.push({ id, body: JSON.parse(String(init.body)) });
    return Response.json({ success: true });
  };
  const ws = new Workstation(origin => new PiWeb(origin, false, fetchImpl), packet => packets.push(packet));
  async function connect(origin = address) {
    const reply = await ws.call('connect', { address: origin, auth: 'none' });
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'key' in reply.value);
    return reply.value.key;
  }
  return { ws, connect, streams, packets, commands, leases, mock };
}

const connected = (sessionId: string, isStreaming = true) => ({ type: 'connected', sessionId, isStreaming });
const answer = { requestId: 'shared', answer: { confirmed: true } };

function rejected(reply: Awaited<ReturnType<Workstation['call']>>, pattern: RegExp) {
  assert.ok(!reply.ok);
  assert.match(reply.error, pattern);
}

test('simultaneous streams route running, queue and native permission events to their own sessions', async t => {
  const { ws, connect, streams, packets, commands, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  assert.deepEqual(await Promise.all([ws.call('watch', pi), ws.call('watch', claude)]), [watched, watched]);
  assert.deepEqual(streams.map(({ id, token }) => [id, token]), [[pi.id, pi.watch], [claude.id, claude.watch]]);
  assert.ok(streams.every(({ signal }) => !signal.aborted));
  rejected(await ws.call('resume', pi), /事件流/);
  streams[0].emit(connected(pi.id), { type: 'agent_start' }, { type: 'queue_update', steeringCount: 1, followUpCount: 2 }, nativeRequest);
  streams[1].emit(connected(claude.id), { type: 'agent_start' }, { type: 'queue_update', steeringCount: 3, followUpCount: 0 });
  await setImmediate();
  assert.deepEqual(packets.filter(packet => packet.watch === pi.watch).map(({ event }) => event.type), ['connected', 'started', 'queue', 'dialog']);
  assert.deepEqual(packets.filter(packet => packet.watch === claude.watch).map(({ event }) => event.type), ['connected', 'started', 'queue']);
  const queues = packets.flatMap(({ watch, event }) => event.type === 'queue' ? [{ watch, ...event }] : []);
  assert.deepEqual(queues.find(packet => packet.watch === pi.watch), { watch: pi.watch, type: 'queue', steeringCount: 1, followUpCount: 2 });
  assert.deepEqual(queues.find(packet => packet.watch === claude.watch), { watch: claude.watch, type: 'queue', steeringCount: 3, followUpCount: 0 });
  leases.set(pi.id, awaiting);
  leases.set(claude.id, awaiting);
  rejected(await ws.call('answer', { ...pi, watch: claude.watch, ...answer }), /事件流/);
  rejected(await ws.call('answer', { ...claude, ...answer }), /已关闭/);
  rejected(await ws.call('send', { ...pi, text: 'blocked', delivery: 'steer' }), /状态已变化/);
  assert.deepEqual(commands, []);

  streams[1].emit(nativeRequest);
  await setImmediate();
  assert.equal(packets.at(-1)?.watch, claude.watch);
  assert.equal(packets.at(-1)?.event.type, 'dialog');
  assert.deepEqual(await Promise.all([
    ws.call('answer', { ...pi, ...answer }),
    ws.call('answer', { ...claude, ...answer }),
  ]), [watched, watched]);
  rejected(await ws.call('answer', { ...pi, ...answer }), /已提交/);
  rejected(await ws.call('answer', { ...claude, ...answer }), /已提交/);

  leases.set(pi.id, running);
  leases.set(claude.id, running);
  rejected(await ws.call('send', { ...pi, text: 'blocked' }), /状态已变化/);
  rejected(await ws.call('send', { ...claude, text: 'blocked', delivery: 'followUp' }), /不支持/);
  assert.deepEqual(await Promise.all([
    ws.call('send', { ...pi, text: 'pi queued', delivery: 'followUp' }),
    ws.call('send', { ...claude, text: 'claude queued', delivery: 'steer' }),
  ]), [watched, watched]);
  assert.deepEqual(commands, [
    { id: pi.id, body: { type: 'extension_ui_response', id: 'shared', confirmed: true } },
    { id: claude.id, body: { type: 'extension_ui_response', id: 'shared', confirmed: true } },
    { id: pi.id, body: { type: 'prompt', message: 'pi queued', streamingBehavior: 'followUp' } },
    { id: claude.id, body: { type: 'prompt', message: 'claude queued', streamingBehavior: 'steer' } },
  ]);
});

test('token-only unwatch and stream failure clean up independently, and stop works without a watch', async t => {
  const { ws, connect, streams, packets, commands, leases } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', pi);
  await ws.call('watch', claude);
  streams[0].emit(connected(pi.id));
  streams[1].emit(connected(claude.id));
  await setImmediate();
  leases.set(pi.id, running);
  assert.deepEqual(await ws.call('unwatch', { key, watch: pi.watch }), watched);
  assert.equal(streams[0].signal.aborted, true);
  assert.equal(streams[1].signal.aborted, false);
  rejected(await ws.call('resume', pi), /事件流/);
  assert.deepEqual(await ws.call('stop', { key, id: pi.id }), { ok: true, value: 'requested' });
  assert.deepEqual(await ws.call('stop', { key, id: claude.id }), { ok: true, value: 'idle' });
  streams[1].emit({ type: 'agent_start' });
  await setImmediate();
  assert.deepEqual(packets.at(-1), { watch: claude.watch, event: { type: 'started' } });
  assert.ok(packets.every(({ event }) => event.type !== 'lost'));

  const nextPi = { ...pi, watch: 'new-pi' };
  await ws.call('watch', nextPi);
  streams[2].emit(connected(nextPi.id, false));
  streams[1].fail();
  await setImmediate();
  assert.deepEqual(packets.filter(({ event }) => event.type === 'lost'), [
    { watch: claude.watch, event: { type: 'lost', text: 'fixture stream failed' } },
  ]);
  rejected(await ws.call('resume', claude), /事件流/);
  assert.deepEqual(await ws.call('resume', nextPi), watched);
  assert.deepEqual(commands, [{ id: pi.id, body: { type: 'abort' } }, { id: pi.id, body: { type: 'resume' } }]);
});

test('four watches fit, duplicate tokens cannot cross sessions, and replacement frees only its own stream', async t => {
  const { ws, connect, streams, packets, commands } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const [first, second, third, fourth, fifth] = sessionIds.map(id => ({ key, id, watch: `${id}-view` }));
  assert.deepEqual(await ws.call('watch', first), watched);
  assert.deepEqual(await ws.call('watch', first), watched);
  rejected(await ws.call('watch', { ...second, watch: first.watch }), /标识/);
  for (const input of [second, third, fourth]) assert.deepEqual(await ws.call('watch', input), watched);
  rejected(await ws.call('watch', fifth), /上限/);
  assert.equal(streams.length, 4);
  assert.ok(streams.every(({ signal }) => !signal.aborted));

  streams[0].emit(connected(first.id), nativeRequest);
  const replacement = { ...first, watch: 'replacement' };
  assert.deepEqual(await ws.call('watch', replacement), watched);
  await ws.call('unwatch', { key, watch: first.watch });
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, false, false, false, false]);
  streams[4].emit(connected(first.id));
  await setImmediate();
  assert.deepEqual(packets, [{ watch: replacement.watch, event: { type: 'connected', running: true } }]);
  rejected(await ws.call('answer', { ...first, ...answer }), /事件流/);
  rejected(await ws.call('answer', { ...replacement, ...answer }), /已关闭/);
  assert.deepEqual(commands, []);
  rejected(await ws.call('watch', fifth), /上限/);
  streams[1].fail();
  await setImmediate();
  assert.deepEqual(await ws.call('watch', fifth), watched);
  assert.equal(streams[5].id, fifth.id);
});

test('same-session send guard spans token re-registration, while another session can send', async t => {
  const { ws, connect, streams, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const first = { key, id: 'pi-a', watch: 'pi-view' };
  const second = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', first);
  await ws.call('watch', second);
  streams[0].emit(connected(first.id, false));
  streams[1].emit(connected(second.id, false));
  await setImmediate();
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
  streams[2].emit(connected(first.id, false));
  await setImmediate();
  rejected(await ws.call('send', { ...first, text: 'duplicate' }), /正在提交/);
  assert.deepEqual(await ws.call('send', { ...second, text: 'independent' }), watched);
  lease.resolve(idle);
  rejected(await oldSend, /事件流/);
  assert.deepEqual(await ws.call('send', { ...first, text: 'current' }), watched);
  assert.deepEqual(commands, [
    { id: second.id, body: { type: 'prompt', message: 'independent' } },
    { id: first.id, body: { type: 'prompt', message: 'current' } },
  ]);
});

test('switch and disconnect abort all streams and reject stale actions', async t => {
  const { ws, connect, streams, packets, commands, mock } = fixture();
  t.after(() => ws.close());
  const key = await connect();
  const pi = { key, id: 'pi-a', watch: 'pi-view' };
  const claude = { key, id: 'claude-b', watch: 'claude-view' };
  await ws.call('watch', pi);
  await ws.call('watch', claude);
  const lease = Promise.withResolvers<typeof idle>();
  mock.status = () => lease.promise;
  const oldStop = ws.call('stop', { key, id: pi.id });
  const switched = await connect('https://other.example');
  assert.notEqual(switched, key);
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, true]);
  lease.resolve(running);
  rejected(await oldStop, /连接已切换/);
  rejected(await ws.call('watch', pi), /连接已切换/);
  await ws.call('watch', { ...pi, key: switched });
  await ws.call('watch', { ...claude, key: switched });
  rejected(await ws.call('unwatch', claude), /连接已切换/);
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, true, false, false]);
  assert.deepEqual(await ws.call('disconnect', null), watched);
  assert.ok(streams.every(({ signal }) => signal.aborted));
  rejected(await ws.call('stop', { key: switched, id: pi.id }), /连接已切换/);
  await setImmediate();
  assert.deepEqual(packets, []);
  assert.deepEqual(commands, []);
});
