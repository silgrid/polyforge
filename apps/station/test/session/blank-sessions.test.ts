// carries: packages/session/src/store.ts packages/session/src/service/pages.ts apps/station/src/services.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';
import { registeredFolders } from '../fixtures/workspaces.ts';

async function host(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blank-sessions-')));
  const workspace = join(root, 'workspace'), project = join(workspace, 'demo'), state = join(root, 'state');
  await mkdir(project, { recursive: true });
  await mkdir(state, { mode: 0o700 });
  const adapter: Adapter = { available: async () => true, async start({ onEvent, onExit }) {
    return { async prompt() { onEvent({ type: 'agent_settled' }); }, async abort() {}, async answer() {}, close() { setImmediate(() => onExit()); } };
  } };
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'missing') });
  config.pfCalls = await registeredFolders(state, [project]);
  const station = createStation({ config, adapters: { pi: adapter, claude: adapter }, resourceRoots: { cgroup: root, proc: root } });
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  config.origin.port = String((station.server.address() as AddressInfo).port);
  const { origin } = config.origin;
  let cookie = '';
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(origin + path, { method, headers: { origin, cookie, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    assert.equal(response.status, 200, `${method} ${path}: ${response.status}`);
    cookie ||= response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return await response.json() as Record<string, any>;
  };
  await request('POST', '/api/web-auth', { password: 'fixture' });

  const { services } = station, { store } = services.sessions;
  const ticket = { cell: 'demo', project: 'fixture', wi: 'wi_1' };
  const reports: { id: string; auto_name?: string }[][] = [];
  services.hubs.set('demo', { hub: 'demo', root, projectOf: () => undefined, projectsAt: () => ['fixture'], projects: { rowFor: () => undefined },
    directory: () => ({ mappings: [{ cell: 'demo', workspace: project, projects: ['fixture'] }], executions: [{ ...ticket, status: 'active' }],
      butlers: [{ ...ticket, generation: 1, state: 'idle' }] }),
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }) }, reconcile: async () => {} } as never);
  t.after(() => { services.office.detach('demo'); services.hubs.delete('demo'); });
  services.office.attach('demo', { version: () => 2, machine: 'm-one', user: () => 'usr_me', builtin: false, client: {
    async reportAgents({ agents }: { agents: { id: string }[] }) { reports.push(agents); return { refused: [] }; },
    async reportMail() {},
  } as never });
  const lists = async () => {
    await services.office.sync('demo');
    const { sessions } = await request('GET', '/api/sessions') as { sessions: { id: string; blank?: true }[] };
    const { agents } = await request('GET', '/api/local-agents') as { agents: { address: string }[] };
    return (id: string) => [sessions.find(row => row.id === id)?.blank === true, agents.some(row => row.address === `agent:${id}@localhost`),
      reports.at(-1)!.some(row => row.id === id)];
  };
  const made = async (): Promise<string> => (await request('POST', '/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: project })).sessionId;
  return { request, services, store, project, ticket, reports, lists, made };
}

test('a session nothing was said in is marked in the list and left out of every other one, until it is spoken in or named', { timeout: 30_000 }, async t => {
  const { request, services, store, project, ticket, lists, made } = await host(t);
  const spoken = await made(), named = await made(), left = await made(), old = await made();
  store.append(old, { role: 'assistant', content: [{ type: 'text', text: '只有答复' }] });
  const butler = store.create('pi', project, undefined, { kind: 'butler', butler: { ...ticket, generation: 1 } });
  let on = await lists();
  for (const id of [spoken, named, left]) assert.deepEqual(on(id), [true, false, false]);
  assert.deepEqual(on(old), [false, true, true]);
  assert.deepEqual(services.directory.list({ kind: 'user' }, { role: 'butler' }).map(member => member.address), [`agent:${butler.id}@localhost`]);

  await request('POST', `/api/agent/${spoken}`, { type: 'prompt', message: '帮我改' });
  await request('PATCH', `/api/sessions/${named}`, { name: '登录页' });
  on = await lists();
  for (const id of [spoken, named, old]) assert.deepEqual(on(id), [false, true, true]);
  assert.deepEqual(on(left), [true, false, false]);
  assert.equal((await request('POST', '/api/workspaces/deregister', { path: project })).sessions, 4);
});

test('a session of an agent counts from the start, under the name of its agent until its first words', { timeout: 30_000 }, async t => {
  const { request, services, project, reports, lists, made } = await host(t);
  const { saved: reviewId } = await services.sessions.agents.change({ kind: 'user' }, { action: 'draft' });
  await services.sessions.agents.change({ kind: 'user' }, { action: 'draft-change', id: reviewId!, change: { name: '代码审查' } });
  await services.sessions.agents.change({ kind: 'user' }, { action: 'draft-change', id: reviewId!, change: { prompt: '只看不改。' } });
  await services.sessions.agents.change({ kind: 'user' }, { action: 'draft-save', id: reviewId! });
  const opened = async (start: object): Promise<string> =>
    (await request('POST', '/api/agent/new', { type: 'ensure_session', cwd: project, ...start })).sessionId;
  const names = async (id: string) => [(await request('GET', '/api/sessions')).sessions.find((row: { id: string }) => row.id === id).name,
    reports.at(-1)!.find(row => row.id === id)?.auto_name];
  const first = await opened({ agent: reviewId }), plain = await made();
  let on = await lists();
  assert.deepEqual([on(first), on(plain)], [[false, true, true], [true, false, false]]);
  assert.deepEqual([await names(first), await names(plain)], [['代码审查', '代码审查'], ['新会话', undefined]]);

  const switched = await opened({ harness: 'claude', replaces: first });
  await request('DELETE', `/api/sessions/${first}`);
  on = await lists();
  assert.deepEqual([on(first), on(switched)], [[false, false, false], [false, true, true]]);
  assert.deepEqual(await names(switched), ['代码审查', '代码审查']);

  await request('POST', `/api/agent/${switched}`, { type: 'prompt', message: '审查登录页' });
  await lists();
  assert.deepEqual(await names(switched), ['审查登录页', '审查登录页']);
  assert.equal((await request('POST', '/api/workspaces/deregister', { path: project })).sessions, 1);
});
