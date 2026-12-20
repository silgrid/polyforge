import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sse } from '@polyforge/contract';
import { workflowAccess, workflowDraftCwd, type Adapter, type RuntimeInput } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../src/station.ts';
import { owner } from '../src/services.ts';
import { stationSessionID } from '../src/local.ts';
import { registeredFolders } from './fixtures/workspaces.ts';

const password = 'workflow-sessions-fixture';
const idA = 'wf_0123456789abcdef';

type Control = { prompts: string[]; starts: RuntimeInput[]; release?: () => void };

function adapterOf(control: Control): Adapter {
  return {
    available: async () => true,
    async start(input) {
      control.starts.push(input);
      return {
        async prompt(text) {
          control.prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          if (text === 'hold') { control.release = () => input.onEvent({ type: 'prompt_done' }); return; }
          input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() { /* no dialogs */ },
        close() { /* nothing to hold */ },
      };
    },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-station-'));
  const workspace = join(root, 'work');
  const project = join(workspace, 'project');
  const state = join(root, 'state');
  await mkdir(project, { recursive: true });
  await mkdir(state, { mode: 0o700 });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.factoryWorkflows = new URL('../../../workflows', import.meta.url).pathname;
  config.pfCalls = await registeredFolders(state, [project]);
  const control: Control = { prompts: [], starts: [] };
  const adapter = adapterOf(control);
  const station = createStation(config, { pi: adapter, claude: adapter });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(async () => {
    for (const session of station.services.sessions.store.sessions.values()) await station.services.sessions.stop(owner, { id: session.id });
    await station.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body),
  });
  const login = await post('/api/web-auth', { password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  const get = (path: string, headers: Record<string, string> = {}) => fetch(origin + path, { headers: { cookie, ...headers } });
  const copy = (id: string) => {
    const dir = workflowDraftCwd(project, id);
    return mkdir(dir, { recursive: true }).then(() => dir);
  };
  async function workflowSession(id = idA) {
    const cwd = await copy(id);
    const made = await station.services.sessions.ensureWorkflowSession(owner, { workspace: project, id, harness: 'pi' });
    return { ...made, cwd };
  }
  async function deviceCookie() {
    const pairing = await post('/api/devices/pairing', {}, { cookie, 'sec-fetch-site': 'same-origin' });
    assert.equal(pairing.status, 200);
    const { url } = await pairing.json() as { url: string };
    const ticket = /#v1\.([A-Za-z0-9_-]{43})/.exec(url)?.[1];
    assert.ok(ticket);
    const claimed = await fetch(origin + '/api/devices/claim', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, name: 'Pixel 7', platform: 'android' }) });
    assert.equal(claimed.status, 200);
    return claimed.headers.get('set-cookie')!.split(';', 1)[0];
  }
  async function stream(cookie: string) {
    const controller = new AbortController();
    const response = await fetch(origin + '/api/stream', { headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    const frames = sse(response.body!);
    const first = await frames.next();
    const id = (first.value as { id: string }).id;
    return { id, close: () => controller.abort() };
  }
  return { root, workspace, project, state, origin, station, control, cookie, post, get, copy, workflowSession, deviceCookie, stream };
}

test('workflow sessions stay out of the ordinary list and directory, refuse mail and are not a pf caller identity', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const service = f.station.services;
  const listed = await f.get('/api/sessions');
  assert.equal(listed.status, 200);
  const ids = ((await listed.json()) as { sessions: { id: string }[] }).sessions.map(row => row.id);
  assert.equal(ids.includes(made.sessionId), false);
  assert.equal(service.directory.list(owner).some(member => member.address === `agent:${made.sessionId}@localhost`), false);

  // Mail aimed at a workflow session is refused, and a reply to one is not a valid target.
  const user = service.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `session:${made.sessionId}`, text: 'hello workflow' });
  const status = await user.status(sent.id);
  assert.deepEqual([status.state, status.reason], ['failed', 'session-workflow']);
  const wfBox = service.mailbox.local({ kind: 'agent', address: `session:${made.sessionId}` });
  const asked = await wfBox.send({ to: 'user:owner@localhost', text: 'question' });
  await assert.rejects(user.reply(asked.id, { text: 'answer' }), { code: 'CORE-404' });
  // An ordinary session stays a valid reply target.
  const ordinary = service.sessions.store.create('pi', f.project);
  const normalBox = service.mailbox.local({ kind: 'agent', address: `session:${ordinary.id}` });
  const normalAsked = await normalBox.send({ to: 'user:owner@localhost', text: 'normal question' });
  const normalReply = await user.reply(normalAsked.id, { text: 'normal answer' });
  assert.equal(normalReply.state, 'delivered');

  // A workflow session is not a pf caller identity; an ordinary host session still is.
  await service.sessions.resume(owner, { id: made.sessionId });
  assert.throws(() => stationSessionID(service, { 'x-pf-station-session': made.sessionId }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH-403');
  await service.sessions.resume(owner, { id: ordinary.id });
  assert.equal(stationSessionID(service, { 'x-pf-station-session': ordinary.id }), ordinary.id);
});

test('a paired device cannot open, drive or watch a workflow session; the host can', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const device = await f.deviceCookie();
  for (const [method, path, body] of [
    ['GET', `/api/sessions/${made.sessionId}`, undefined],
    ['POST', `/api/agent/${made.sessionId}`, { type: 'prompt', message: 'blocked' }],
  ] as const) {
    const refused = await fetch(f.origin + path, { method, headers: { cookie: device, ...(body ? { 'content-type': 'application/json', origin: f.origin } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(refused.status, 403, path);
    const answer = await refused.json() as { error: string; code?: string };
    assert.equal(answer.error, '工作流会话只能在主机上打开。', path);
    assert.equal(answer.code, 'workflow-session-host-only', path);
  }
  const deviceList = await fetch(f.origin + '/api/sessions', { headers: { cookie: device } });
  assert.equal(deviceList.status, 200);
  assert.equal(((await deviceList.json()) as { sessions: { id: string }[] }).sessions.some(row => row.id === made.sessionId), false);

  const deviceStream = await f.stream(device);
  const watch = await fetch(`${f.origin}/api/stream/${deviceStream.id}/watch`, { method: 'POST',
    headers: { cookie: device, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'wf', session: made.sessionId }) });
  assert.equal(watch.status, 403);
  assert.equal((await watch.json() as { error: string }).error, '工作流会话只能在主机上打开。');
  const shell = await fetch(`${f.origin}/api/stream/${deviceStream.id}/shell`, { method: 'POST',
    headers: { cookie: device, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'sh', type: 'open', session: made.sessionId, cols: 80, rows: 24 }) });
  assert.equal(shell.status, 403);
  const topic = await fetch(`${f.origin}/api/stream/${deviceStream.id}/watch`, { method: 'POST',
    headers: { cookie: device, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'wf-topic', topics: [`session/${made.sessionId}`] }) });
  assert.equal(topic.status, 403);
  assert.equal((await topic.json() as { error: string }).error, '工作流会话只能在主机上打开。');
  deviceStream.close();

  const hostStream = await f.stream(f.cookie);
  const hostWatch = await fetch(`${f.origin}/api/stream/${hostStream.id}/watch`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'wf', session: made.sessionId }) });
  assert.equal(hostWatch.status, 200);
  const hostTopic = await fetch(`${f.origin}/api/stream/${hostStream.id}/watch`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'wf-topic', topics: [`session/${made.sessionId}`] }) });
  assert.equal(hostTopic.status, 200);
  hostStream.close();
  const history = await f.get(`/api/sessions/${made.sessionId}`);
  assert.equal(history.status, 200);
});

test('workflow permissions are locked and fork is refused at the station face', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const permissions = `/api/sessions/${made.sessionId}/permissions`;
  const before = await readFile(join(f.state, 'sessions', made.sessionId, 'meta.json'), 'utf8');
  const snapshot = await f.get(permissions);
  assert.equal(snapshot.status, 200);
  const snapshotBody = await snapshot.json() as { requested: { access: unknown } };
  assert.deepEqual(snapshotBody.requested.access, workflowAccess('full'));
  const refused = await f.post(permissions, { access: null }, { cookie: f.cookie });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: '工作流会话的权限已锁定，不能更改。', accepted: false, reason: 'workflow-permissions-locked', ok: false, outcome: 'refused' });
  assert.equal(await readFile(join(f.state, 'sessions', made.sessionId, 'meta.json'), 'utf8'), before);

  const fork = await f.post(`/api/agent/${made.sessionId}`, { type: 'fork', entryId: 'row-1' }, { cookie: f.cookie });
  assert.equal(fork.status, 400);
  assert.deepEqual(await fork.json(), { error: '工作流会话不能分叉。', accepted: false });
  assert.equal(f.station.services.sessions.store.sessions.size, 1);
});

test('workspace deregistration counts workflow sessions and waits while one runs', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const service = f.station.services;
  const job = await f.post(`/api/agent/${made.sessionId}`, { type: 'prompt', message: 'hold' }, { cookie: f.cookie });
  assert.equal(job.status, 200);
  for (let i = 0; i < 40 && !f.control.release; i++) await delay(10);
  assert.ok(f.control.release);
  assert.equal(service.sessions.busyHolds(f.project).length, 1);
  assert.match(service.sessions.busyHolds(f.project)[0]!, /会话.*正在运行/);

  const blocked = await f.post('/api/workspaces/deregister', { path: f.project }, { cookie: f.cookie });
  assert.equal(blocked.status, 409);
  assert.match(((await blocked.json()) as { blockers: string[] }).blockers.join('\n'), /会话.*正在运行/);
  assert.equal((await f.post(`/api/agent/${made.sessionId}`, { type: 'abort' }, { cookie: f.cookie })).status, 200);
  for (let i = 0; i < 40 && service.sessions.busy(made.sessionId); i++) await delay(10);
  assert.equal(service.sessions.busy(made.sessionId), false);
  const done = await f.post('/api/workspaces/deregister', { path: f.project }, { cookie: f.cookie });
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { deregistered: true, sessions: 1 });
});
