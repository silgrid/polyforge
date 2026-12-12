// carries: packages/host/src/debug-snapshot.ts apps/workstation/service/event-stream.ts apps/workstation/service/host.ts apps/workstation/service/workspace-shell.ts apps/workstation/service/station.ts packages/contract/src/debug.ts
// The 调试 panel's snapshot (GET /api/workstation/debug, README「调试快照」): who may read it, what it says, and that
// reading it changes nothing — no session host made, no adapter or pf called (of a runtime only its in-memory options()),
// no file written, no frame sent, no timer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { debugSessionRowsMax } from '../../contract/src/index.ts';
import type { DebugSessionRow, DebugSnapshot } from '../../contract/src/index.ts';
import { sse } from '../../contract/src/wire/client/wire.ts';
import type { Adapter, Runtime } from '../../../apps/workstation/service/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { debugSnapshot } from '../src/debug-snapshot.ts';
import type { DebugSources } from '../src/debug-snapshot.ts';
import { createEventStreams } from '../../../apps/workstation/service/event-stream.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { offlinePf } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import { WorkspaceShell } from '../../../apps/workstation/service/workspace-shell.ts';

type Frame = { type?: string; id?: string; channel?: string; event?: Record<string, unknown> };
const password = 'debug-snapshot-fixture';
const canary = 'CANARY-7f3a';

/** Every call the service makes into an adapter, its runtimes and its pf, by name. */
function counted<T extends object>(target: T, calls: Map<string, number>, prefix: string): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value: unknown = Reflect.get(object, key, receiver);
      if (typeof value !== 'function' || typeof key !== 'string') return value;
      return (...args: unknown[]) => {
        calls.set(`${prefix}.${key}`, (calls.get(`${prefix}.${key}`) ?? 0) + 1);
        return (value as (...items: unknown[]) => unknown).apply(object, args);
      };
    },
  });
}

// The turns held by a prompt `hold …`, by session: the test speaks for their runtime.
const held = new Map<string, (event: Record<string, unknown>) => void>();
// While set, a runtime's start waits for it.
let startGate: Promise<void> | undefined;

function adapterOf(calls: Map<string, number>): Adapter {
  return counted<Adapter>({
    available: async () => true,
    catalog: async () => null,
    async start(input) {
      await startGate;
      const runtime: Runtime = {
        options: () => ({}),
        commands: async () => [],
        async prompt(text: string) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          input.onEvent({ type: 'message_start', message: { role: 'assistant', content: [], provider: canary, model: canary, timestamp: 1 } });
          if (text.startsWith('hold')) { held.set(input.id, event => input.onEvent(event)); return; }
          // The kernel's OOM killer, as the adapters word it.
          if (text === 'die') { input.onExit(new Error('pi exited (SIGKILL)')); return; }
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() { /* no dialogs */ },
        close() { held.delete(input.id); },
      };
      return counted(runtime, calls, 'runtime');
    },
  }, calls, 'adapter');
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'debug-snapshot-test-'));
  // The workstation root carries the canary: every session's cwd is under it.
  const workspace = join(root, `${canary}-workspace`);
  await mkdir(workspace);
  const state = join(root, 'state');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const calls = new Map<string, number>();
  config.pfCalls = counted<Pf>(offlinePf(), calls, 'pf');
  const adapter = adapterOf(calls);
  const station = createStation(config, { pi: adapter, claude: adapter });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  const streams: AbortController[] = [];
  t.after(async () => {
    for (const controller of streams) controller.abort();
    await station.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, cookie = '') => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...(cookie && { cookie }) }, body: JSON.stringify(body) });
  const get = (path: string, cookie = '', headers: Record<string, string> = {}) =>
    fetch(origin + path, { headers: { ...(cookie && { cookie }), ...headers } });
  async function login() {
    const response = await post('/api/web-auth', { password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  async function session(cookie: string) {
    const response = await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: workspace }, cookie);
    assert.equal(response.status, 200);
    return ((await response.json()) as { sessionId: string }).sessionId;
  }
  const prompt = async (cookie: string, id: string, message: string) => {
    assert.equal((await post(`/api/agent/${id}`, { type: 'prompt', message }, cookie)).status, 200);
  };
  /** One page's stream: its id and its frames, heartbeats skipped. */
  async function page(cookie: string) {
    const controller = new AbortController();
    streams.push(controller);
    const response = await fetch(`${origin}/api/stream`, { headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    const frames = sse(response.body!);
    const next = async (): Promise<Frame | undefined> => {
      const item = await frames.next().catch(() => ({ done: true as const, value: undefined }));
      if (item.done) return;
      const frame = item.value as Frame;
      return frame.type === 'heartbeat' ? next() : frame;
    };
    const first = await next();
    assert.equal(first?.type, 'stream');
    const id = first.id!;
    async function watch(session: string) {
      assert.equal((await post(`/api/stream/${id}/watch`, { channel: crypto.randomUUID(), session }, cookie)).status, 200);
      for (let frame; (frame = await next());) if (frame.event?.type === 'connected') return;
      assert.fail('The stream ended before the watch connected.');
    }
    return { id, next, watch, close: () => controller.abort() };
  }
  async function snapshot(cookie: string, query = '') {
    const response = await get(`/api/workstation/debug${query}`, cookie);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    return { text, value: JSON.parse(text) as DebugSnapshot };
  }
  return { origin, root, state, workspace, calls, post, get, login, session, prompt, page, snapshot };
}

/** Every entry under `dir`: a file's size, mtime and sha256, a directory's entries and mtime. */
async function tree(dir: string, into = new Map<string, string>()): Promise<Map<string, string>> {
  const info = await stat(dir);
  const entries = await readdir(dir, { withFileTypes: true });
  into.set(dir, `dir ${info.mtimeMs} ${entries.map(entry => entry.name).sort().join('|')}`);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await tree(path, into);
    else {
      const file = await stat(path);
      into.set(path, `file ${file.size} ${file.mtimeMs} ${createHash('sha256').update(await readFile(path)).digest('hex')}`);
    }
  }
  return into;
}

test('reading the snapshot 20 times changes nothing: no host made, no adapter or pf call, of a runtime only options(), no file, no frame, no timer', { timeout: 60_000 }, async t => {
  const { state, calls, login, session, prompt, page, snapshot } = await fixture(t);
  const cookie = await login();
  const used = await session(cookie);
  const unused = await session(cookie);
  await prompt(cookie, used, 'hello');
  const mine = await page(cookie);
  await mine.watch(used);
  const other = await page(cookie);
  // The prompt's settle and the watch's catch-up land before the files are read.
  await delay(200);

  const before = await tree(state);
  const auth = await readFile(join(state, 'auth-sessions.json'));
  const first = (await snapshot(cookie, `?stream=${mine.id}`)).value;
  calls.clear();
  // Every timer the service's own code would start while answering (Node's and fetch's own are not the service's).
  const started: string[] = [];
  const originals = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
  for (const name of ['setTimeout', 'setInterval'] as const) {
    t.mock.method(globalThis, name, function (this: unknown, ...args: unknown[]) {
      if (/apps\/workstation\/service\/(?!test\/)/.test((new Error().stack ?? '').split('\n').slice(2).join('\n'))) started.push(name);
      return (originals[name] as (...items: unknown[]) => unknown).apply(this, args);
    });
  }
  const answers: DebugSnapshot[] = [];
  try {
    for (let i = 0; i < 20; i++) answers.push((await snapshot(cookie, `?stream=${mine.id}`)).value);
  } finally { t.mock.restoreAll(); }

  // The runtime's options() is its in-memory report (the row's runtimeBusy), one per read.
  assert.deepEqual(Object.fromEntries(calls), { 'runtime.options': 20 }, 'no adapter or pf call, of the runtime only options()');
  assert.deepEqual(started, [], 'no timer started by the service');
  for (const answer of answers) {
    // Only the used session has a host; reading never makes one for the unused one.
    assert.deepEqual(answer.sessions.rows.map(row => row.id), [used]);
    assert.equal(answer.sessions.omitted, 0);
    assert.ok(!answer.sessions.rows.some(row => row.id === unused));
    assert.deepEqual(answer.sessions.rows[0].journal, first.sessions.rows[0].journal);
    assert.equal(answer.streams.total, 2);
  }
  assert.deepEqual(await tree(state), before, 'the state directory is as it was');
  assert.deepEqual(await readFile(join(state, 'auth-sessions.json')), auth);
  // Neither stream got a frame meanwhile (heartbeats aside).
  for (const stream of [mine, other]) {
    const frame = await Promise.race([stream.next(), delay(300).then(() => 'none' as const)]);
    assert.equal(frame, 'none');
  }
});

test('only the host login reads it, with GET and at most a stream identifier, from its own origin', { timeout: 30_000 }, async t => {
  const { origin, get, login, post } = await fixture(t);
  assert.equal((await get('/api/workstation/debug')).status, 401);
  const cookie = await login();
  assert.equal((await post('/api/workstation/debug', {}, cookie)).status, 405);
  for (const query of ['?stream=xyz', '?stream=', '?foo=1', `?stream=${crypto.randomUUID()}&stream=${crypto.randomUUID()}`,
    `?stream=${crypto.randomUUID()}&x=1`]) {
    assert.equal((await get(`/api/workstation/debug${query}`, cookie)).status, 400, query);
  }
  assert.equal((await get('/api/workstation/debug', cookie, { origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await get('/api/workstation/debug', cookie, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get('/api/workstation/debug', cookie, { origin, 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await get(`/api/workstation/debug?stream=${crypto.randomUUID()}`, cookie)).status, 200);
});

test("the login's own streams, the page's marked self; another login's only counted; no stream id or token sent", { timeout: 30_000 }, async t => {
  const { login, session, page, snapshot } = await fixture(t);
  const cookie = await login();
  const otherCookie = await login();
  const id = await session(cookie);
  const first = await page(cookie);
  await first.watch(id);
  const second = await page(cookie);
  const foreign = await page(otherCookie);

  const { text, value } = await snapshot(cookie, `?stream=${second.id}`);
  assert.equal(value.version, 2);
  assert.equal(value.streams.total, 3);
  assert.equal(value.streams.others, 1);
  assert.equal(value.streams.max, 64);
  assert.equal(value.streams.heartbeatMs, 2_000);
  assert.equal(value.streams.maxQueuedBytes, 4 * 1024 * 1024);
  assert.ok(value.streams.opened >= 3);
  assert.equal(value.streams.refused, 0);
  assert.equal(value.streams.cut, 0);
  assert.equal(value.streams.mine.length, 2);
  assert.deepEqual(value.streams.mine.map(stream => stream.self), [false, true]);
  assert.deepEqual(value.streams.mine.map(stream => [stream.watches, stream.terminals]), [[1, 0], [0, 0]]);
  for (const stream of value.streams.mine) {
    assert.ok(stream.openedAt <= value.now && stream.lastWriteAt >= stream.openedAt);
    assert.equal(typeof stream.queuedBytes, 'number');
  }
  assert.deepEqual(value.terminals, { running: 0, detached: 0, max: 8 });
  assert.equal(value.service.maintenance, false);
  assert.ok(value.service.startedAt <= value.now);
  for (const secret of [first.id, second.id, foreign.id, cookie.split('=')[1], otherCookie.split('=')[1]]) {
    assert.ok(!text.includes(secret), 'no stream id or login token in the answer');
  }
  // Another login's stream named: nothing is self.
  const named = (await snapshot(cookie, `?stream=${foreign.id}`)).value;
  assert.deepEqual(named.streams.mine.map(stream => stream.self), [false, false]);
  // A closed stream leaves the list.
  first.close();
  await delay(100);
  assert.equal((await snapshot(cookie)).value.streams.mine.length, 1);
});

test('maintenance reads as such while its lease holds, and reading keeps the lease', { timeout: 30_000 }, async t => {
  const { origin, login, snapshot } = await fixture(t);
  const cookie = await login();
  const lease = (action: string) => fetch(`${origin}/api/workstation/maintenance`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie }, body: JSON.stringify({ action }) });
  assert.equal((await lease('enter')).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await snapshot(cookie)).value.service.maintenance, true);
  // Still held: a write is refused.
  const write = await fetch(`${origin}/api/client-state`, { method: 'PATCH',
    headers: { 'content-type': 'application/json', origin, cookie }, body: JSON.stringify({ theme: 'dark' }) });
  assert.equal(write.status, 409);
  assert.equal((await lease('leave')).status, 200);
  assert.equal((await snapshot(cookie)).value.service.maintenance, false);
});

test('a session row says where its runtime and turn stand, by state, from the host\'s own fields only', { timeout: 30_000 }, async t => {
  const { login, session, prompt, page, snapshot } = await fixture(t);
  const cookie = await login();
  const id = await session(cookie);
  const rowOf = async (query = '') => {
    const { text, value } = await snapshot(cookie, query);
    assert.ok(!text.includes(canary), 'no title, message, cwd or model in the answer');
    return value.sessions.rows.find(item => item.id === id);
  };
  assert.equal(await rowOf(), undefined, 'a session never used has no row');

  // Its runtime starting: the prompt waits.
  const gate = Promise.withResolvers<void>();
  startGate = gate.promise;
  t.after(() => { startGate = undefined; gate.resolve(); });
  await prompt(cookie, id, `hold ${canary}`);
  let current = (await rowOf())!;
  assert.equal(current.harness, 'pi');
  assert.equal(current.kind, 'chat');
  assert.equal(current.runtime, 'starting');
  assert.equal(current.starts, 1);
  assert.equal(current.turn, 'waiting');
  assert.ok(current.runtimeSince !== null && current.turnSince !== null);
  assert.equal(current.busy.dispatching, true);
  assert.deepEqual([current.locked, current.runtimeBusy], [true, false]);
  assert.equal(current.lastExit, null);

  // Started: the turn runs and streams; a watch counts.
  gate.resolve();
  startGate = undefined;
  await delay(100);
  const stream = await page(cookie);
  await stream.watch(id);
  current = (await rowOf(`?stream=${stream.id}`))!;
  assert.equal(current.runtime, 'ready');
  assert.equal(current.turn, 'running');
  assert.equal(current.abortRequested, false);
  assert.equal(current.watchers, 1);
  assert.equal(current.busy.dispatching, false);
  assert.equal(current.lastEvent?.type, 'message_start');
  assert.ok(current.journal.head >= 3 && current.journal.kept === current.journal.head && current.journal.bytes > 0);

  // It settles; the next prompt kills the runtime.
  held.get(id)!({ type: 'agent_settled' });
  await delay(50);
  current = (await rowOf())!;
  assert.equal(current.turn, 'idle');
  assert.equal(current.turnSince, null);
  assert.equal(current.locked, false);
  await prompt(cookie, id, 'die');
  await delay(50);
  current = (await rowOf())!;
  assert.equal(current.runtime, 'none');
  assert.equal(current.runtimeSince, null);
  assert.equal(current.turn, 'idle');
  assert.equal(current.lastExit?.killed, true);
  assert.equal(current.starts, 1);
});

/** A response the event streams write to: it takes everything, or holds `backlog` bytes unsent. */
function fakeResponse() {
  const closers: (() => void)[] = [];
  return {
    backlog: 0, writableEnded: false, destroyed: false,
    get writableLength() { return this.backlog; },
    writeHead() { return this; },
    write() { return true; },
    once(event: string, listener: () => void) { if (event === 'close') closers.push(listener); return this; },
    end() { this.writableEnded = true; for (const close of closers) close(); },
    destroy() { this.destroyed = true; for (const close of closers) close(); },
  };
}

test('the stream counts: opened, refused at 64, cut for a backlog; the self mark needs the same login', { timeout: 10_000 }, () => {
  const shells = new WorkspaceShell(tmpdir(), () => true);
  const events = createEventStreams({ active: () => true, session: () => undefined, host: () => { throw new Error('no host'); }, shells, backgrounds: () => [] });
  const responses = Array.from({ length: 64 }, (_, i) => {
    const res = fakeResponse();
    events.open(res as unknown as ServerResponse, i < 2 ? 'mine' : 'theirs');
    return res;
  });
  assert.throws(() => events.open(fakeResponse() as unknown as ServerResponse, 'mine'), /Too many open event streams/);
  let view = events.debug('mine', undefined);
  assert.equal(view.total, 64);
  assert.equal(view.others, 62);
  assert.equal(view.opened, 64);
  assert.equal(view.refused, 1);
  assert.equal(view.cut, 0);
  assert.deepEqual(view.mine.map(stream => stream.self), [false, false]);
  // A stream that cannot take a frame more is cut; it leaves the list.
  responses[0].backlog = 4 * 1024 * 1024;
  events.broadcast({ type: 'host-memory' });
  view = events.debug('mine', undefined);
  assert.equal(view.cut, 1);
  assert.equal(view.total, 63);
  assert.equal(view.mine.length, 1);
  assert.equal(view.mine[0].queuedBytes, 0);
  events.close();
});

const row = (id: string, change: Partial<DebugSessionRow> = {}): DebugSessionRow => ({
  id, harness: 'pi', kind: 'chat', runtime: 'none', runtimeSince: null, starts: 0, turn: 'idle', turnSince: null, abortRequested: false,
  queued: 0, tools: 0, awaitingInput: 0, background: 0, watchers: 0,
  busy: { dispatching: false, delivering: false, controlling: false, forking: false }, runtimeBusy: false, locked: false,
  journal: { head: 0, kept: 0, bytes: 0 }, lastEvent: null, lastExit: null, ...change,
});

const sources = (change: Partial<DebugSources> = {}): DebugSources => ({
  startedAt: 1_000,
  maintenance: () => false,
  holds: () => ({ writes: { count: 0, oldest: null }, harnesses: false, terminals: false, claudeAccount: false, github: false }),
  streams: () => ({ total: 0, others: 0, opened: 0, refused: 0, cut: 0, mine: [], watched: [] }),
  terminals: () => ({ running: 0, detached: 0 }),
  sessions: () => [],
  ...change,
});

test('a source that throws leaves its part empty; the rest is answered', { timeout: 10_000 }, () => {
  const fail = () => { throw new Error(canary); };
  const value = debugSnapshot(sources({ maintenance: fail, holds: fail, streams: fail, terminals: fail, sessions: fail }), 'token', undefined);
  assert.equal(value.service.maintenance, false);
  assert.deepEqual(value.holds, sources().holds());
  assert.deepEqual({ ...value.streams, max: 0, heartbeatMs: 0, maxQueuedBytes: 0 },
    { max: 0, heartbeatMs: 0, maxQueuedBytes: 0, total: 0, others: 0, opened: 0, refused: 0, cut: 0, mine: [] });
  assert.deepEqual(value.terminals, { running: 0, detached: 0, max: 8 });
  assert.deepEqual(value.sessions, { rows: [], omitted: 0 });
  assert.ok(!JSON.stringify(value).includes(canary));
});

test(`the rows: the page's watched first, then busy ones, then by last event; at most ${debugSessionRowsMax}`, { timeout: 10_000 }, () => {
  const rows = [
    row('idle-old', { lastEvent: { type: 'agent_settled', at: 10 } }),
    row('idle-new', { lastEvent: { type: 'agent_settled', at: 20 } }),
    row('never'),
    row('running', { turn: 'running', turnSince: 5, lastEvent: { type: 'message_update', at: 1 } }),
    row('asking', { awaitingInput: 1 }),
    row('watched', { lastEvent: { type: 'agent_settled', at: 2 } }),
    ...Array.from({ length: 60 }, (_, i) => row(`filler-${i}`, { lastEvent: { type: 'agent_settled', at: 0 } })),
  ];
  const value = debugSnapshot(sources({
    streams: () => ({ total: 1, others: 0, opened: 1, refused: 0, cut: 0, mine: [], watched: ['watched'] }),
    sessions: () => rows,
  }), 'token', undefined);
  assert.equal(value.sessions.rows.length, debugSessionRowsMax);
  assert.equal(value.sessions.omitted, rows.length - debugSessionRowsMax);
  assert.deepEqual(value.sessions.rows.slice(0, 5).map(item => item.id), ['watched', 'running', 'asking', 'idle-new', 'idle-old']);
  assert.ok(!value.sessions.rows.some(item => item.id === 'never'), 'the one without any event goes last, past the cut');
});

test('the answer stays within 64 KiB at the most streams and rows', { timeout: 10_000 }, () => {
  const mine = Array.from({ length: 64 }, (_, i) => ({ self: i === 0, openedAt: 1_764_900_000_000, lastWriteAt: 1_764_900_000_000,
    watches: 4, terminals: 4, queuedBytes: 4 * 1024 * 1024 }));
  const rows = Array.from({ length: 200 }, (_, i) => row(`${'s'.repeat(100)}-${i}`, {
    runtime: 'retiring', runtimeSince: 1_764_900_000_000, starts: 99, turn: 'running', turnSince: 1_764_900_000_000, queued: 99, tools: 99,
    awaitingInput: 9, background: 9, watchers: 9, journal: { head: 9_999_999, kept: 2000, bytes: 2 * 1024 * 1024 },
    lastEvent: { type: 'x'.repeat(40), at: 1_764_900_000_000 }, lastExit: { at: 1_764_900_000_000, killed: true },
  }));
  const input = sources({ streams: () => ({ total: 64, others: 0, opened: 1e9, refused: 1e9, cut: 1e9, mine, watched: [] }), sessions: () => rows });
  const started = performance.now();
  const value = debugSnapshot(input, 'token', undefined);
  const elapsed = performance.now() - started;
  const size = Buffer.byteLength(JSON.stringify(value));
  assert.ok(size <= 64 * 1024, `${size} bytes`);
  t_log(`64 streams + 200 hosts: ${size} bytes, built in ${elapsed.toFixed(2)} ms`);
});

/** A measurement the handoff records (stdout of the test run), never asserted: the machine is shared. */
function t_log(text: string) { process.stdout.write(`# debug-snapshot: ${text}\n`); }
