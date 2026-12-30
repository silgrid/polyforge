// carries: packages/session/src/agents.ts packages/session/src/service/pages.ts packages/session/src/host.ts packages/messaging/src/progress.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { owner } from '../../src/services.ts';
import { liaisonWorld } from './liaison-world.ts';

const T = { timeout: 30_000 };
const agent = 'liaison';

test('there is one, in the directory of the host, from wherever it is opened', T, async t => {
  const w = await liaisonWorld(t), open = (cwd: string) => w.services.sessions.ensure(owner, { agent, cwd });
  const first = await open(w.app), second = await open(w.other);
  assert.deepEqual([first.cwd, second.sessionId, w.liaison()], [w.root, first.sessionId, first.sessionId]);
  const session = w.services.sessions.store.sessions.get(first.sessionId)!;
  assert.deepEqual([session.access!.files, w.services.sessions.publicSessions()(session)], ['read-only', true]);
  await w.restart({ stop: true });
  assert.equal((await w.services.sessions.ensure(owner, { agent, cwd: w.side })).sessionId, first.sessionId);
});

test('only its models are the user\'s: its access, being public, being on duty and being there are not', T, async t => {
  const w = await liaisonWorld(t), { sessions } = w.services, { sessionId: id } = await sessions.ensure(owner, { agent });
  const change = (input: object) => sessions.agents.change(owner, input as never);
  for (const setting of [{ public: false }, { onDuty: false }, { callable: true }, { handover: { auto: false } }, { picks: { access: 'allow-all' } }]) {
    await assert.rejects(change({ action: 'change', id: agent, change: setting }), /联络员只能改用哪些模型/, JSON.stringify(setting));
  }
  await assert.rejects(change({ action: 'delete', id: agent }), /联络员只能改用哪些模型/);
  await assert.rejects(sessions.patch(owner, { id, public: false }), /不能改/);
  await assert.rejects(sessions.erase(owner, { id, removeWorktrees: false }), /不能删除/);
  await assert.rejects(sessions.hostFor(sessions.store.sessions.get(id)!).configurePermissions({ autonomy: 'full', files: 'full', network: 'open', confirm: [], deny: [] } as never, () => {}), /不能改/);
  const models = [{ harness: 'codex' as const }, { harness: 'claude' as const }];
  const { liaison } = await change({ action: 'change', id: agent, change: { picks: { models } } });
  assert.deepEqual(liaison, { models });
  w.absent.add('codex');
  await sessions.patch(owner, { id, archived: true });
  const next = sessions.store.sessions.get((await sessions.ensure(owner, { agent })).sessionId)!;
  assert.deepEqual([next.id === id, next.harness, next.access!.files], [false, 'claude', 'read-only']);
});

test('nobody is sent to it by name or id, and it is on no list of agents', T, async t => {
  const w = await liaisonWorld(t), parent = await w.session(w.app, '在做的');
  await w.services.sessions.resume(owner, { id: parent });
  for (const name of ['联络员', agent]) {
    const { code, stderr } = await w.pf(parent, ['agent', 'start', '--agent', name, '--text', '查一下']);
    assert.notEqual(code, 0);
    assert.match(stderr, /没有智能体/);
  }
  assert.deepEqual([w.services.sessions.agents.read().agents, w.services.sessions.templates().agents, w.latest(parent).agents ?? []]
    .map(rows => rows.some(({ id }) => id === agent)), [false, false, false]);
  assert.equal(w.liaison(), undefined);
});

test('AIHub knows it while this host is the primary one, in each project that is bound, and one of it after a change of session', T, async t => {
  const w = await liaisonWorld(t), { red } = w.hubs;
  await w.turn();
  await w.write('在吗');
  await w.turn();
  const id = w.liaison()!, there = () => [...red.agents.values()].filter(({ name, machine, closed }) => name === '联络员' && machine === 'm-one' && !closed);
  await w.reads(id, 'id=came:red:');
  await w.turn();
  assert.deepEqual(there().map(row => [row.id, row.projects, row.public]), [[id, ['demo', 'secret'], true]]);
  assert.equal(w.services.projectsOf(id).length, 2);
  red.primary.set('usr_1', 'm-spare');
  await w.turn();
  await w.turn();
  assert.deepEqual(there(), []);
  red.primary.set('usr_1', 'm-one');
  await w.turn();
  const { store } = w.services.sessions, next = store.create('claude', w.root, { agent: store.sessions.get(id)!.agent, public: true });
  store.update(next, { title: '联络员', firstMessage: '接着值守' });
  store.update(store.sessions.get(id)!, { handedTo: next.id, archived: true });
  await w.turn();
  await w.turn();
  assert.deepEqual([w.liaison(), there().map(row => row.id)], [next.id, [next.id]]);
});

test('one who writes to it is not told that it did not answer, nor what it said', T, async t => {
  const w = await liaisonWorld(t);
  await w.turn();
  await w.write('在吗');
  await w.turn();
  const id = w.liaison()!;
  await w.reads(id, 'id=came:red:');
  await w.turn();
  const direct = await w.write('直接问你', { to: id });
  await w.turn();
  await w.reads(id, `id=${direct}`);
  const session = w.latest(id);
  session.echo();
  session.say('张三问的，我转给别人');
  session.settle();
  await w.turn();
  assert.deepEqual([w.hubs.red.posts.filter(row => row.from_agent !== `agent:${w.mate}`), w.services.progress.letters('red')], [[], []]);
  assert.ok((await w.unhandled()).includes('直接问你'));
});

test('an AIHub hears its name and nothing of what it was asked first', T, async t => {
  const w = await liaisonWorld(t), { red, blue } = w.hubs;
  await w.turn();
  const id = w.liaison()!;
  await w.reads(id, '去了解一下项目');
  for (const hub of ['blue', 'red', 'blue'] as const) await w.turn(hub);
  for (const hub of [red, blue]) assert.deepEqual([hub.agents.get(id)!.name, hub.agents.get(id)!.auto_name], ['联络员', undefined]);
});

test('no second one is made in its place, and it is not removed while it is still empty', T, async t => {
  const w = await liaisonWorld(t), { sessions } = w.services, { sessionId: id } = await sessions.ensure(owner, { agent });
  await assert.rejects(sessions.ensure(owner, { harness: 'claude', cwd: w.app, replaces: id }), /联络员/);
  assert.throws(() => sessions.removeUnused(owner, { id }), /联络员不能删除/);
  assert.equal(w.liaison(), id);
});
