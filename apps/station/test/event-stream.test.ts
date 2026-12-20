// carries: apps/station/src/event-stream.ts apps/station/src/station.ts packages/session/src/host.ts packages/session/src/live-reply.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sse } from '@polyforge/contract';
import { journalBytes, journalEvents, type Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { heartbeatMs, maxStreamWatches } from '../src/event-stream.ts';
import { createStation } from '../src/station.ts';
import { createBus } from '@polyforge/events';

type Frame = { type?: string; id?: string; mine?: number; channel?: string; seq?: number; event?: Record<string, unknown>; end?: true;
  session?: string; task?: Record<string, unknown>; backgrounds?: unknown[] };
const password = 'event-stream-fixture';

// The turns held by `hold`, by session: the test speaks for their runtime.
const held = new Map<string, (event: Record<string, unknown>) => void>();
// Each live runtime's events, by session: background work reports between turns too.
const runtimes = new Map<string, (event: Record<string, unknown>) => void>();
const starts = new Map<string, number>();
const prompts = new Map<string, number>();
const delta = (text: string) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } });
const replyStart = { role: 'assistant', content: [], provider: 'zai', model: 'glm-5.3', timestamp: 1_764_900_000_000 };

/** A runtime that answers each prompt with its own text and settles. */
const adapter: Adapter = {
  available: async () => true,
  async start(input) {
    starts.set(input.id, (starts.get(input.id) ?? 0) + 1);
    runtimes.set(input.id, event => input.onEvent(event));
    return {
      async prompt(text: string) {
        prompts.set(input.id, (prompts.get(input.id) ?? 0) + 1);
        input.onEvent({ type: 'agent_start' });
        input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        // `hold`: a reply starts streaming, and the turn waits for the test.
        if (text === 'hold') {
          input.onEvent({ type: 'message_start', message: replyStart });
          input.onEvent(delta('一'));
          held.set(input.id, event => input.onEvent(event));
          return;
        }
        // `progress <n>`: a call reports n partial results at once, another call one, then the first ends.
        const progress = /^progress (\d+)$/.exec(text);
        if (progress) {
          const call = { toolCallId: 'call-a', toolName: 'Bash' };
          const other = { toolCallId: 'call-b', toolName: 'Bash' };
          input.onEvent({ type: 'tool_execution_start', ...call, args: { command: 'npm test' } });
          input.onEvent({ type: 'tool_execution_start', ...other, args: { command: 'npm run lint' } });
          for (let i = 0; i < Number(progress[1]); i++) input.onEvent({ type: 'tool_execution_update', ...call, partialResult: `line ${i}` });
          input.onEvent({ type: 'tool_execution_update', ...other, partialResult: 'lint ok' });
          input.onEvent({ type: 'tool_execution_end', ...call, isError: false, result: 'done' });
          input.onEvent({ type: 'tool_execution_end', ...other, isError: false, result: 'done' });
        }
        // `flood <n>`: n streamed updates before the turn settles.
        const flood = /^flood (\d+)$/.exec(text);
        for (let i = 0; i < Number(flood?.[1] ?? 0); i++) {
          input.onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `d${i} ` } });
        }
        input.onEvent({ type: 'agent_settled' });
      },
      async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
      async answer() { /* no dialogs */ },
      close() { /* nothing to release */ },
    };
  },
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'event-stream-test-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const bus = createBus();
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, bus);
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });

  const post = (path: string, body: unknown, cookie = '') => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...(cookie && { cookie }) }, body: JSON.stringify(body) });
  async function login() {
    const response = await post('/api/web-auth', { password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  async function session(cookie: string) {
    const response = await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: workspace }, cookie);
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.ok(typeof body === 'object' && body !== null && 'sessionId' in body && typeof body.sessionId === 'string');
    return body.sessionId;
  }
  const prompt = async (cookie: string, id: string, message: string) => {
    assert.equal((await post(`/api/agent/${id}`, { type: 'prompt', message }, cookie)).status, 200);
  };
  /** One page's stream: its id, its first frame's `mine`, its frames (heartbeats skipped) and its short requests. */
  async function page(cookie: string) {
    const controller = new AbortController();
    const response = await fetch(`${origin}/api/stream`, { headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
    const frames = sse(response.body!);
    const next = async (): Promise<Frame | undefined> => {
      const item = await frames.next().catch(() => ({ done: true as const, value: undefined }));
      if (item.done) return;
      const frame = item.value as Frame;
      return frame.type === 'heartbeat' ? next() : frame;
    };
    const first = await next();
    assert.equal(first?.type, 'stream');
    assert.match(first.id!, /^[a-f0-9-]{36}$/);
    const id = first.id!;
    const request = (action: string, body: unknown, as = cookie) => post(`/api/stream/${id}/${action}`, body, as);
    /** The frames up to and including the first `until` accepts. */
    async function read(until: (frame: Frame) => boolean) {
      const seen: Frame[] = [];
      for (let frame; (frame = await next());) {
        seen.push(frame);
        if (until(frame)) return seen;
      }
      assert.fail(`The stream ended after ${JSON.stringify(seen)}`);
    }
    return { id, mine: first.mine, backgrounds: first.backgrounds, next, read, request, abort: () => controller.abort() };
  }
  /** The login's streams as the 调试 snapshot counts them. */
  const streamsOf = async (cookie: string) => {
    const response = await fetch(`${origin}/api/workstation/debug`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return ((await response.json()) as { streams: { mine: unknown[] } }).streams.mine.length;
  };
  return { origin, post, login, session, prompt, page, streamsOf, bus, station, workspace };
}

test('topic channels share a session stream, resume independently, and close without a late frame', async t => {
  const f = await fixture(t);
  const login = await f.login();
  const page = await f.page(login);
  const body = { channel: 'jobs', topics: ['host'] };
  f.bus.snapshotOf('host', async () => ({ running: 1 }));
  assert.equal((await page.request('watch', body, await f.login())).status, 404);
  assert.equal((await page.request('watch', { ...body, since: 1 })).status, 400);
  assert.equal((await page.request('watch', body)).status, 200);
  assert.equal((await page.request('watch', body)).status, 409);
  const since = { epoch: f.bus.epoch, seq: 0 };
  assert.deepEqual(await page.next(), { channel: 'jobs', event: { reset: true, ...since, snapshot: { host: { running: 1 } } } });
  assert.equal((await page.request('close', { channel: 'jobs' })).status, 200);
  const missed = f.bus.publish('host', 'slots.changed', { running: 2 });
  assert.equal((await page.request('watch', { channel: 'pane', session: await f.session(login) })).status, 200);
  assert.equal((await page.next())?.event?.type, 'connected');
  assert.equal((await page.request('watch', { ...body, since })).status, 200);
  assert.deepEqual(await page.next(), { channel: 'jobs', event: missed });
  const live = f.bus.publish('host', 'slots.changed', { running: 3 });
  assert.deepEqual(await page.next(), { channel: 'jobs', event: live });
  assert.equal(await f.streamsOf(login), 1);
  page.abort();
});

const settled = (channel: string) => (frame: Frame) => frame.channel === channel && frame.event?.type === 'agent_settled';
const texts = (frames: Frame[], channel: string) => frames
  .filter(frame => frame.channel === channel && frame.event?.type === 'message_end')
  .map(frame => (frame.event!.message as { content: string }).content);

test('one stream carries every watched session, each on its own channel; close ends only that channel', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const [a, b] = [await f.session(cookie), await f.session(cookie)];
  const page = await f.page(cookie);
  assert.equal((await page.request('watch', { channel: 'pane-a', session: a })).status, 200);
  assert.equal((await page.request('watch', { channel: 'pane-b', session: b })).status, 200);
  const connected = (frame: Frame | undefined) => ({ ...frame, event: { ...frame?.event, epoch: typeof frame?.event?.epoch, seq: frame?.event?.seq } });
  assert.deepEqual(connected(await page.next()),
    { channel: 'pane-a', event: { type: 'connected', sessionId: a, isStreaming: false, epoch: 'string', seq: 0, resumed: false } });
  assert.deepEqual(connected(await page.next()),
    { channel: 'pane-b', event: { type: 'connected', sessionId: b, isStreaming: false, epoch: 'string', seq: 0, resumed: false } });
  await f.prompt(cookie, a, 'to a');
  await f.prompt(cookie, b, 'to b');
  const both = await page.read(settled('pane-b'));
  assert.deepEqual(texts(both, 'pane-a'), ['to a']);
  assert.deepEqual(texts(both, 'pane-b'), ['to b']);

  assert.equal((await page.request('close', { channel: 'pane-a' })).status, 200);
  assert.equal((await page.request('close', { channel: 'pane-a' })).status, 200);
  await f.prompt(cookie, a, 'unwatched');
  await f.prompt(cookie, b, 'still watched');
  const after = await page.read(settled('pane-b'));
  assert.deepEqual(after.filter(frame => frame.channel === 'pane-a'), []);
  assert.deepEqual(texts(after, 'pane-b'), ['still watched']);

  // Malformed requests, a taken channel and an unknown session are refused.
  for (const [body, status] of [
    [{ channel: 'pane-b', session: a }, 409], [{ channel: 'bad channel', session: a }, 400],
    [{ channel: 'pane-c', session: 'missing' }, 404], [{ channel: 'pane-c', session: a, extra: true }, 400],
    [{ channel: 'pane-c' }, 400],
  ] as const) assert.equal((await page.request('watch', body)).status, status, JSON.stringify(body));
  assert.equal((await fetch(`${f.origin}/api/stream?holder=x`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${f.origin}/api/stream/${page.id}/watch`, { headers: { cookie } })).status, 405);
  // The per-session stream is gone.
  assert.equal((await fetch(`${f.origin}/api/agent/${a}/events`, { headers: { cookie } })).status, 404);
});

test(`a stream watches at most ${maxStreamWatches} sessions; a closed watch frees its place`, async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const sessions = [];
  for (let i = 0; i <= maxStreamWatches; i++) sessions.push(await f.session(cookie));
  const page = await f.page(cookie);
  for (const [i, session] of sessions.slice(0, maxStreamWatches).entries()) {
    assert.equal((await page.request('watch', { channel: `w${i}`, session })).status, 200);
  }
  const extra = { channel: 'extra', session: sessions[maxStreamWatches] };
  assert.equal((await page.request('watch', extra)).status, 429);
  assert.equal((await page.request('close', { channel: 'w0' })).status, 200);
  assert.equal((await page.request('watch', extra)).status, 200);
});

test('each window has its own stream: channels never cross, and another login finds no stream', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const other = await f.login();
  const id = await f.session(cookie);
  const [first, second] = [await f.page(cookie), await f.page(cookie)];
  assert.notEqual(first.id, second.id);
  // The same channel name on two streams is two subscriptions.
  for (const page of [first, second]) {
    assert.equal((await page.request('watch', { channel: 'pane', session: id })).status, 200);
    assert.equal((await page.next())?.event?.type, 'connected');
  }
  assert.equal((await first.request('watch', { channel: 'foreign', session: id }, other)).status, 404);
  assert.equal((await first.request('close', { channel: 'pane' }, other)).status, 404);
  assert.equal((await first.request('close', { channel: 'pane' })).status, 200);
  await f.prompt(cookie, id, 'only the second window');
  assert.deepEqual(texts(await second.read(settled('pane')), 'pane'), ['only the second window']);
  // The first window saw nothing after its close: the next frame it gets is the second prompt's.
  await f.prompt(cookie, id, 'reopened');
  assert.equal((await first.request('watch', { channel: 'pane', session: id })).status, 200);
  assert.equal((await first.next())?.event?.type, 'connected');
});

test("the first frame counts the login's streams open then, this one included; another login's never count", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const [cookie, other] = [await f.login(), await f.login()];
  const pages = [await f.page(cookie), await f.page(cookie)];
  assert.deepEqual(pages.map(page => page.mine), [1, 2]);
  const foreign = await f.page(other);
  assert.equal(foreign.mine, 1);
  pages.push(await f.page(cookie));
  assert.equal(pages[2].mine, 3);
  assert.equal(await f.streamsOf(cookie), 3);
  // A page that went away counts no more once the host saw its stream close.
  pages[0].abort();
  let left = 3;
  for (let i = 0; i < 100 && left !== 2; i++) {
    left = await f.streamsOf(cookie);
    if (left !== 2) await delay(20);
  }
  assert.equal(left, 2);
  assert.equal((await f.page(cookie)).mine, 3);
  assert.equal((await f.page(other)).mine, 2);
});

test('a login is required, logout ends its streams, and a closed stream leaves nothing behind', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.origin}/api/stream`)).status, 401);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const page = await f.page(cookie);
  assert.equal((await page.request('watch', { channel: 'pane', session: id }, '')).status, 401);

  // A page that went away: its stream and watches are gone.
  const gone = await f.page(cookie);
  assert.equal((await gone.request('watch', { channel: 'pane', session: id })).status, 200);
  gone.abort();
  let status = 0;
  for (let i = 0; i < 100 && status !== 404; i++) {
    status = (await gone.request('watch', { channel: 'again', session: id })).status;
    if (status !== 404) await delay(20);
  }
  assert.equal(status, 404);

  // The service bounds open streams; closing one frees its place.
  const open = [];
  for (let i = 0; i < 63; i++) open.push(await f.page(cookie));
  assert.equal((await fetch(`${f.origin}/api/stream`, { headers: { cookie } })).status, 503);
  open.pop()!.abort();
  let reopened: Response | undefined;
  for (let i = 0; i < 100 && reopened?.status !== 200; i++) {
    if (reopened) await delay(20);
    reopened = await fetch(`${f.origin}/api/stream`, { headers: { cookie } });
  }
  assert.equal(reopened?.status, 200);
  await reopened!.body!.cancel();
  for (const stream of open) stream.abort();

  assert.equal((await fetch(`${f.origin}/api/web-auth`, { method: 'DELETE', headers: { cookie, origin: f.origin } })).status, 200);
  assert.equal(await page.next(), undefined);
  assert.equal((await fetch(`${f.origin}/api/stream`, { headers: { cookie } })).status, 401);
});

test('a call\'s progress reaches the page as its latest frame per stretch, never after the call\'s end', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const page = await f.page(cookie);
  assert.equal((await page.request('watch', { channel: 'pane', session: id })).status, 200);
  await page.read(frame => frame.event?.type === 'connected');
  await f.prompt(cookie, id, 'progress 200');
  const frames = await page.read(settled('pane'));
  const events = frames.filter(frame => frame.channel === 'pane').map(frame => frame.event!);
  const updates = (call: string) => events.filter(event => event.type === 'tool_execution_update' && event.toolCallId === call);
  // 200 partial results at once: the first goes out, the rest wait and only the latest follows, before the call's end.
  assert.deepEqual(updates('call-a').map(event => event.partialResult), ['line 0', 'line 199']);
  assert.deepEqual(updates('call-b').map(event => event.partialResult), ['lint ok']);
  const order = events.map(event => `${event.type}:${event.toolCallId ?? ''}`);
  assert.ok(order.lastIndexOf('tool_execution_update:call-a') < order.indexOf('tool_execution_end:call-a'));
  assert.ok(order.indexOf('tool_execution_update:call-b') < order.indexOf('tool_execution_end:call-a'));
  page.abort();
});

test('every stream hears each session\'s background work without watching it: a snapshot as it opens, then each report', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const [first, second] = [await f.session(cookie), await f.session(cookie)];
  await f.prompt(cookie, first, 'idle');
  await f.prompt(cookie, second, 'idle');
  const before = await f.page(cookie);
  assert.deepEqual(before.backgrounds, []);
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run dev', status: 'running', startedAt: 1_764_900_000_000 };
  runtimes.get(second)!({ type: 'background_task', ...task });
  assert.deepEqual(await before.next(), { type: 'background', session: second, task });
  // A page opening now finds it in the snapshot; the session list names the session.
  const after = await f.page(cookie);
  assert.deepEqual(after.backgrounds, [{ session: second, task }]);
  const list = await (await fetch(`${f.origin}/api/sessions`, { headers: { cookie } })).json() as { backgroundSessionIds: string[] };
  assert.deepEqual(list.backgroundSessionIds, [second]);
  runtimes.get(second)!({ type: 'background_task', ...task, status: 'completed' });
  for (const page of [before, after]) assert.deepEqual(await page.next(), { type: 'background', session: second, task: { ...task, status: 'completed' } });
  assert.deepEqual(((await (await fetch(`${f.origin}/api/sessions`, { headers: { cookie } })).json()) as { backgroundSessionIds: string[] }).backgroundSessionIds, []);
  before.abort();
  after.abort();
});

test('a Step session\'s watch and lease observe only an existing host, answer not-running when it is gone, and never send input', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const sessions = f.station.services.sessions;
  // A stored Step session with no live host: both reads answer not-running and create no host.
  const staged = sessions.store.stage('pi', f.workspace, undefined, undefined, 'step');
  const stored = staged.publish().id;
  const page = await f.page(cookie);
  const expectNotRunning = async (response: Response) => {
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'Session is not running.', code: 'not-running' });
  };
  await expectNotRunning(await page.request('watch', { channel: 'step-stored', session: stored }));
  await expectNotRunning(await f.post(`/api/agent/${stored}/lease`, {}, cookie));
  assert.equal(sessions.hosts.has(stored), false);
  assert.equal((await page.request('watch', { channel: 'missing', session: 'missing' })).status, 404);
  assert.equal((await f.post('/api/agent/missing/lease', {}, cookie)).status, 404);
  // History keeps addressing the Step session while it has no host.
  assert.equal((await fetch(`${f.origin}/api/sessions/${stored}`, { headers: { cookie } })).status, 200);

  // A Step host the dispatch started: both reads use it without creating another runtime or sending input.
  const started = await sessions.start({ kind: 'user' }, { harness: 'pi', cwd: f.workspace, profile: { kind: 'step', env: {} } });
  t.after(() => sessions.stop({ kind: 'user' }, { id: started.id }).catch(() => undefined));
  const host = sessions.hosts.get(started.id);
  assert.ok(host);
  assert.equal(starts.get(started.id), 1);
  const leaseIdle = await f.post(`/api/agent/${started.id}/lease`, {}, cookie);
  assert.equal(leaseIdle.status, 200);
  assert.equal(((await leaseIdle.json()) as { success: boolean; running: boolean }).running, false);
  assert.equal((await page.request('watch', { channel: 'step-live', session: started.id })).status, 200);
  const connected = await page.next();
  assert.deepEqual(connected && { ...connected, event: { ...connected.event } },
    { channel: 'step-live', event: { type: 'connected', sessionId: started.id, isStreaming: false, epoch: host.epoch, seq: 0, resumed: false } });
  assert.equal(prompts.get(started.id) ?? 0, 0);
  assert.equal(starts.get(started.id), 1);
  assert.equal(sessions.hosts.size, 1);

  // A turn on that host streams to the read-only watch; the lease reports it running.
  const turn = sessions.turn({ kind: 'user' }, { id: started.id, text: 'hold', source: 'workflow-system', dispatch: `wi/demo/build/1/${started.id}` })
    .catch((error: unknown) => error);
  const frames = await page.read(frame => frame.channel === 'step-live' && frame.event?.type === 'message_update');
  assert.equal((frames.at(-1)?.event?.assistantMessageEvent as { delta?: string } | undefined)?.delta, '一');
  const leaseRunning = await f.post(`/api/agent/${started.id}/lease`, {}, cookie);
  assert.deepEqual(
    ((await leaseRunning.json()) as { success: boolean; running: boolean; awaitingInput: boolean }).running,
    true);
  assert.equal(prompts.get(started.id), 1);
  assert.equal(starts.get(started.id), 1);
  assert.equal(sessions.hosts.size, 1);

  // Read-only paths do not open interaction: Step commands and permission writes stay refused and send nothing.
  const command = await f.post(`/api/agent/${started.id}`, { type: 'prompt', message: 'must not reach the Step' }, cookie);
  assert.notEqual(command.status, 200);
  const permission = await fetch(`${f.origin}/api/sessions/${started.id}/permissions`, { method: 'POST',
    headers: { cookie, origin: f.origin, 'content-type': 'application/json' }, body: JSON.stringify({ access: null }) });
  assert.notEqual(permission.status, 200);
  assert.equal(prompts.get(started.id), 1);
  assert.equal(starts.get(started.id), 1);
  assert.equal(sessions.store.sessions.get(started.id)?.access, undefined);

  // The Step ends (its host goes): new reads answer not-running, history stays readable, and the stored session is not made a host.
  await sessions.stop({ kind: 'user' }, { id: started.id });
  await turn;
  assert.equal(sessions.hosts.has(started.id), false);
  await expectNotRunning(await page.request('watch', { channel: 'step-after', session: started.id }));
  await expectNotRunning(await f.post(`/api/agent/${started.id}/lease`, {}, cookie));
  assert.equal(sessions.hosts.has(started.id), false);
  assert.equal((await fetch(`${f.origin}/api/sessions/${started.id}`, { headers: { cookie } })).status, 200);
  page.abort();
});

test('the host sends a heartbeat every 2 s', () => {
  assert.equal(heartbeatMs, 2_000);
});

test('each session event carries its seq; a watch naming the last seq it saw gets only the events it missed, then live ones', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const first = await f.page(cookie);
  assert.equal((await first.request('watch', { channel: 'pane', session: id })).status, 200);
  const hello = (await first.next())!;
  assert.equal(hello.event?.type, 'connected');
  const epoch = hello.event!.epoch as string;
  assert.match(epoch, /^[a-f0-9-]{36}$/);
  await f.prompt(cookie, id, 'seen');
  const seen = await first.read(settled('pane'));
  const seqs = seen.map(frame => frame.seq);
  assert.ok(seqs.every(seq => Number.isSafeInteger(seq)), JSON.stringify(seen));
  assert.deepEqual(seqs, seqs.map((_, index) => seqs[0]! + index), 'consecutive');
  const last = seqs.at(-1)!;
  // The page's connection drops; the session goes on without it.
  first.abort();
  await f.prompt(cookie, id, 'missed');

  const second = await f.page(cookie);
  assert.equal((await second.request('watch', { channel: 'pane', session: id, epoch, since: last })).status, 200);
  const resumed = (await second.next())!;
  assert.deepEqual(resumed.event, { type: 'connected', sessionId: id, isStreaming: false, epoch, seq: resumed.event!.seq, resumed: true });
  const missed = await second.read(settled('pane'));
  assert.deepEqual(texts(missed, 'pane'), ['missed']);
  assert.equal(missed[0].seq, last + 1);
  // No replay of the state a fresh watch gets: the page kept it.
  assert.ok(missed.every(frame => frame.seq !== undefined), JSON.stringify(missed));
  await f.prompt(cookie, id, 'live');
  const live = await second.read(settled('pane'));
  assert.deepEqual(texts(live, 'pane'), ['live']);
  assert.equal(live[0].seq, missed.at(-1)!.seq! + 1);
  // Bad resume fields are refused.
  for (const body of [
    { channel: 'x1', session: id, epoch }, { channel: 'x2', session: id, since: last },
    { channel: 'x3', session: id, epoch: 'not-an-epoch', since: last }, { channel: 'x4', session: id, epoch, since: -1 },
    { channel: 'x5', session: id, epoch, since: 1.5 },
  ]) assert.equal((await second.request('watch', body)).status, 400, JSON.stringify(body));
});

test(`a gap beyond the kept ${journalEvents} events (${journalBytes / 1024 / 1024} MiB), another epoch or a seq ahead resumes nothing: a fresh watch`, async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const first = await f.page(cookie);
  assert.equal((await first.request('watch', { channel: 'pane', session: id })).status, 200);
  const epoch = (await first.next())!.event!.epoch as string;
  await f.prompt(cookie, id, 'seen');
  const seen = (await first.read(settled('pane'))).filter(frame => frame.seq !== undefined);
  const last = seen.at(-1)!.seq!;
  first.abort();
  await f.prompt(cookie, id, `flood ${journalEvents + 10}`);

  const second = await f.page(cookie);
  const fresh = async (channel: string, body: Record<string, unknown>) => {
    assert.equal((await second.request('watch', { channel, session: id, ...body })).status, 200);
    const frame = (await second.next())!;
    assert.equal(frame.channel, channel);
    assert.equal(frame.event?.type, 'connected');
    assert.equal(frame.event?.resumed, false, JSON.stringify(body));
    assert.equal(frame.event?.epoch, epoch);
    return frame.event!.seq as number;
  };
  const head = await fresh('gap', { epoch, since: last });
  // The flood's turn published what the seen one did, plus its updates.
  assert.equal(head, last + seen.length + journalEvents + 10);
  assert.equal((await second.request('close', { channel: 'gap' })).status, 200);
  await fresh('other-epoch', { epoch: '00000000-0000-4000-8000-000000000000', since: last });
  assert.equal((await second.request('close', { channel: 'other-epoch' })).status, 200);
  await fresh('ahead', { epoch, since: head + 1 });
  assert.equal((await second.request('close', { channel: 'ahead' })).status, 200);
  // The newest events are still kept: a watch at the head resumes with nothing missed.
  assert.equal((await second.request('watch', { channel: 'head', session: id, epoch, since: head })).status, 200);
  assert.equal((await second.next())?.event?.resumed, true);
});

test('a new watch of a reply under way gets it so far right after `connected`; a watch that catches up gets only what it missed', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const first = await f.page(cookie);
  assert.equal((await first.request('watch', { channel: 'pane', session: id })).status, 200);
  const epoch = (await first.next())!.event!.epoch as string;
  await f.prompt(cookie, id, 'hold');
  const seen = await first.read(frame => frame.event?.type === 'message_update');
  const last = seen.at(-1)!.seq!;
  // The page's connection drops while the reply streams on.
  first.abort();
  const emit = held.get(id)!;
  emit(delta('二'));

  const second = await f.page(cookie);
  assert.equal((await second.request('watch', { channel: 'fresh', session: id })).status, 200);
  const [hello, start] = await second.read(frame => frame.event?.type === 'message_start');
  assert.equal(hello.event?.type, 'connected');
  assert.equal(hello.event?.isStreaming, true);
  // The reply's start as it was, its text so far as content; a replay, so no seq.
  assert.deepEqual(start, { channel: 'fresh', event: { type: 'message_start', message: { ...replyStart, content: [{ type: 'text', text: '一二' }] } } });
  assert.equal((await second.request('watch', { channel: 'resume', session: id, epoch, since: last })).status, 200);
  const resumed = await second.read(frame => frame.channel === 'resume' && frame.event?.type === 'message_update');
  assert.equal(resumed[0].event?.resumed, true);
  assert.deepEqual(resumed.slice(1).map(frame => frame.event), [delta('二')]);
  // Both go on alike; the reply's end is the end of it.
  emit(delta('三'));
  emit({ type: 'message_end', message: { ...replyStart, content: [{ type: 'text', text: '一二三' }] } });
  emit({ type: 'agent_settled' });
  const rest = await second.read(frame => frame.channel === 'resume' && frame.event?.type === 'agent_settled');
  const tail = (channel: string) => rest.filter(frame => frame.channel === channel).map(frame => frame.event?.type);
  assert.deepEqual(tail('fresh'), ['message_update', 'message_end', 'agent_settled']);
  assert.deepEqual(tail('resume'), ['message_update', 'message_end', 'agent_settled']);
  // A watch after the end replays no reply: all it got before the next watch's `connected` is its own.
  assert.equal((await second.request('watch', { channel: 'after', session: id })).status, 200);
  assert.equal((await second.request('watch', { channel: 'marker', session: id })).status, 200);
  const after = await second.read(frame => frame.channel === 'marker');
  assert.deepEqual(after.map(frame => [frame.channel, frame.event?.type]), [['after', 'connected'], ['marker', 'connected']]);
});
