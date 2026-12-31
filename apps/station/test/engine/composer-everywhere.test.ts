// carries: packages/session/src/service/{pages,handover,workflow-sessions}.ts, packages/session/src/{host,refusals}.ts, packages/execution/src/station/ticket-mail.ts, apps/station/src/{local,services}.ts, apps/station/src/faces/sessions.ts
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workflowAccess, type Harness } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { talkingWorld } from './liaison-world.ts';
import { world as runWorld } from './run-world.ts';
import { switchWorld } from './switch-world.ts';

const T = { timeout: 60_000 };
const copyId = 'wf_0123456789abcdef';
const bundledSkill = fileURLToPath(new URL('../../../../skills/polyforge', import.meta.url));
const catalog = { models: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] };

async function world(t: TestContext) {
  const w = await switchWorld(t, { catalog, given: { skill: bundledSkill, workflowCopyDir: () => copy() } });
  const copy = () => join(w.root, 'state', 'copy');
  mkdirSync(copy(), { recursive: true });
  const sessions = () => w.services.sessions;
  const opened = async (answer: Promise<object>) => (await answer as { sessionId: string }).sessionId;
  const workflow = () => opened(sessions().ensureWorkflowSession(owner, { id: copyId, harness: 'pi' }));
  async function agentDraft() {
    const { saved: draft } = await sessions().agents.change(owner, { action: 'draft' });
    return () => opened(sessions().ensure(owner, { draft }));
  }
  async function skillDraft() {
    await sessions().skills.change(owner, { action: 'draft', id: 'ticket-talk' });
    return () => opened(sessions().ensure(owner, { skill: 'ticket-talk' }));
  }
  const butler = () => w.store().create('pi', w.root, undefined,
    { kind: 'butler', butler: { cell: 'default', project: 'p', generation: 1, wi: 'wi_1' } }).id;
  const liaison = () => opened(sessions().ensure(owner, { agent: 'liaison' }));
  const options = async (id: string) => (await w.command(id, { type: 'get_harness_options' })).value;
  const named = async (id: string) => (await w.page('GET', '/api/sessions/{id}/agents', { id })).value;
  return { ...w, get services() { return w.services; }, copy, workflow, agentDraft, skillDraft, butler, liaison, options, named };
}

test('a workflow session writes a letter and reads the answer', T, async t => {
  const w = await world(t), friend = await w.session('claude', '同事'), flow = await w.workflow();
  await w.round(flow, '开始', '好');
  const sent = await w.ask(flow, friend, '登录页谁在改');
  assert.equal(sent.code, 0, sent.stderr);
  await w.heard(friend, /登录页谁在改/);
  const letter = w.latest(friend).prompts.at(-1)!;
  assert.doesNotMatch(letter, /不在了/);
  const id = /\[local message id=(\S+)/.exec(letter)![1]!;
  const answered = await w.pf(friend, ['msg', 'reply', id, '--text', '我在改']);
  assert.equal(answered.code, 0, answered.stderr);
  w.latest(friend).settle();
  await w.heard(flow, /我在改/);
});

async function runningWorkflowSession(w: Awaited<ReturnType<typeof runWorld>>) {
  const { sessions } = w.services;
  const { id } = sessions.store.create('pi', w.ws, undefined, { kind: 'workflow', workflow: { id: copyId } });
  await sessions.resume(owner, { id });
  return id;
}

test('no other session finds a workflow session', { timeout: 120_000 }, async t => {
  const w = await runWorld(t), friend = await w.session('同事'), flow = await runningWorkflowSession(w);
  assert.ok(!(await w.ok(friend, 'agent', 'list')).includes(flow));
  for (const from of [friend, undefined]) {
    for (const to of [`agent:${flow}@localhost`, `session:${flow}`]) {
      const { code, stderr } = await w.pf(from, 'msg', 'send', '--to', to, '--text', '直接写');
      assert.notEqual(code, 0, to);
      assert.match(stderr, /CORE-404: No local agent matches the selector\./, to);
    }
  }
  assert.deepEqual(w.heard(flow), []);
});

test('a workflow session starts an agent and hears its result', T, async t => {
  const w = await world(t), flow = await w.workflow();
  await w.round(flow, '开始', '好');
  const child = await w.start(flow, '--harness', 'claude', '--text', '看改动');
  assert.deepEqual([w.row(child).access!.network, w.row(child).cwd], ['off', w.copy()]);
  w.latest(child).say('没有问题。');
  w.latest(child).settle();
  await w.heard(flow, /没有问题/);
});

test('a workflow session neither starts a workflow nor claims a ticket', { timeout: 120_000 }, async t => {
  const w = await runWorld(t), ticket = w.ticket(), flow = await runningWorkflowSession(w);
  for (const args of [['workflow', 'start', 'note'], ['workflow', 'stop', 'run_1'],
    ['submit', ticket, '--allow-no-acceptance'], ['submit', ticket, '--session', '--allow-no-acceptance']]) {
    const { code, stderr } = await w.pf(flow, ...args);
    assert.notEqual(code, 0, args.join(' '));
    assert.match(stderr, /403.*工作流编辑会话不能开工作流，也不能认领工单。/s, args.join(' '));
  }
  assert.equal(w.tickets.get(ticket)!.status, 'ready');
  assert.deepEqual(w.runs.list(), []);
});

test('the workflow, agent and skill editing sessions change the harness and stay the one of their draft', T, async t => {
  const w = await world(t);
  const kinds = [
    { open: w.workflow, rules: undefined },
    { open: await w.agentDraft(), rules: /智能体编辑会话/ },
    { open: await w.skillDraft(), rules: /技能编辑会话/ },
  ];
  const now: { open(): Promise<string>; id: string }[] = [];
  for (const { open, rules } of kinds) {
    const old = await open(), { cwd, access, kind, workflow } = w.row(old);
    await w.round(old, '开始', '好');
    assert.equal((await w.options(old)).switchRefused, undefined);
    const next = await w.switched(old, '接着', 'codex'), row = w.row(next);
    assert.notEqual(next, old);
    assert.deepEqual([row.cwd, row.access, row.kind, row.workflow], [cwd, access, kind, workflow]);
    if (rules) assert.match(w.latest(next).agentPrompt!, rules);
    else assert.deepEqual(row.access, workflowAccess('full'));
    assert.match(w.latest(next).carried!, /开始/);
    assert.equal(await open(), next);
    assert.equal(w.listed().some(({ id }) => id === old || id === next), false);
    w.latest(next).settle();
    now.push({ open, id: next });
  }
  assert.deepEqual(w.services.sessions.workflowBindings(owner), [{ id: copyId, sessionId: now[0]!.id }]);
  await w.restart({ stop: true });
  for (const { open, id } of now) assert.equal(await open(), id);
});

test('an editing session with nothing said yet changes too', T, async t => {
  const w = await world(t);
  for (const open of [w.workflow, await w.agentDraft(), await w.skillDraft()]) {
    const next = await w.switched(await open(), '第一句', 'codex');
    assert.deepEqual([await open(), w.latest(next).prompts], [next, ['第一句']]);
    w.latest(next).settle();
  }
});

test('a workflow session refuses a harness that cannot stay off the network', T, async t => {
  const w = await world(t), flow = await w.workflow();
  await w.round(flow, '开始', '好');
  const { status, value } = await w.send(flow, '接着', 'antigravity');
  assert.deepEqual([status, value.accepted, value.reason], [409, false, 'not-switched']);
  assert.match(String(value.error), /这个会话不能联网.*Antigravity 做不到/);
  assert.equal(await w.workflow(), flow);
});

test('the liaison goes on in another harness and reads each letter once', T, async t => {
  const w = await talkingWorld(t), first = await w.arrives('第一封'), old = w.liaison()!;
  const row = (id: string) => w.services.sessions.store.sessions.get(id)!;
  const before = row(old).harness, other: Harness = before === 'codex' ? 'claude' : 'codex';
  w.settleAll();
  await w.eventually(() => assert.equal(w.services.sessions.hosts.get(old)!.status().running, false));
  await w.services.sessions.command(owner, { session: row(old), input: { type: 'prompt', message: '接着', harness: other },
    images: [], sendId: 'send-one', verify() {}, admitWrite() {} });
  const next = w.liaison()!;
  assert.notEqual(next, old);
  assert.deepEqual([row(next).harness, w.row(next).onDuty, w.row(next).outdated], [other, true, undefined]);
  assert.match(w.latest(next).agentPrompt!, /联络员/);
  w.settleAll();
  const second = await w.arrives('第二封'), told = [...w.told(old), ...w.told(next)];
  assert.deepEqual([first, second].map(id => told.filter(text => text.includes(id)).length), [1, 1]);
  assert.equal(row(await w.restartLiaison(next)).harness, before);
});

test('what a session cannot change says the same when asked and when tried', T, async t => {
  const w = await world(t), own = await w.session(), workflow = await w.workflow(), butler = w.butler();
  const liaison = await w.liaison(), started = await w.start(own, '--harness', 'pi', '--text', '看改动');
  for (const [id, why] of [[butler, '它用哪个 Harness 写在工作流里，这里不能换。'], [started, '这个会话是派出来的，不能换 Harness。']] as const) {
    const { status, value } = await w.send(id, '接着做', 'codex');
    assert.deepEqual([status, value.reason, value.error], [409, 'not-switched', why]);
    assert.equal((await w.options(id)).switchRefused, why);
  }
  for (const id of [own, workflow, liaison]) assert.equal((await w.options(id)).switchRefused, undefined);

  const permissions = (id: string, method: string, body?: object) => w.page(method, '/api/sessions/{id}/permissions', { id, body });
  for (const [id, why] of [[workflow, '工作流编辑会话只能改自己的副本，权限不能换。'], [butler, '它的权限写在工作流里，这里只能看。'],
    [liaison, '联络员只能看，权限不能改。']] as const) {
    const { status, value } = await permissions(id, 'GET');
    assert.deepEqual([status, value.presets, value.reason], [200, [], why]);
    for (const body of [{ access: null }, { unknown: true }]) {
      const tried = await permissions(id, 'POST', body);
      assert.deepEqual([tried.status, tried.value.error], [409, why]);
    }
  }
  assert.notDeepEqual((await permissions(own, 'GET')).value.presets, []);

  for (const id of [started, liaison]) {
    const { refused } = await w.named(id);
    const { code, stderr } = await w.pf(id, ['agent', 'start', '--agent', 'review', '--text', '看']);
    assert.notEqual(code, 0);
    assert.ok(typeof refused === 'string' && stderr.includes(refused), `${refused}\n${stderr}`);
  }
});

test('the reason stays after the model is changed', T, async t => {
  const w = await world(t), started = await w.start(await w.session(), '--harness', 'claude', '--text', '看改动');
  w.latest(started).settle();
  w.latest(started).exit();
  await w.eventually(() => assert.equal(w.services.sessions.busy(started), false));
  const { switchRefused } = await w.options(started);
  const changed = await w.command(started, { type: 'set_harness_options', change: { model: { id: 'two' } } });
  assert.equal(changed.status, 200, JSON.stringify(changed.value));
  assert.deepEqual([changed.value.requested, changed.value.switchRefused], [{ model: { id: 'two' } }, switchRefused]);
  assert.equal(switchRefused, '这个会话是派出来的，不能换 Harness。');
});

test('every agent but the liaison can be named, and a session that starts none says why', T, async t => {
  const w = await world(t), own = await w.session(), quiet = await w.makeAgent({ name: '只给我用', note: '不让会话自己派', prompt: '看。' });
  const all = w.services.sessions.agents.read().agents.filter(({ id }) => id !== 'liaison');
  assert.equal(all.find(({ id }) => id === quiet)!.callable, undefined);
  const everyone = { agents: all.map(({ id, name, note }) => ({ id, name, note })) };
  for (const id of [own, await w.workflow(), await (await w.agentDraft())()]) assert.deepEqual(await w.named(id), everyone);
  const started = await w.start(own, '--harness', 'pi', '--text', '看改动');
  for (const [id, refused] of [
    [w.butler(), '这里的活由工作流派，不能另派智能体。'],
    [started, '这个会话是别的会话派出来的，不能再派别人。自己做，或者在回答里写明要派什么。'],
    [await w.liaison(), '联络员不开新会话。留给用户，告诉他要做什么。'],
  ] as const) assert.deepEqual(await w.named(id), { agents: [], refused });
});
