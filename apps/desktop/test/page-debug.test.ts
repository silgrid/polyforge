import assert from 'node:assert/strict';
import test from 'node:test';
import { readPageDebug, routeOf, trackedFetch } from '@polyforge/ui/kit/browser';
import { idleTimeoutMs, loginStreams, onLoginStreams, PageStream, stallGraceMs } from '@polyforge/ui/kit/browser';
import type { ChannelListener } from '@polyforge/ui/kit/browser';
import { PageTransport } from '@polyforge/ui/kit/requests';
import type { PageClient } from '@polyforge/contract';
import { Workstation } from '@polyforge/ui/session/connection';

// The 调试 panel's bookkeeping of the page's own requests and event stream (shared/page-debug.ts): it records each
// attempt and the stream's frames without changing how either goes, and keeps no path beyond its first /api/ segment.

const streamId = '0f8c2a4e-1b3d-4c5e-8f6a-7b8c9d0e1f2a';
const encoder = new TextEncoder();
const counts = () => {
  const { done, failed, timedOut, inFlight } = readPageDebug().requests;
  return { done, failed, timedOut, inFlight: inFlight.length };
};
const delta = (before: ReturnType<typeof counts>) => {
  const after = counts();
  return { done: after.done - before.done, failed: after.failed - before.failed, timedOut: after.timedOut - before.timedOut, inFlight: after.inFlight };
};

test('a request path keeps only its first /api/ segment', { timeout: 5_000 }, () => {
  assert.equal(routeOf('/api/sessions/x/file-text?path=/home/me/secret.txt'), '/api/sessions');
  assert.equal(routeOf('https://host.example:30143/api/agent/abc123'), '/api/agent');
  assert.equal(routeOf('/api/stream/0f8c2a4e-1b3d-4c5e-8f6a-7b8c9d0e1f2a/watch'), '/api/stream');
  assert.equal(routeOf('/api/workstation'), '/api/workstation');
  assert.equal(routeOf('/app/assets/index.js'), 'other');
  assert.equal(routeOf('/api/'), 'other');
  assert.equal(routeOf('/api/Weird%20Seg'), 'other');
  assert.equal(routeOf('/api/a-very-long-segment-that-runs-past-thirty-two'), 'other');
});

test("a page transport request is in flight until its answer's headers, then counted; a failure, a timeout and an abort each leave", { timeout: 10_000 }, async () => {
  const gate = Promise.withResolvers<Response>();
  let calls = 0;
  const api = new PageTransport('http://host.test', true, (async () => { calls++; return gate.promise; }) as typeof fetch);
  const before = counts();
  const opened = api.openStream(new AbortController().signal);
  await Promise.resolve();
  const inFlight = readPageDebug().requests.inFlight.at(-1);
  assert.deepEqual({ method: inFlight?.method, route: inFlight?.route }, { method: 'GET', route: '/api/stream' });
  gate.resolve(new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }));
  await opened;
  assert.deepEqual(delta(before), { done: 1, failed: 0, timedOut: 0, inFlight: before.inFlight });
  assert.ok(readPageDebug().requests.samples.length >= 1);
  assert.equal(calls, 1);

  // No answer: the request fails as it did, counted as failed.
  const failing = new PageTransport('http://host.test', true, (async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
  const failedBefore = counts();
  await assert.rejects(failing.openStream(new AbortController().signal), /主机无响应/);
  assert.deepEqual(delta(failedBefore), { done: 0, failed: 1, timedOut: 0, inFlight: failedBefore.inFlight });
  failing.close();

  // fetchWithLogin's send: its own timeout counts as one; its caller's abort is not counted at all.
  const waiting = trackedFetch((async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  })) as typeof fetch);
  const timedBefore = counts();
  await assert.rejects(waiting('/api/memory', { signal: AbortSignal.timeout(5) }), { name: 'TimeoutError' });
  assert.deepEqual(delta(timedBefore), { done: 0, failed: 0, timedOut: 1, inFlight: timedBefore.inFlight });
  const controller = new AbortController();
  const abortedBefore = counts();
  const aborted = waiting('/api/memory', { signal: controller.signal });
  assert.equal(counts().inFlight, abortedBefore.inFlight + 1);
  controller.abort();
  await assert.rejects(aborted);
  assert.deepEqual(delta(abortedBefore), { done: 0, failed: 0, timedOut: 0, inFlight: abortedBefore.inFlight });
  api.close();
});

test('bookkeeping that throws changes nothing: the request answers and the stream delivers', { timeout: 10_000 }, async t => {
  // The request's bookkeeping fails (its clock throws): the request answers as before.
  const api = new PageTransport('http://host.test', true, (async () => Response.json({ sessions: [] })) as typeof fetch);
  t.mock.method(Date, 'now', () => { throw new Error('clock gone'); });
  const response = await (api as unknown as { request(path: string, method: string, body: unknown, deadline: () => AbortSignal): Promise<Response> })
    .request('/api/sessions', 'GET', undefined, () => new AbortController().signal);
  t.mock.restoreAll();
  assert.equal(response.status, 200);
  api.close();
  // The stream's and the Workstation's registration fail (no WeakRef): both work as before.
  const OriginalWeakRef = globalThis.WeakRef;
  globalThis.WeakRef = class { constructor() { throw new Error('no WeakRef'); } } as unknown as WeakRefConstructor;
  let made: ReturnType<typeof pageStream>;
  try {
    made = pageStream();
    new Workstation(() => { throw new Error('no host'); }, () => undefined).close();
  } finally { globalThis.WeakRef = OriginalWeakRef; }
  const { feed, stream } = made;
  const seen: unknown[] = [];
  feed({ type: 'stream', id: streamId });
  await stream.open('watch', 'channel-1', { session: 's' }, { event: value => { seen.push(value); }, lost: () => undefined });
  feed({ channel: 'channel-1', event: { type: 'agent_start' } });
  await tick();
  assert.deepEqual(seen, [{ type: 'agent_start' }]);
  stream.end();
});

/** A PageStream on a fake host: `feed` sends a frame, `close` ends the body as the host would, `fail` fails the open. */
function pageStream(open?: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>) {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
  const commands: unknown[] = [];
  const api = {
    openStream: open ?? (async (signal: AbortSignal) => {
      signal.addEventListener('abort', () => { try { push.error(signal.reason); } catch { /* closed */ } });
      return body;
    }),
    streamCommand: async (_id: string, action: string, value: unknown) => { commands.push([action, value]); },
  } as unknown as PageClient;
  const ended: (string | undefined)[] = [];
  const stream = new PageStream(api, { opened: () => undefined, ended: lost => { ended.push(lost); } });
  return {
    stream, commands, ended,
    feed: (frame: unknown) => push.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)),
    close: () => push.close(),
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const listener: ChannelListener = { event: () => undefined, lost: () => undefined };

test('the stream counts its frames and heartbeats, its channels by kind, and names its id for the panel only', { timeout: 10_000 }, async () => {
  const { stream, feed, close } = pageStream();
  let view = stream.debug();
  assert.equal(view.openedAt, null);
  assert.equal(view.id, null);
  assert.ok(readPageDebug().stream === null || readPageDebug().stream?.createdAt === view.createdAt);
  feed({ type: 'stream', id: streamId });
  feed({ type: 'heartbeat' });
  feed({ type: 'heartbeat' });
  feed({ type: 'host-memory' });
  await tick();
  await stream.open('watch', 'w1', { session: 'a' }, listener);
  await stream.open('watch', 'w2', { session: 'b' }, { ...listener });
  await stream.open('shell', 't1', { cols: 80, rows: 24 }, { ...listener });
  view = stream.debug();
  assert.equal(view.id, streamId);
  assert.ok(view.openedAt !== null && view.lastFrameAt !== null && view.lastFrameAt >= view.openedAt);
  assert.equal(view.frames, 2);
  assert.equal(view.heartbeats, 2);
  assert.equal(view.watches, 2);
  assert.equal(view.terminals, 1);
  assert.equal(view.ended, false);
  assert.equal(readPageDebug().stream?.id, streamId, "the page's newest stream is the one read");
  stream.close('w2');
  assert.equal(stream.debug().watches, 1);
  // The host ends the body.
  close();
  await tick();
  await tick();
  assert.equal(stream.debug().ended, true);
  assert.equal(readPageDebug().lastEnd?.reason, 'host');
});

test("why the stream ended: the page closed it, it failed, or its time ran out", { timeout: 10_000 }, async t => {
  const closed = pageStream();
  closed.stream.end();
  await tick();
  assert.equal(readPageDebug().lastEnd?.reason, 'page');

  pageStream(async () => { throw new Error('主机请求失败（HTTP 503）：Too many open event streams.'); });
  await tick();
  await tick();
  assert.equal(readPageDebug().lastEnd?.reason, 'error');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = pageStream();
  silent.feed({ type: 'stream', id: streamId });
  await tick();
  await tick();
  t.mock.timers.tick(30_000);
  t.mock.timers.tick(stallGraceMs);
  await tick();
  await tick();
  t.mock.timers.reset();
  assert.equal(silent.stream.debug().ended, true);
  assert.equal(readPageDebug().lastEnd?.reason, 'timeout');
});

test('a stalled page keeps a stream whose heartbeat came while it stalled; a stream with none ends a grace after the watchdog', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stalled = pageStream();
    stalled.feed({ type: 'stream', id: streamId });
    await tick();
    await tick();
    // The heartbeat waits to be read while the page's due timers run first, as after a stall.
    stalled.feed({ type: 'heartbeat' });
    t.mock.timers.tick(idleTimeoutMs);
    await tick();
    await tick();
    t.mock.timers.tick(stallGraceMs);
    await tick();
    assert.equal(stalled.stream.debug().ended, false);
    assert.equal(stalled.stream.debug().heartbeats, 1);

    t.mock.timers.tick(idleTimeoutMs - stallGraceMs);
    await tick();
    assert.equal(stalled.stream.debug().ended, false, 'the grace is still running');
    t.mock.timers.tick(stallGraceMs);
    await tick();
    await tick();
    assert.equal(stalled.stream.debug().ended, true);
    assert.equal(readPageDebug().lastEnd?.reason, 'timeout');
  } finally { t.mock.timers.reset(); }
});

test("the login's streams: the newest stream's first frame counts them, until that stream ends; a host without the count says nothing", { timeout: 10_000 }, async () => {
  const heard: (number | null)[] = [];
  const stop = onLoginStreams(() => { heard.push(loginStreams()); });
  const first = pageStream();
  assert.equal(loginStreams(), null, 'nothing before the first frame');
  first.feed({ type: 'stream', id: streamId, mine: 5 });
  await tick();
  assert.equal(loginStreams(), 5);
  // A later stream of the page (after a drop) counts again; the old one ending changes nothing then.
  const second = pageStream();
  second.feed({ type: 'stream', id: streamId, mine: 2 });
  await tick();
  assert.equal(loginStreams(), 2);
  first.close();
  await tick();
  await tick();
  assert.equal(loginStreams(), 2);
  second.stream.end();
  assert.equal(loginStreams(), null);
  // A host without the count (dev.30), or a value that is no count: nothing.
  for (const mine of [undefined, 0, -1, 2.5, '5']) {
    const older = pageStream();
    older.feed({ type: 'stream', id: streamId, ...(mine !== undefined && { mine }) });
    await tick();
    assert.equal(loginStreams(), null, String(mine));
    older.stream.end();
  }
  stop();
  const ended = pageStream();
  ended.feed({ type: 'stream', id: streamId, mine: 6 });
  await tick();
  ended.stream.end();
  assert.deepEqual(heard, [5, 2, null]);
});

test('a Workstation not connected says nothing; once made it is the one read', { timeout: 5_000 }, () => {
  const workstation = new Workstation(() => { throw new Error('no host'); }, () => undefined);
  assert.equal(workstation.debug(), undefined);
  assert.equal(readPageDebug().workstation, null);
  workstation.close();
});
