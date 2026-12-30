// carries: packages/ui/src/kit/request-links.ts, apps/desktop/src/renderer/connection-bar-state.ts, packages/ui/src/kit/browser/page-stream.ts, packages/ui/src/kit/page-debug.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionStatus } from '@polyforge/ui/kit/browser';
import { probeMs, probeTimeoutMs, RequestLinks } from '@polyforge/ui/kit/browser';
import { hiddenBar, nextBar, requestShowAfterMs, showAfterMs } from '../src/renderer/connection-bar-state.ts';
import { idleTimeoutMs, openTimeoutMs, PageStream, stallGraceMs, wakeStaleMs } from '@polyforge/ui/kit/browser';
import { noteConnection, readPageDebug } from '@polyforge/ui/kit/browser';
import type { PageClient } from '@polyforge/ui/kit/requests';

function manualTimers() {
  const due: { run: () => void; ms: number }[] = [];
  return {
    due,
    timers: { set: (run: () => void, ms: number) => { const timer = { run, ms }; due.push(timer); return timer; },
      clear: (timer: unknown) => { const at = due.indexOf(timer as never); if (at >= 0) due.splice(at, 1); } },
    run() { const next = due.shift(); next?.run(); return next?.ms; },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('an answer to any short request brings every request link up', { timeout: 5_000 }, () => {
  const store = new ConnectionStatus(() => 1);
  const { timers } = manualTimers();
  const links = new RequestLinks(retry => store.link('request', retry), timers);
  const transport = links.reporter(async () => false);
  const pages = links.reporter(async () => false);
  transport.down('signal timed out');
  pages.down('Failed to fetch');
  assert.equal(store.snapshot().down, true);
  links.answered();
  assert.equal(store.snapshot().down, false, 'the host answered one of them: it is there for both');
  pages.down('Failed to fetch');
  pages.dispose();
  assert.equal(store.snapshot().down, false, 'a reporter gone no longer counts');
});

test('while down the host is asked after 1, 2, then every 2 s from each probe\'s start; an answer stops it, a retry asks at once', { timeout: 5_000 }, async () => {
  const store = new ConnectionStatus(() => 1);
  const clock = manualTimers();
  let answer = false;
  let probes = 0;
  const links = new RequestLinks(retry => store.link('request', retry), clock.timers);
  links.reporter(() => { probes++; return answer ? Promise.resolve(true) : new Promise<boolean>(() => undefined); }).down('x');
  const waits: (number | undefined)[] = [];
  for (let i = 0; i < 5; i++) {
    waits.push(clock.run());
    await tick();
  }
  assert.deepEqual(waits, [probeMs[0], probeMs[1], probeMs[2], probeMs[2], probeMs[2]]);
  assert.equal(probes, 5, 'none waited for the one before it to settle');
  store.retry();
  await tick();
  assert.equal(probes, 6, 'the retry asks now');
  answer = true;
  store.retry();
  await tick();
  assert.equal(store.snapshot().down, false);
  assert.equal(clock.due.length, 0, 'nothing more is asked once it answered');
});

test('a probe gives up by the time the next one starts: at most one is in flight (HTTP/1.1 has six connections a host)', { timeout: 5_000 }, () => {
  assert.equal(probeTimeoutMs, 2_000);
  assert.ok(probeTimeoutMs <= Math.min(...probeMs.slice(1)));
});

test('the bar waits 5 s while only short requests are down, 2 s once anything else is', { timeout: 5_000 }, () => {
  const since = 1_000;
  const requests = nextBar(hiddenBar, { down: true, since, sources: ['request'] }, since + showAfterMs);
  assert.equal(requests.state.phase, 'hidden');
  assert.equal(requests.wake, since + requestShowAfterMs);
  assert.equal(nextBar(hiddenBar, { down: true, since, sources: ['request'] }, since + requestShowAfterMs).state.phase, 'down');
  assert.equal(nextBar(hiddenBar, { down: true, since, sources: ['request', 'stream'] }, since + showAfterMs).state.phase, 'down');
  assert.equal(nextBar(hiddenBar, { down: true, since, sources: ['session'] }, since + showAfterMs).state.phase, 'down');
});

function openStream() {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
  const api = {
    openStream: async (signal: AbortSignal) => {
      signal.addEventListener('abort', () => { try { push.error(signal.reason); } catch {} });
      return body;
    },
    streamCommand: async () => undefined,
  } as unknown as PageClient;
  const ended: (string | undefined)[] = [];
  const stream = new PageStream(api, { opened: () => undefined, ended: lost => { ended.push(lost); } });
  const feed = (frame: object) => push.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
  feed({ type: 'stream', id: 'page-1' });
  return { stream, ended, feed };
}

const neverOpens = {
  openStream: (signal: AbortSignal) => new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }),
  streamCommand: async () => undefined,
} as unknown as PageClient;

test('coming back, a stream quiet for longer than one missed heartbeat ends as timed out; a lively one stays', { timeout: 5_000 }, async () => {
  assert.equal(wakeStaleMs, 3_000);
  const quiet = openStream();
  await tick();
  const watch = quiet.stream.open('watch', 'w1', { session: 'a' }, { event: () => undefined, lost: () => undefined });
  await watch;
  const opened = quiet.stream.debug().lastFrameAt!;
  quiet.stream.expireIfQuiet(opened + wakeStaleMs);
  await tick();
  assert.deepEqual(quiet.ended, [], 'not quiet for long enough');
  quiet.stream.expireIfQuiet(opened + wakeStaleMs + 1);
  await tick();
  await tick();
  assert.deepEqual(quiet.ended, ['等待主机事件超时。']);
  assert.equal(readPageDebug().streamEnds.timeout >= 1, true);
});

test('a stream still opening from the outage (no first frame for longer than one missed heartbeat) is replaced too', { timeout: 5_000 }, async () => {
  const ended: (string | undefined)[] = [];
  const stream = new PageStream(neverOpens, { opened: () => undefined, ended: lost => { ended.push(lost); } });
  const watch = stream.open('watch', 'w1', { session: 'a' }, { event: () => undefined, lost: () => undefined }).catch(() => undefined);
  const started = stream.debug().createdAt;
  stream.expireIfQuiet(started + wakeStaleMs);
  await tick();
  assert.equal(stream.debug().ended, false);
  stream.expireIfQuiet(started + wakeStaleMs + 1);
  await watch;
  await tick();
  assert.equal(stream.debug().ended, true);
  assert.deepEqual(ended, ['等待主机事件超时。']);
});

test('coming back within one missed heartbeat, a stream is given three heartbeats from its last frame; a frame gives it its usual time back, and one still opening keeps its own', { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const pass = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 3; i++) await tick();
  };
  const silent = openStream(), lively = openStream();
  const opening = new PageStream(neverOpens, { opened: () => undefined, ended: () => undefined });
  const ended = () => [silent.stream, lively.stream, opening].map(stream => stream.debug().ended);
  await pass(0);
  await pass(1_000);
  for (const stream of [silent.stream, lively.stream, opening]) stream.expireIfQuiet(Date.now());
  await pass(1_000);
  for (const stream of [silent.stream, lively.stream, opening]) stream.expireIfQuiet(Date.now());
  await pass(3_000);
  lively.feed({ type: 'heartbeat' });
  await pass(900);
  assert.deepEqual(ended(), [false, false, false]);
  await pass(100);
  await pass(stallGraceMs);
  assert.deepEqual(ended(), [true, false, false]);
  await pass(openTimeoutMs - 6_100);
  assert.deepEqual(ended(), [true, false, false], 'a slow handshake is let through');
  await pass(50);
  await pass(stallGraceMs);
  assert.deepEqual(ended(), [true, false, true]);
  await pass(idleTimeoutMs + 5_000 - openTimeoutMs - 100);
  assert.deepEqual(ended(), [true, false, true]);
  await pass(1_100);
  await pass(stallGraceMs);
  assert.deepEqual(ended(), [true, true, true]);
});

test('the 调试 log keeps each outage: when, how long, and every link down in it', { timeout: 5_000 }, () => {
  const before = readPageDebug().outages.length;
  noteConnection(true, ['request'], 10_000);
  noteConnection(true, ['request', 'stream'], 12_000);
  noteConnection(false, [], 25_000);
  const last = readPageDebug().outages.at(-1)!;
  assert.deepEqual(last, { at: 10_000, ms: 15_000, sources: ['request', 'stream'] });
  assert.equal(readPageDebug().outages.length, Math.min(20, before + 1));
});
