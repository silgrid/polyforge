import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createConnection } from '../src/connection.js';
import { isSessionId, readSse, workstationOrigin } from '../src/pi-web.js';
import { bindAppState, originPreference } from '../src/platform.js';

test('platform preferences store only the canonical HTTPS origin and can forget it', async () => {
  const values = new Map();
  const preference = originPreference({
    async get({ key }) { return { value: values.get(key) }; },
    async set({ key, value }) { values.set(key, value); },
    async remove({ key }) { values.delete(key); },
  });
  assert.equal(await preference.get(), '');
  await preference.set(' HTTPS://WORKSTATION.LOCAL:8443/ ');
  assert.deepEqual([...values], [['workstation.httpsOrigin', 'https://workstation.local:8443']]);
  assert.equal(await preference.get(), 'https://workstation.local:8443');
  for (const address of ['http://workstation.local', 'https://user:password@workstation.local',
    'https://workstation.local/api/..', 'https://workstation.local?', 'https://workstation.local/#', 'https://host\\path']) {
    assert.throws(() => preference.set(address), /HTTPS origin/);
  }
  assert.equal(workstationOrigin('https://[::1]:8443/'), 'https://[::1]:8443');
  await preference.clear();
  assert.equal(values.size, 0);
});

test('Pi Web SSE handles split UTF-8, CRLF and multiline frames', () => {
  const events = [];
  const decode = readSse((event) => events.push(event));
  const wire = new TextEncoder().encode(': hello\r\n\r\ndata: invalid\n\ndata: {"type":"connected",\r\ndata: "label":"会话"}\r\n\r\ndata: {"type":"heartbeat"}\n\n');
  for (const byte of wire) decode(Uint8Array.of(byte));
  assert.deepEqual(events, [{ type: 'connected', label: '会话' }, { type: 'heartbeat' }]);
  for (const id of ['.', '..', 'session\n', 'a/b', 'a%2Fb']) assert.equal(isSessionId(id), false);
  assert.equal(isSessionId('claude-15'), true);
});

test('a delayed response from a paused attempt cannot replace the foreground snapshot', async () => {
  let listCalls = 0;
  let finishOldList;
  let oldSignal;
  const connection = createConnection({
    open() {}, close() {},
    async auth() { return { enabled: true, authenticated: true }; },
    async sessions(signal) {
      if (++listCalls === 1) {
        oldSignal = signal;
        return new Promise((resolve) => { finishOldList = resolve; });
      }
      return { version: 2, sessions: [{ id: 'new' }] };
    },
  });
  connection.connect('https://workstation.local');
  await nextTurn();
  connection.setActive(false);
  assert.equal(oldSignal.aborted, true);
  connection.setActive(true);
  await nextTurn();
  assert.equal(connection.snapshot().version, 2);
  finishOldList({ version: 1, sessions: [{ id: 'old' }] });
  await nextTurn();
  assert.deepEqual(connection.snapshot().sessions, [{ id: 'new' }]);
  await connection.disconnect();
});

test('a real App event takes precedence over a stale getState response', async () => {
  let report;
  let removed = false;
  const states = [];
  const unbind = await bindAppState({ setActive(value) { states.push(value); } }, {
    async addListener(name, listener) {
      assert.equal(name, 'appStateChange');
      report = listener;
      return { async remove() { removed = true; } };
    },
    async getState() {
      report({ isActive: false });
      return { isActive: true };
    },
  });
  assert.deepEqual(states, [false]);
  report({ isActive: true });
  assert.deepEqual(states, [false, true]);
  await unbind();
  assert.equal(removed, true);
});

test('lease stops in the background and restarts only after reconnect is ready', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const calls = [];
  const watches = [];
  const connection = createConnection({
    open() {}, close() {},
    async auth() {
      calls.push('auth');
      return { enabled: true, authenticated: true };
    },
    async sessions() {
      calls.push('list');
      return { version: 1, sessions: [{ id: 'selected' }] };
    },
    events(id, signal, receive) {
      calls.push('events');
      return new Promise((finish) => {
        signal.addEventListener('abort', finish, { once: true });
        watches.push({ signal, finish, connected: () => receive({ type: 'connected', sessionId: id }) });
      });
    },
    async renewLease(id, signal) {
      assert.equal(id, 'selected');
      assert.equal(signal, watches.at(-1).signal);
      assert.equal(signal.aborted, false);
      calls.push('lease');
    },
  }, { leaseMs: 30, retryMs: [10] });
  t.after(() => connection.disconnect());

  connection.connect('https://workstation.local');
  await nextTurn();
  connection.select('selected');
  await nextTurn();
  t.mock.timers.tick(30);
  assert.deepEqual(calls.splice(0), ['auth', 'list', 'auth', 'list', 'events']);
  watches[0].connected();
  await nextTurn();
  t.mock.timers.tick(30);
  await nextTurn();
  assert.deepEqual(calls.splice(0), ['lease', 'lease']);

  connection.setActive(false);
  assert.equal(watches[0].signal.aborted, true);
  t.mock.timers.tick(90);
  await nextTurn();
  assert.deepEqual(calls, []);
  connection.setActive(true);
  await nextTurn();
  assert.deepEqual(calls.splice(0), ['auth', 'list', 'events']);
  watches[1].connected();
  await nextTurn();
  assert.deepEqual(calls.splice(0), ['lease']);

  watches[1].finish();
  await nextTurn();
  assert.equal(connection.snapshot().phase, 'retrying');
  t.mock.timers.tick(10);
  await nextTurn();
  assert.deepEqual(calls.splice(0), ['auth', 'list', 'events']);
  watches[2].connected();
  await nextTurn();
  assert.deepEqual(calls.splice(0), ['lease']);

  connection.cancelSubscription();
  t.mock.timers.tick(90);
  await nextTurn();
  assert.equal(watches[2].signal.aborted, true);
  assert.deepEqual(calls, ['auth', 'list']);
});
