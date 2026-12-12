// carries: apps/desktop/src/shared/request-links.ts, apps/desktop/src/renderer/connection-bar-state.ts, apps/desktop/src/shared/page-stream.ts, apps/desktop/src/shared/page-debug.ts
// A mobile link drops and comes back often: the page's short requests share one way back (an answer to any of them
// clears them all), the bar waits longer while only short requests stall, a quiet stream ends when the page comes
// back, and the 调试 copy keeps a log of the outages.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionStatus } from '../src/shared/connection-status.ts';
import { probeMs, probeTimeoutMs, RequestLinks } from '../src/shared/request-links.ts';
import { hiddenBar, nextBar, requestShowAfterMs, showAfterMs } from '../src/renderer/connection-bar-state.ts';
import { PageStream, wakeStaleMs } from '../src/shared/page-stream.ts';
import { noteConnection, readPageDebug } from '../src/shared/page-debug.ts';
import type { PiWeb } from '../src/shared/pi-web.ts';

/** Timers the test runs by hand: `run()` fires the earliest one. */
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

test('while down the host is asked after 1, 2, then every 2 s from each probe\'s start; an answer stops it, 立即重试 asks at once', { timeout: 5_000 }, async () => {
  const store = new ConnectionStatus(() => 1);
  const clock = manualTimers();
  let answer = false;
  let probes = 0;
  // Probes that never settle (sent into an outage): the next is asked anyway.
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

test('coming back, a stream quiet for longer than one missed heartbeat ends as timed out; a lively one stays', { timeout: 5_000 }, async () => {
  const make = () => {
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    const api = {
      openStream: async (signal: AbortSignal) => {
        signal.addEventListener('abort', () => { try { push.error(signal.reason); } catch { /* closed */ } });
        return body;
      },
      streamCommand: async () => undefined,
    } as unknown as PiWeb;
    const ended: (string | undefined)[] = [];
    const stream = new PageStream(api, { opened: () => undefined, ended: lost => { ended.push(lost); } });
    push.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'stream', id: 'page-1' })}\n\n`));
    return { stream, ended };
  };
  const quiet = make();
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
  const api = {
    openStream: (signal: AbortSignal) => new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    streamCommand: async () => undefined,
  } as unknown as PiWeb;
  const ended: (string | undefined)[] = [];
  const stream = new PageStream(api, { opened: () => undefined, ended: lost => { ended.push(lost); } });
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

test('the 调试 log keeps each outage: when, how long, and every link down in it', { timeout: 5_000 }, () => {
  const before = readPageDebug().outages.length;
  noteConnection(true, ['request'], 10_000);
  noteConnection(true, ['request', 'stream'], 12_000);
  noteConnection(false, [], 25_000);
  const last = readPageDebug().outages.at(-1)!;
  assert.deepEqual(last, { at: 10_000, ms: 15_000, sources: ['request', 'stream'] });
  assert.equal(readPageDebug().outages.length, Math.min(20, before + 1));
});
