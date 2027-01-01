// carries: packages/session/src/service/sharing.ts packages/session/src/fork.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../src/adapters/types.ts';
import { forkSession, presets, sessions } from '../index.ts';

const owner = { kind: 'user' } as const;
const ticket = { cell: 'default', project: 'demo', wi: 'wi_1' };
const adapter: Adapter = {
  available: async () => true,
  start: async () => ({ async prompt() {}, async abort() {}, async answer() {}, async close() {} }),
};

function host(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'session-sharing-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const world = { byDefault: true };
  const open = () => sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter }, publicByDefault: () => world.byDefault });
  const file = (id: string) => join(state, 'sessions', id, 'meta.json');
  const saved = (id: string) => JSON.parse(readFileSync(file(id), 'utf8'));
  const save = (id: string, change: object) => writeFileSync(file(id), JSON.stringify({ ...saved(id), ...change }));
  return { state, world, open, saved, save };
}

const listed = (service: ReturnType<typeof sessions>) =>
  Object.fromEntries(service.rows(owner).sessions.map(row => [row.id, row.public === true]));

test('a new session follows its host; one set on its own does not, until it is set back to what the host says', async t => {
  const { state, world, open, saved } = host(t);
  let service = open();
  const [follows, own] = [service.store.create('pi', state).id, service.store.create('pi', state).id];
  assert.deepEqual(listed(service), { [follows]: true, [own]: true });

  const set = async (id: string, to: boolean) => (await service.patch(owner, { id, public: to })).public === true;
  assert.equal(await set(own, false), false);
  assert.deepEqual([saved(follows).public, saved(own).public], ['host', false]);
  world.byDefault = false;
  assert.deepEqual(listed(service), { [follows]: false, [own]: false });
  assert.equal(await set(own, true), true);
  assert.equal(saved(own).public, true);
  service = open();
  assert.deepEqual(listed(service), { [follows]: false, [own]: true });
  world.byDefault = true;
  assert.deepEqual(listed(service), { [follows]: true, [own]: true });

  await set(own, false);
  await set(own, true);
  assert.equal(saved(own).public, 'host');
  world.byDefault = false;
  assert.deepEqual(listed(service), { [follows]: false, [own]: false });
});

test('what an older host started and left public is made private once; what the user opens after that stays', async t => {
  const { state, world, open, save } = host(t), file = join(state, 'started-private');
  let service = open();
  const [mine, follows, set, chosen] = Array.from({ length: 4 }, () => service.store.create('pi', state).id) as [string, string, string, string];
  save(follows, { startedBy: mine }); save(set, { startedBy: mine, public: true }); save(chosen, { public: true });
  rmSync(file);
  service = open();
  assert.deepEqual(listed(service), { [mine]: true, [follows]: false, [set]: false, [chosen]: true });
  await service.patch(owner, { id: follows, public: true });
  world.byDefault = false;
  await service.patch(owner, { id: set, public: true });
  world.byDefault = true;
  service = open();
  assert.deepEqual(listed(service), { [mine]: true, [follows]: true, [set]: true, [chosen]: true });
});

test('a session of an older host stays private, and follows the host once its menu says the same', async t => {
  const { state, world, open, save } = host(t);
  let service = open();
  const { id } = service.store.create('pi', state);
  save(id, { public: undefined });
  service = open();
  assert.deepEqual(listed(service), { [id]: false });
  service = open();
  assert.deepEqual(listed(service), { [id]: false });

  await service.patch(owner, { id, public: true });
  assert.deepEqual(listed(service), { [id]: true });
  world.byDefault = false;
  assert.deepEqual(listed(service), { [id]: false });
});

test('a fork is as public as its source', async t => {
  const { state, open, save, saved } = host(t);
  const home = process.env.HOME;
  process.env.HOME = state;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const project = join(state, '.claude', 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const transcript = readFileSync(new URL('../src/adapters/fixtures/claude-fork.jsonl', import.meta.url), 'utf8').replaceAll('@CWD@', state);
  const first = open();
  const sources = ([['host', 'host'], [true, true], [false, false], [undefined, false]] as const).map(([value, want]) => {
    const { id } = first.store.create('claude', state);
    writeFileSync(join(project, `${id}.jsonl`), transcript.replaceAll('@SESSION@', id));
    first.store.append(id, { role: 'user', content: [{ type: 'text', text: '第一问\n原样' }] }, 'first');
    save(id, { public: value });
    return { id, want };
  });
  const service = open();
  for (const { id, want } of sources) {
    const child = await forkSession(service.store, service.store.sessions.get(id)!, 'first', () => {});
    assert.equal(saved(child.id).public, want);
  }
});

test('a fork of an agent\'s session is that agent\'s too, with the prompt and the permission its source has, and no one started it; it is not on duty', async t => {
  const { state, open, saved } = host(t);
  const home = process.env.HOME;
  process.env.HOME = state;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const project = join(state, '.claude', 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const service = open();
  const id = (await service.agents.change(owner, { action: 'draft' })).saved!;
  await service.agents.change(owner, { action: 'draft-change', id, change: { name: '代码审查' } });
  await service.agents.change(owner, { action: 'draft-change', id, change: { prompt: '只看不改。' } });
  await service.agents.change(owner, { action: 'draft-save', id });
  const agent = { id, name: '代码审查', prompt: '只看不改。' };
  const source = service.store.create('claude', state, { agent, access: presets.look });
  await service.agents.change(owner, { action: 'change', id, change: { onDuty: true } } as never);
  service.store.update(source, { startedBy: 'other' });
  writeFileSync(join(project, `${source.id}.jsonl`), readFileSync(new URL('../src/adapters/fixtures/claude-fork.jsonl', import.meta.url), 'utf8')
    .replaceAll('@CWD@', state).replaceAll('@SESSION@', source.id));
  service.store.append(source.id, { role: 'user', content: [{ type: 'text', text: '第一问\n原样' }] }, 'first');
  const child = await forkSession(service.store, source, 'first', () => {});
  assert.deepEqual([saved(child.id).agent, saved(child.id).access, saved(child.id).startedBy], [agent, presets.look, undefined]);
  assert.deepEqual(service.rows(owner).sessions.filter(row => 'onDuty' in row).map(row => row.id), [source.id]);
});

test('a fork of a started session gets the list of agents, without its own', async t => {
  const { state } = host(t), told = new Map<string, string[]>();
  const home = process.env.HOME;
  process.env.HOME = state;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const project = join(state, '.claude', 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const claude: Adapter = { ...adapter, start: async input => {
    told.set(input.id, (input.agents ?? []).map(({ id }) => id));
    return await adapter.start(input);
  } };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude } });
  const make = async (name: string) => {
    const id = (await service.agents.change(owner, { action: 'draft' })).saved!;
    await service.agents.change(owner, { action: 'draft-change', id, change: { name } });
    await service.agents.change(owner, { action: 'draft-change', id, change: { prompt: '做。' } });
    await service.agents.change(owner, { action: 'draft-change', id, change: { callable: true } });
    await service.agents.change(owner, { action: 'draft-save', id });
    return id;
  };
  const [coderId, reviewId, planId, debugId] = [await make('写代码'), await make('代码审查'), await make('审方案'), await make('排查问题')];
  const source = service.store.create('claude', state, { agent: { id: reviewId, name: '代码审查', prompt: '只看不改。' }, startedBy: 'other' });
  writeFileSync(join(project, `${source.id}.jsonl`), readFileSync(new URL('../src/adapters/fixtures/claude-fork.jsonl', import.meta.url), 'utf8')
    .replaceAll('@CWD@', state).replaceAll('@SESSION@', source.id));
  service.store.append(source.id, { role: 'user', content: [{ type: 'text', text: '第一问\n原样' }] }, 'first');
  const child = await forkSession(service.store, source, 'first', () => {});
  for (const session of [source, child]) await service.command(owner, { session, input: { type: 'prompt', message: '开始' }, images: [], verify() {}, admitWrite() {} });
  assert.deepEqual([told.get(source.id), told.get(child.id)], [[], [coderId, planId, debugId]]);
});

test('a session that replaces an empty one, for another harness, is as public as it was set', async t => {
  const { state, world, open, save, saved } = host(t);
  const first = open();
  const old = ([['host', 'host'], [true, true], [false, false], [undefined, false]] as const)
    .map(([value, want]) => ({ id: first.store.create('pi', state).id, value, want }));
  for (const { id, value } of old) save(id, { public: value });
  const service = open();
  for (const { id, want } of old) {
    const { sessionId } = await service.ensure(owner, { harness: 'claude', cwd: state, replaces: id });
    assert.equal(saved(sessionId).public, want);
  }
  world.byDefault = false;
  const { sessionId } = await service.ensure(owner, { harness: 'claude', cwd: state, replaces: old[1]!.id });
  assert.equal(listed(service)[sessionId], true);
  assert.equal(saved((await service.ensure(owner, { harness: 'claude', cwd: state })).sessionId).public, 'host');
});

test("a ticket's butler follows the host, and keeps its own setting in the sessions after it", async t => {
  const { state, world, open, save, saved } = host(t);
  let service = open();
  const start = (generation: number) => service.start(owner, { harness: 'pi', cwd: state, butler: { ...ticket, generation },
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'token' } } });
  assert.equal(service.butlerPublic(ticket), true);
  const first = await start(1);
  assert.deepEqual([saved(first.id).public, service.butlerPublic(ticket)], [undefined, true]);
  world.byDefault = false;
  assert.equal(service.butlerPublic(ticket), false);
  await service.patch(owner, { id: first.id, public: true });
  assert.equal(service.butlerPublic(ticket), true);

  await service.stop(owner, { id: first.id });
  service.store.update(service.store.sessions.get(first.id)!, { archived: true });
  const second = await start(2);
  assert.deepEqual([second.public, service.butlerPublic(ticket), service.butlerPublic({ ...ticket, wi: 'wi_2' })], [true, true, false]);
  service = open();
  assert.equal(service.butlerPublic(ticket), true);
  save(second.id, { public: false });
  world.byDefault = true;
  service = open();
  assert.deepEqual([service.butlerPublic(ticket), service.rows(owner).sessions.length], [false, 0]);
});

test('a step and a workflow session are never public', async t => {
  const { state, open } = host(t);
  const service = open();
  const step = service.store.stage('pi', state, undefined, undefined, 'step').publish();
  const workflow = service.store.create('pi', state, undefined, { kind: 'workflow', workflow: { id: 'wf_0123456789abcdef' } });
  for (const session of [step, workflow]) {
    assert.equal(service.publicSessions()(session), false);
    await assert.rejects(service.patch(owner, { id: session.id, public: true }), /步骤会话和工作流会话不能公开。/);
  }
});
