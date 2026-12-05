import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionStatus } from '../src/shared/connection-status.ts';
import { barCopy, hiddenBar, nextBar, poolHint, protocolOf, restoredMs, showAfterMs } from '../src/renderer/connection-bar-state.ts';
import type { BarState } from '../src/renderer/connection-bar-state.ts';

// The page's one connection state (CONN-BAR interface.md): every link that talks to the host reports down / up, the
// top bar shows the union.

test('the page is down while any link is down, since the first of them went', () => {
  let now = 1_000;
  const status = new ConnectionStatus(() => now);
  const session = status.link('session');
  const terminal = status.link('terminal');
  assert.deepEqual(status.snapshot(), { down: false, since: 0, sources: [], pending: 0, detail: '' });
  session.down('主机无响应');
  now = 1_500;
  terminal.down();
  assert.deepEqual(status.snapshot(), { down: true, since: 1_000, sources: ['session', 'terminal'], pending: 0, detail: '主机无响应' });
  session.up();
  assert.equal(status.snapshot().down, true, 'the terminal is still down');
  assert.equal(status.snapshot().since, 1_000, 'the outage goes on from its first link');
  terminal.dispose();
  assert.deepEqual(status.snapshot(), { down: false, since: 0, sources: [], pending: 0, detail: '' });
  now = 9_000;
  terminal.down();
  assert.equal(status.snapshot().down, false, 'a disposed link reports nothing any more');
  session.down();
  assert.equal(status.snapshot().since, 9_000, 'a new outage starts its own clock');
});

test('reports are idempotent and the snapshot only changes with the state', () => {
  const status = new ConnectionStatus(() => 5);
  let calls = 0;
  status.subscribe(() => calls++);
  const link = status.link('stream');
  const before = status.snapshot();
  link.up();
  assert.equal(status.snapshot(), before, 'up on an up link changes nothing');
  assert.equal(calls, 0);
  link.down();
  const down = status.snapshot();
  link.down();
  assert.equal(status.snapshot(), down, 'down twice is one outage');
  assert.equal(calls, 1);
  status.setPending(2);
  assert.equal(status.snapshot().pending, 2);
  status.setPending(2);
  assert.equal(calls, 2);
});

test('「立即重试」 runs the retry of each link that is down, once, and a failing retry stops no other', () => {
  const status = new ConnectionStatus(() => 0);
  const ran: string[] = [];
  const session = status.link('session', () => { ran.push('session'); throw new Error('boom'); });
  status.link('terminal', () => ran.push('terminal'));
  const shell = status.link('shell', () => ran.push('shell'));
  session.down();
  shell.down();
  status.retry();
  assert.deepEqual(ran, ['session', 'shell'], 'an up link is not retried');
  shell.dispose();
  ran.length = 0;
  status.retry();
  assert.deepEqual(ran, ['session']);
});

test('a subscriber that unsubscribes hears nothing more', () => {
  const status = new ConnectionStatus(() => 0);
  let calls = 0;
  const off = status.subscribe(() => calls++);
  const link = status.link('request');
  link.down();
  off();
  link.up();
  assert.equal(calls, 1);
});

/** Walks the bar through `steps` ([now, down, since]) and returns each phase. */
function walk(steps: [number, boolean, number][]) {
  let bar: BarState = hiddenBar;
  return steps.map(([now, down, since]) => {
    const next = nextBar(bar, { down, since }, now);
    bar = next.state;
    return [bar.phase, next.wake] as const;
  });
}

test('the bar: a drop that recovers within 3 s shows nothing', () => {
  assert.equal(showAfterMs, 3_000);
  assert.deepEqual(walk([[1_000, true, 1_000], [2_900, true, 1_000], [3_500, false, 0], [9_000, false, 0]]),
    [['hidden', 4_000], ['hidden', 4_000], ['hidden', undefined], ['hidden', undefined]]);
});

test('the bar: a long drop shows 「网络断开」 at 3 s, then 「已重新连接」 for a moment once it is back', () => {
  assert.equal(restoredMs, 2_000);
  assert.deepEqual(walk([[1_000, true, 1_000], [4_000, true, 1_000], [10_000, true, 1_000], [12_000, false, 0], [13_000, false, 0],
    [14_000, false, 0]]),
  [['hidden', 4_000], ['down', undefined], ['down', undefined], ['restored', 14_000], ['restored', 14_000], ['hidden', undefined]]);
});

test('the bar: a new drop while 「已重新连接」 shows hides it and waits its own 3 s', () => {
  assert.deepEqual(walk([[0, true, 0], [3_000, true, 0], [5_000, false, 0], [5_500, true, 5_500], [8_500, true, 5_500]]),
    [['hidden', 3_000], ['down', undefined], ['restored', 7_000], ['hidden', 8_500], ['down', undefined]]);
});

test('the bar copy: one sentence, the retry and the messages waiting to go', () => {
  assert.deepEqual(barCopy('down', 0), { text: '网络断开，正在重连…', retry: '立即重试', pending: '' });
  assert.deepEqual(barCopy('down', 3), { text: '网络断开，正在重连…', retry: '立即重试', pending: '3 条消息待发送' });
  assert.deepEqual(barCopy('restored', 3), { text: '已重新连接', retry: '', pending: '' });
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) {
    assert.ok(!JSON.stringify([barCopy('down', 1), barCopy('restored', 0)]).includes(word), word);
  }
});

test("the protocol: the navigation's, else HTTP/1.1 for a plain http page", { timeout: 5_000 }, () => {
  assert.equal(protocolOf('h2', 'https:'), 'h2');
  assert.equal(protocolOf('', 'http:'), 'http/1.1');
  assert.equal(protocolOf(undefined, 'https:'), null);
});

test("the HTTP/1.1 hint: five of this login's streams or more, on HTTP/1.1 only; four stay quiet", { timeout: 5_000 }, () => {
  assert.equal(poolHint('http/1.1', 5), '本浏览器已开 5 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口');
  assert.equal(poolHint('http/1.1', 7), '本浏览器已开 7 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口');
  assert.equal(poolHint('http/1.1', 4), null);
  assert.equal(poolHint('h2', 9), null);
  assert.equal(poolHint('h3', 9), null);
  // The protocol unknown (an https page without a navigation entry), or no count (an older host, no stream now).
  assert.equal(poolHint(null, 9), null);
  assert.equal(poolHint('http/1.1', null), null);
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.ok(!poolHint('http/1.1', 5)!.includes(word), word);
});
