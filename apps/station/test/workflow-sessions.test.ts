import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sse } from '@polyforge/contract';
import { formatLane } from '@polyforge/workflow/host';
import { workflowAccess, type Adapter, type Harness, type RuntimeInput } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../src/station.ts';
import { owner } from '../src/services.ts';
import { dispatcher, stationSessionID } from '../src/local.ts';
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
        async answer() {},
        close() { setImmediate(() => input.onExit()); },
      };
    },
  };
}

async function fixture(t: TestContext, harnesses: Harness[] = ['pi', 'claude']) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-station-'));
  const workspace = join(root, 'work');
  const project = join(workspace, 'project');
  const state = join(root, 'state');
  await mkdir(project, { recursive: true });
  await mkdir(state, { mode: 0o700 });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.factoryWorkflows = new URL('../../../workflows', import.meta.url).pathname;
  await mkdir(join(root, 'disk'));
  await symlink(join(root, 'disk'), join(root, 'data'));
  config.customWorkflows = join(root, 'data/custom-workflows');
  const drafts = join(await realpath(root), 'disk/custom-workflows/_drafts');
  config.pfCalls = await registeredFolders(state, [project]);
  const control: Control = { prompts: [], starts: [] };
  const adapter = (harness: Harness): Adapter => ({ ...adapterOf(control), available: async () => harnesses.includes(harness) });
  const station = createStation({ config, adapters: { pi: adapter('pi'), claude: adapter('claude'), codex: adapter('codex'), antigravity: adapter('antigravity') } });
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
  const copy = async (id: string) => {
    const dir = join(drafts, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(drafts, `${id}.json`), JSON.stringify({
      kind: 'edit', baseHash: `sha256:${'0'.repeat(64)}`, lastSavedName: 'lane', createdAt: new Date().toISOString(),
    }));
    return dir;
  };
  async function workflowSession(id = idA) {
    const cwd = await copy(id);
    const made = await station.services.sessions.ensureWorkflowSession(owner, { id, harness: 'pi' });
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
  return { root, workspace, project, drafts, state, origin, station, control, cookie, post, get, copy, workflowSession, deviceCookie, stream };
}

test('workflow sessions stay out of the ordinary list and directory, take letters and run pf, but start no workflow', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const service = f.station.services;
  const listed = await f.get('/api/sessions');
  assert.equal(listed.status, 200);
  const ids = ((await listed.json()) as { sessions: { id: string }[] }).sessions.map(row => row.id);
  assert.equal(ids.includes(made.sessionId), false);
  assert.equal(service.directory.list(owner).some(member => member.address === `agent:${made.sessionId}@localhost`), false);

  const user = service.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `session:${made.sessionId}`, text: 'hello workflow' });
  const status = await user.status(sent.id);
  assert.equal(status.state, 'delivered');
  const wfBox = service.mailbox.local({ kind: 'agent', address: `session:${made.sessionId}` });
  const asked = await wfBox.send({ to: 'user:owner@localhost', text: 'question' });
  assert.equal((await user.reply(asked.id, { text: 'answer' })).state, 'delivered');
  const ordinary = service.sessions.store.create('pi', f.project);
  const normalBox = service.mailbox.local({ kind: 'agent', address: `session:${ordinary.id}` });
  const normalAsked = await normalBox.send({ to: 'user:owner@localhost', text: 'normal question' });
  const normalReply = await user.reply(normalAsked.id, { text: 'normal answer' });
  assert.equal(normalReply.state, 'delivered');

  await service.sessions.resume(owner, { id: made.sessionId });
  const marker = { 'x-pf-station-session': made.sessionId };
  assert.equal(stationSessionID(service, marker), made.sessionId);
  assert.throws(() => dispatcher(service, marker), { httpStatus: 403, detail: '工作流编辑会话不能开工作流，也不能认领工单。' });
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
  assert.deepEqual(await refused.json(), { error: '工作流编辑会话只能改自己的副本，权限不能换。', accepted: false, reason: 'permissions-locked', ok: false, outcome: 'refused' });
  assert.equal(await readFile(join(f.state, 'sessions', made.sessionId, 'meta.json'), 'utf8'), before);

  const fork = await f.post(`/api/agent/${made.sessionId}`, { type: 'fork', entryId: 'row-1' }, { cookie: f.cookie });
  assert.equal(fork.status, 400);
  assert.deepEqual(await fork.json(), { error: '工作流会话不能分叉。', accepted: false });
  assert.equal(f.station.services.sessions.store.sessions.size, 1);
});

test('an editing session works outside every workspace: messages, files and uploads, and a deregistration does not wait for it', async t => {
  const f = await fixture(t);
  const made = await f.workflowSession();
  const service = f.station.services;
  const file = (name: string, id = made.sessionId) => f.get(`/api/sessions/${id}/file-preview?path=${encodeURIComponent(name)}`);
  const agent = (body: unknown) => f.post(`/api/agent/${made.sessionId}`, body, { cookie: f.cookie });
  await writeFile(join(made.cwd, 'LANE.md'), 'lane text');
  assert.equal((await agent({ type: 'prompt', message: 'hold' })).status, 200);
  for (let i = 0; i < 40 && !f.control.release; i++) await delay(10);
  assert.ok(f.control.release);
  assert.deepEqual(service.sessions.busyHolds(f.project), []);
  const done = await f.post('/api/workspaces/deregister', { path: f.project }, { cookie: f.cookie });
  assert.deepEqual([done.status, await done.json()], [200, { deregistered: true, sessions: 0 }]);
  f.control.release();
  for (let i = 0; i < 40 && service.sessions.busy(made.sessionId); i++) await delay(10);
  assert.equal((await agent({ type: 'prompt', message: 'again' })).status, 200);
  assert.deepEqual(f.control.prompts, ['hold', 'again']);
  const read = await file('LANE.md');
  assert.deepEqual([read.status, /lane text/.test(await read.text())], [200, true]);
  const outside = await file(join(f.drafts, '../secret.md'));
  assert.notEqual(outside.status, 200);
  const uploaded = await fetch(`${f.origin}/api/sessions/${made.sessionId}/uploads?name=note.txt`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.origin, 'content-type': 'application/octet-stream' }, body: 'note' });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.equal(await readFile(join(made.cwd, ((await uploaded.json()) as { path: string }).path), 'utf8'), 'note');
  await writeFile(join(made.cwd, 'LANE.md'), formatLane({ format: 1, lane: 'other', summary: '', steps: [] }, ''));
  const discarded = await fetch(`${f.origin}/api/lanes/copies/${idA}`, { method: 'DELETE', headers: { cookie: f.cookie, origin: f.origin } });
  assert.equal(discarded.status, 200, await discarded.text());
  assert.equal(existsSync(made.cwd), false);
  assert.equal(service.sessions.store.sessions.get(made.sessionId)?.archived, true);
  const history = await f.get(`/api/sessions/${made.sessionId}`);
  assert.deepEqual([history.status, /again/.test(await history.text())], [200, true]);
});
test('workflow lane routes open and save copies, reconcile before ensure, block while busy and archive on remove', async t => {
  const f = await fixture(t);
  const jsonOf = async (response: Response) => await response.json() as Record<string, any>;
  const putCopy = (id: string, body: Record<string, unknown>) => fetch(f.origin + `/api/lanes/copies/${id}`, {
    method: 'PUT', headers: { cookie: f.cookie, origin: f.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const deletePath = (route: string) => fetch(f.origin + route, { method: 'DELETE', headers: { cookie: f.cookie, origin: f.origin } });
  const files = { 'LANE.md': formatLane({ format: 1, lane: 'lane-a', summary: 'lane a', steps: [{ id: 'work', run: 'session', brief: 'do.md' }] }, 'body'), 'do.md': 'do it' };
  const opened = await jsonOf(await f.post('/api/lanes/copies', { kind: 'new', name: 'lane-a', summary: 'lane a' }, { cookie: f.cookie }));
  assert.match(opened.id, /^wf_[0-9a-f]{16}$/);
  const lane = await jsonOf(await putCopy(opened.id, { ifHash: opened.hash, path: 'LANE.md', content: files['LANE.md'] }));
  await putCopy(opened.id, { ifHash: lane.hash, path: 'do.md', content: files['do.md'] });
  let saved = await jsonOf(await f.post(`/api/lanes/copies/${opened.id}/save`, {}, { cookie: f.cookie }));
  assert.equal(saved.header.lane, 'lane-a');
  const emptySessions = await f.get('/api/lanes/sessions');
  assert.deepEqual([emptySessions.status, (await jsonOf(emptySessions)).sessions.length], [200, 0]);
  const orphan = 'wf_aaaaaaaaaaaaaaaa';
  await mkdir(join(f.drafts, orphan), { recursive: true });
  assert.equal((await f.get('/api/lanes')).status, 200);
  assert.equal(existsSync(join(f.drafts, orphan)), true);
  const ensured = await jsonOf(await f.post('/api/lanes/sessions', { id: opened.id, harness: 'pi' }, { cookie: f.cookie }));
  assert.deepEqual([existsSync(join(f.drafts, orphan)), ensured.cwd], [false, join(f.drafts, opened.id)]);
  const listed = (await jsonOf(await f.get('/api/lanes/sessions' + `?id=${opened.id}`))).sessions as { id: string; workflowId: string; archived: boolean }[];
  assert.deepEqual(listed.map(row => [row.id, row.workflowId, row.archived]), [[ensured.sessionId, opened.id, false]]);
  const currentCopy = await jsonOf(await f.get(`/api/lanes/copies/${opened.id}`));
  const renamedMd = files['LANE.md'].replace('lane: lane-a', 'lane: lane-b').replace('summary: lane a', 'summary: lane b');
  await putCopy(opened.id, { ifHash: currentCopy.hash, path: 'LANE.md', content: renamedMd });
  saved = await jsonOf(await f.post(`/api/lanes/copies/${opened.id}/save`, {}, { cookie: f.cookie }));
  assert.equal(saved.header.lane, 'lane-b');
  const resumed = await jsonOf(await f.post('/api/lanes/sessions', { id: opened.id, harness: 'pi' }, { cookie: f.cookie }));
  assert.deepEqual([resumed.sessionId, resumed.cwd], [ensured.sessionId, ensured.cwd]);
  assert.equal((await f.post(`/api/agent/${ensured.sessionId}`, { type: 'prompt', message: 'hold' }, { cookie: f.cookie })).status, 200);
  for (let i = 0; i < 40 && !f.control.release; i++) await delay(10);
  assert.ok(f.control.release);
  const conflict = async (response: Response) => assert.deepEqual([response.status, (await jsonOf(response)).code], [409, 'lane-conflict']);
  await conflict(await putCopy(opened.id, { path: 'do.md', content: 'busy' }));
  await conflict(await f.post(`/api/lanes/copies/${opened.id}/save`, {}, { cookie: f.cookie }));
  await conflict(await f.post('/api/lanes/versions/start', { name: 'lane-b', version: saved.versionLabel }, { cookie: f.cookie }));
  await conflict(await deletePath(`/api/lanes/copies/${opened.id}`));
  await conflict(await f.post('/api/lanes/remove', { name: 'lane-b', ifHash: saved.hash }, { cookie: f.cookie }));
  const busyEnsure = await jsonOf(await f.post('/api/lanes/sessions', { id: opened.id, harness: 'pi' }, { cookie: f.cookie }));
  assert.equal(busyEnsure.sessionId, ensured.sessionId);
  assert.equal((await f.post(`/api/agent/${ensured.sessionId}`, { type: 'abort' }, { cookie: f.cookie })).status, 200);
  const service = f.station.services;
  for (let i = 0; i < 40 && service.sessions.busy(ensured.sessionId); i++) await delay(10);
  const removed = await f.post('/api/lanes/remove', { name: 'lane-b', ifHash: saved.hash }, { cookie: f.cookie });
  assert.deepEqual([removed.status, service.sessions.hosts.has(ensured.sessionId), service.sessions.store.sessions.get(ensured.sessionId)?.archived], [200, false, true]);
  const archived = (await jsonOf(await f.get('/api/lanes/sessions' + `?id=${opened.id}`))).sessions as { id: string; archived: boolean }[];
  assert.deepEqual([archived.map(row => [row.id, row.archived]), (await jsonOf(await f.get('/api/lanes/copies'))).copies.length], [[[ensured.sessionId, true]], 0]);
  assert.equal((await f.post('/api/lanes/sessions', { id: opened.id, harness: 'pi' }, { cookie: f.cookie })).status, 409);
});

test('a workflow session opened by its id alone takes the first harness that can stay off the network', async t => {
  const open = async (harnesses: Harness[]) => {
    const f = await fixture(t, harnesses);
    await f.copy(idA);
    const ask = async () => {
      const response = await f.post('/api/lanes/sessions', { id: idA }, { cookie: f.cookie });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    return { f, ask };
  };
  const none = await (await open(['antigravity'])).ask();
  assert.deepEqual([none.status, none.body.error], [409, '没有可用的 Harness，请先在设置中安装']);

  const { f, ask } = await open(['antigravity', 'codex']);
  const first = await ask();
  assert.deepEqual([first.status, first.body.harness], [200, 'codex']);
  assert.deepEqual(await ask(), first);
  assert.equal(f.station.services.sessions.store.sessions.size, 1);
});

test('a copy waits for the sessions started from it, and takes them along when it goes', async t => {
  const f = await fixture(t), made = await f.workflowSession(), { sessions } = f.station.services;
  await writeFile(join(made.cwd, 'LANE.md'), formatLane({ format: 1, lane: 'lane', summary: '', steps: [] }, ''));
  await sessions.resume(owner, { id: made.sessionId });
  const copy = `${f.origin}/api/lanes/copies/${idA}`, headers = { cookie: f.cookie, origin: f.origin };
  const discard = () => fetch(copy, { method: 'DELETE', headers });
  const write = () => fetch(copy, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ path: 'do.md', content: 'by hand' }) });
  const child = await sessions.startFrom(owner, made.sessionId, { harness: 'claude', text: 'hold' });
  await sessions.deliver(owner, { id: child.id, text: 'hold' });
  for (let i = 0; i < 40 && !f.control.release; i++) await delay(10);
  assert.ok(f.control.release);
  const tried = [await f.post(`/api/lanes/copies/${idA}/save`, {}, { cookie: f.cookie }), await discard(), await write()];
  assert.deepEqual(tried.map(({ status }) => status), [409, 409, 409]);
  assert.equal(existsSync(made.cwd), true);

  f.control.release();
  for (let i = 0; i < 80 && sessions.busy(child.id); i++) await delay(10);
  const gone = await discard();
  assert.equal(gone.status, 200, await gone.text());
  const archived = [made.sessionId, child.id].map(id => sessions.store.sessions.get(id)!.archived);
  assert.deepEqual([archived, existsSync(made.cwd)], [[true, true], false]);
});
