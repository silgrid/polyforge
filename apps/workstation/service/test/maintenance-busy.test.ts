// carries: apps/workstation/service/station.ts packages/session/src/host.ts packages/host/src/debug-snapshot.ts packages/contract/src/debug.ts
// What holds off maintenance (POST /api/workstation/maintenance {action: 'enter'}, README「维护租约」): a refusal names
// each item that holds it, the 调试 panel shows the same items, and every one of them lets go again on its error and
// cancel paths — a flag that stays set holds off every host update until the service restarts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter, RuntimeInput } from '../../../../packages/session/src/adapters/types.ts';
import { readConfig } from '../../../../packages/settings/index.ts';
import { createStation } from '../station.ts';
import { offlinePf } from '../station-pf.ts';

const password = 'maintenance-busy-fixture';

type Control = {
  inputs: RuntimeInput[];
  /** While set, a runtime's start waits for it; `failStart` makes the start throw. */
  startGate?: Promise<void>; failStart?: boolean;
  /** What the runtime's options() reports as busy. */
  nativeBusy: boolean;
  /** configure() and deliver() throw; abort() throws. */
  failConfigure?: boolean; failDeliver?: boolean; failAbort?: boolean;
  /** A prompt holds its turn until the test settles it. */
  hold?: boolean;
};

function adapterOf(control: Control): Adapter {
  return {
    available: async () => true,
    catalog: async () => null,
    async start(input) {
      control.inputs.push(input);
      await control.startGate;
      if (control.failStart) throw new Error('fixture start failure');
      let running = false;
      return {
        options: () => ({ busy: control.nativeBusy }),
        async prompt(text: string) {
          running = true;
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          if (control.hold) return;
          running = false;
          input.onEvent({ type: 'agent_settled' });
        },
        async configure() { if (control.failConfigure) throw new Error('fixture configure failure'); },
        async deliver() { if (control.failDeliver) throw new Error('fixture deliver failure'); },
        async abort() {
          if (control.failAbort) throw new Error('fixture abort failure');
          if (running) { running = false; input.onEvent({ type: 'agent_settled', aborted: true }); }
        },
        async answer() { /* no dialogs */ },
        close() { setImmediate(() => input.onExit()); },
      };
    },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'maintenance-busy-test-'));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  // <workspace>/gone is a registered workspace, so a session may start there (the directory is made per test).
  await mkdir(join(root, 'state'), { mode: 0o700 });
  await writeFile(join(root, 'state', 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: join(workspace, 'gone'), name: 'gone', addedAt: '2026-12-07T00:00:00.000Z' }] }), { mode: 0o600 });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.pfCalls = offlinePf();
  const control: Control = { inputs: [], nativeBusy: false };
  const adapter = adapterOf(control);
  const station = createStation(config, { pi: adapter, claude: adapter });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(async () => {
    await station.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown, cookie = '') => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...(cookie && { cookie }) }, body: JSON.stringify(body) });
  const response = await post('/api/web-auth', { password });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0];
  async function session(cwd = workspace) {
    const created = await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd }, cookie);
    assert.equal(created.status, 200);
    return ((await created.json()) as { sessionId: string }).sessionId;
  }
  const agent = (id: string, body: Record<string, unknown>) => post(`/api/agent/${id}`, body, cookie);
  /** Enters maintenance and, when it was granted, leaves it again: the status and the answer. */
  async function enter(): Promise<{ status: number; body: Record<string, unknown> }> {
    const answer = await post('/api/workstation/maintenance', { action: 'enter' }, cookie);
    const body = await answer.json() as Record<string, unknown>;
    if (answer.status === 200) assert.equal((await post('/api/workstation/maintenance', { action: 'leave' }, cookie)).status, 200);
    return { status: answer.status, body };
  }
  async function debug() {
    const answer = await fetch(`${origin}/api/workstation/debug`, { headers: { cookie } });
    assert.equal(answer.status, 200);
    return answer.json() as Promise<Record<string, any>>;
  }
  return { root, workspace, origin, control, cookie, post, session, agent, enter, debug, station };
}

test('a session whose directory is gone does not hold off maintenance', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gone = join(f.workspace, 'gone');
  await mkdir(gone);
  const id = await f.session(gone);
  assert.equal((await f.agent(id, { type: 'prompt', message: 'hello' })).status, 200);
  await delay(50);
  await rm(gone, { recursive: true });
  // The session's host lives on until the service restarts; nothing of it runs.
  const answer = await f.enter();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

test('a refusal names each item that holds maintenance, and the 调试 panel shows the same', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = await f.session();
  // A write admitted and not answered: an upload whose body has not ended.
  const received = once(f.station.server, 'request');
  const upload = request({ host: '127.0.0.1', port: (f.station.server.address() as AddressInfo).port, method: 'POST',
    path: `/api/sessions/${id}/uploads?name=part.bin`, headers: { cookie: f.cookie, 'content-type': 'application/octet-stream',
      'transfer-encoding': 'chunked' } }, res => res.resume());
  upload.on('error', () => {});
  t.after(() => upload.destroy());
  upload.write('part one');
  await received;
  f.control.hold = true;
  assert.equal((await f.agent(id, { type: 'prompt', message: 'hold' })).status, 200);
  f.control.nativeBusy = true;
  await delay(50);

  const refused = await f.enter();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.busy, [{ item: 'writes' }, { item: 'session', sessionId: id, holds: ['turn', 'runtimeBusy'] }]);
  assert.equal(refused.body.error, `Workstation is busy: writes, session ${id} (turn+runtimeBusy).`);
  const panel = await f.debug();
  assert.equal(panel.holds.writes.count, 1);
  assert.equal(panel.holds.writes.oldest.route, '/api/sessions/:id');
  assert.ok(panel.holds.writes.oldest.since <= panel.now);
  assert.deepEqual(Object.entries(panel.holds).filter(([key, value]) => key !== 'writes' && value !== false), []);
  const row = panel.sessions.rows.find((item: { id: string }) => item.id === id);
  assert.deepEqual([row.turn, row.locked, row.runtimeBusy], ['running', true, true]);

  upload.end('part two');
  f.control.nativeBusy = false;
  assert.equal((await f.agent(id, { type: 'abort' })).status, 200);
  await delay(50);
  assert.equal((await f.enter()).status, 200);
  const after = await f.debug();
  assert.deepEqual(after.holds.writes, { count: 0, oldest: null });
  assert.equal(after.sessions.rows[0].locked, false);
});

test('every session hold lets go on its error and cancel paths', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = await f.session();
  const free = async (what: string) => {
    await delay(50);
    const answer = await f.enter();
    assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.body)}`);
  };
  // A start that fails: the turn, the dispatch and the start end.
  f.control.failStart = true;
  assert.equal((await f.agent(id, { type: 'prompt', message: 'fails to start' })).status, 200);
  await free('a failed start');
  f.control.failStart = false;
  // A start under way holds; once it ends nothing does.
  const gate = Promise.withResolvers<void>();
  f.control.startGate = gate.promise;
  const resumed = f.agent(id, { type: 'resume' });
  await delay(50);
  // The resume that waits for the start is a write in flight too.
  assert.deepEqual((await f.enter()).body.busy, [{ item: 'writes' }, { item: 'session', sessionId: id, holds: ['starting'] }]);
  gate.resolve();
  f.control.startGate = undefined;
  assert.equal((await resumed).status, 200);
  await free('a start that ended');
  // An option change the runtime refuses.
  f.control.failConfigure = true;
  assert.equal((await f.agent(id, { type: 'set_harness_options', change: { effort: 'high' } })).status >= 400, true);
  await free('a refused option change');
  // A message delivered into a turn that the runtime refuses, and a stop it does not confirm.
  f.control.hold = true;
  f.control.failDeliver = true;
  f.control.failAbort = true;
  assert.equal((await f.agent(id, { type: 'prompt', message: 'hold' })).status, 200);
  await delay(50);
  assert.equal((await f.agent(id, { type: 'prompt', message: 'steer', streamingBehavior: 'steer' })).status, 502);
  assert.equal((await f.agent(id, { type: 'abort' })).status, 502);
  assert.deepEqual((await f.enter()).body.busy, [{ item: 'session', sessionId: id, holds: ['turn'] }]);
  // The runtime exits mid-turn: the turn ends with it, and the runtime that retired is gone.
  f.control.failAbort = false;
  f.control.inputs.at(-1)!.onExit(new Error('pi exited (1)'));
  await free('a runtime that exited mid-turn');
  const row = (await f.debug()).sessions.rows[0];
  assert.deepEqual([row.runtime, row.turn, row.locked], ['none', 'idle', false]);
});

test('a write whose handler fails lets maintenance go', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const send = (method: string, path: string, body: string, type = 'application/json') => fetch(f.origin + path,
    { method, headers: { cookie: f.cookie, origin: f.origin, 'content-type': type }, body });
  assert.equal((await send('PATCH', '/api/client-state', '{not json')).status, 400);
  assert.equal((await send('POST', '/api/sessions/none/uploads?name=x', 'x', 'application/octet-stream')).status, 404);
  const answer = await f.enter();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual((await f.debug()).holds.writes, { count: 0, oldest: null });
});
