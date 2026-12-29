// carries: apps/station/src/engine/routes.ts packages/session/src/service/pages.ts packages/messaging/src/mailbox/index.ts
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';

const ownTask = '主人的会话派给你的活。在你的权限内直接做，不用再问主人同不同意。\n', letter = '主人的会话发来的信。\n';

test('a session starts an agent in its own directory, with the agent\'s prompt and permission, and its task', { timeout: 30_000 }, async t => {
  const { root, services, session, pf, latest } = await agentWorld(t);
  const parent = await session();
  const { code, stdout } = await pf(parent, ['agent', 'start', '--agent', '代码审查', '--harness', 'pi', '--text', '看登录超时的改动：git diff main。重点看重试。']);
  assert.equal(code, 0);
  const [, id] = /^started 代码审查 \(pi\) agent:([0-9a-f-]+)@localhost\n/.exec(stdout)!;
  assert.match(stdout, new RegExp(`不用等，也不用查。追问：pf msg send --to agent:${id}@localhost --text "…"\\n$`));
  const child = services.sessions.store.sessions.get(id!)!;
  assert.deepEqual([child.harness, child.cwd, child.startedBy, child.access, child.title], ['pi', root, parent, presets.look, '看登录超时的改动']);
  assert.match(latest(id!).agentPrompt!, /^你负责审查代码，只看不改。/);
  const [prompt] = latest(id!).prompts;
  assert.ok(prompt!.includes(`own=yes name="修登录超时"]\n${ownTask}看登录超时的改动：git diff main。重点看重试。\n\n做完把结论写成你的最后一段回答`), prompt);
  assert.ok(!prompt!.includes('pf msg reply'));
  assert.equal(services.sessions.rows(owner).sessions.find(row => row.id === id)!.startedBy, parent);
});

test('the agent is found by name or id, what the command names wins, and --harness alone opens an ordinary session', { timeout: 30_000 }, async t => {
  const { services, agents, session, start } = await agentWorld(t);
  const parent = await session(), rows = services.sessions.store.sessions;
  const { saved } = agents.change({ action: 'create', agent: { name: '写测试', note: '', prompt: '补测试。', harness: 'claude', model: { id: 'opus' }, effort: 'high' } });
  const own = rows.get(await start(parent, '--agent', saved!, '--text', '一'))!;
  assert.deepEqual([own.harness, own.agent!.name, own.requested], ['claude', '写测试', { model: { id: 'opus' }, effort: 'high' }]);
  const chosen = rows.get(await start(parent, '--agent', '写测试', '--model', 'sonnet', '--effort', 'low', '--text', '二'))!;
  assert.deepEqual(chosen.requested, { model: { id: 'sonnet' }, effort: 'low' });
  const moved = rows.get(await start(parent, '--agent', '写测试', '--harness', 'codex', '--text', '三'))!;
  assert.deepEqual([moved.harness, moved.requested], ['codex', undefined]);
  const plain = rows.get(await start(parent, '--harness', 'codex', '--text', '四'))!;
  assert.deepEqual([plain.harness, plain.agent, plain.startedBy], ['codex', undefined, parent]);
});

test('what cannot start an agent says why, and Antigravity is refused with an agent or without', { timeout: 30_000 }, async t => {
  const { root, services, agents, session, start, pf } = await agentWorld(t);
  const parent = await session(), { store } = services.sessions, before = store.sessions.size;
  const refused = async (from: string | undefined, args: string[], words: RegExp) => {
    const { code, stderr } = await pf(from, ['agent', 'start', ...args]);
    assert.notEqual(code, 0);
    assert.match(stderr, words);
  };
  await refused(undefined, ['--agent', '代码审查', '--text', '看'], /只有会话里能派智能体。/);
  await refused(parent, ['--agent', '审查', '--text', '看'], /没有智能体「审查」。现在有：代码审查（只看不改，把问题列出来）；排查问题（.*）；写文档（.*）/);
  await refused(parent, ['--text', '看'], /写明 --agent 或 --harness。现在有：代码审查/);
  await refused(parent, ['--agent', '代码审查', '--text', ' '], /--text 要写明任务/);
  await refused(parent, ['--harness', 'cursor', '--text', '看'], /没有这个 Harness：cursor/);
  await refused(parent, ['--agent', '代码审查', '--harness', 'pi', '--model', '没有服务商', '--text', '看'], /模型或 Effort 写得不对。/);
  await refused(parent, ['--agent', '代码审查', '--effort', 'enormous', '--text', '看'], /模型或 Effort 写得不对。/);
  for (const args of [['--harness', 'antigravity'], ['--agent', '代码审查', '--harness', 'antigravity']]) {
    await refused(parent, [...args, '--text', '看'], /派出去的会话现在支持 Pi、Claude Code 和 Codex，不支持 Antigravity。/);
  }
  const { saved } = agents.change({ action: 'create', agent: { name: '代码审查', note: '', prompt: '另一个。' } });
  await refused(parent, ['--agent', '代码审查', '--text', '看'], new RegExp(`有几个「代码审查」，写编号。代码审查（review）；代码审查（${saved}）`));
  for (const other of [store.create('pi', root, undefined, { kind: 'workflow', workflow: { id: 'wf_0123456789abcdef' } }),
    store.create('pi', root, undefined, { kind: 'butler', butler: { cell: 'default', project: 'p', generation: 1, wi: 'wi_1' } })]) {
    await refused(other.id, ['--agent', 'review', '--text', '看'], /AUTH-403/);
  }
  assert.equal(store.sessions.size, before + 2, 'a refusal leaves no session behind');
  await refused(await start(parent, '--agent', 'review', '--text', '看'), ['--agent', 'review', '--text', '看'], /你是别的会话派出来的，不能再派别人。/);
});

test('a session whose harness does not start keeps its place, and the command says the task did not arrive', { timeout: 30_000 }, async t => {
  const { services, session, broken, pf } = await agentWorld(t);
  const parent = await session();
  broken.add('codex');
  const { code, stderr } = await pf(parent, ['agent', 'start', '--harness', 'codex', '--text', '跑测试']);
  assert.notEqual(code, 0);
  assert.match(stderr, /会话开了，任务没送进去：.*Could not start the session runtime/);
  assert.deepEqual(services.sessions.rows(owner).sessions.map(row => [row.harness, row.startedBy]), [['codex', parent], ['claude', undefined]]);
});

test('a started session is held to the stricter of both permissions and shares what its starter shares', { timeout: 30_000 }, async t => {
  const { services, session, start } = await agentWorld(t);
  const parent = await session(), { store } = services.sessions;
  store.update(store.sessions.get(parent)!, { access: { ...presets.look, deny: ['push'] } });
  const child = store.sessions.get(await start(parent, '--agent', 'docs', '--text', '写'))!;
  assert.deepEqual([child.access, child.public], [{ ...presets.look, deny: ['push'] }, 'host']);
});

test("a public session's task is an ordinary letter, and so is a later one, going by what the session is when it sends", { timeout: 30_000 }, async t => {
  const { services, session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session();
  await services.sessions.patch(owner, { id: parent, public: true });
  const id = await start(parent, '--agent', 'review', '--text', '看改动');
  assert.ok(latest(id).prompts[0]!.includes(`${letter}看改动\n\n做完把结论写成你的最后一段回答`), latest(id).prompts[0]);
  latest(id).say('没有问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
  await services.sessions.patch(owner, { id: parent, public: false });
  await ask(parent, id, '再看测试');
  assert.ok(latest(id).prompts[1]!.includes(`${ownTask}再看测试\n`));
  latest(id).settle();
  await services.sessions.patch(owner, { id: parent, public: true });
  await ask(parent, id, '再看文档');
  assert.ok(latest(id).prompts[2]!.includes(`${letter}再看文档\n`));
});

test('archiving a session archives the ones it started and stops them, and bringing it back brings back only it', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results } = await agentWorld(t);
  const parent = await session(), other = await session(), { sessions } = services;
  const running = await start(parent, '--agent', 'review', '--text', '看'), done = await start(parent, '--harness', 'codex', '--text', '跑'),
    elsewhere = await start(other, '--agent', 'review', '--text', '看');
  latest(done).settle();
  await delay(50);
  await sessions.patch(owner, { id: parent, archived: true });
  const archived = () => sessions.rows(owner).sessions.filter(row => row.archived).map(row => row.id).sort();
  assert.deepEqual(archived(), [parent, running, done].sort());
  assert.equal(sessions.hosts.get(running)!.status().running, false);
  assert.equal(sessions.hosts.get(elsewhere)!.status().running, true);
  await delay(50);
  assert.equal(results(parent).length, 1, 'only what was finished before');
  await sessions.patch(owner, { id: parent, archived: false });
  assert.deepEqual(archived(), [running, done].sort());
});

test('deleting a session keeps the ones it started, whose answer goes to the owner once', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看');
  await services.sessions.erase(owner, { id: parent, removeWorktrees: false });
  latest(id).say('没有问题。');
  latest(id).settle();
  assert.deepEqual(services.sessions.rows(owner).sessions.map(row => [row.id, row.archived]), [[id, false]]);
  const told = () => services.mailbox.lettersIn('user:owner@localhost').map(({ text }) => text);
  await eventually(() => assert.deepEqual(told(), ['没有问题。']));
  const next = await restart();
  await delay(100);
  assert.deepEqual(next.mailbox.lettersIn('user:owner@localhost').map(({ text }) => text), ['没有问题。']);
});

test('a session hands over an agent as a draft; what is wrong is refused, and a terminal can do it too', { timeout: 30_000 }, async t => {
  const { root, services, session, pf } = await agentWorld(t);
  const dir = join(root, 'scratch', 'daishen');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'prompt.md'), '你负责审查。');
  await writeFile(join(dir, 'agent.json'), '{"name": "代审", "access": "root"}');
  const parent = await session(), bad = await pf(parent, ['agent', 'draft', './scratch/daishen']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /没有这个权限档：root。/);
  assert.deepEqual(services.sessions.agents.read().drafts, []);
  await writeFile(join(dir, 'agent.json'), '{"name": "代审", "access": "look"}');
  for (const from of [parent, undefined]) {
    const { code, stdout, stderr } = await pf(from, ['agent', 'draft', './scratch/daishen']);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /^草稿已放好：代审。/);
  }
  assert.deepEqual(services.sessions.agents.read().drafts!.map(({ name, prompt, access, fresh }) => [name, prompt, access, fresh]),
    Array(2).fill(['代审', '你负责审查。', 'look', true]));
});

test('the session that edits an agent is on no list, and still starts another agent and hears its answer', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, eventually, pf } = await agentWorld(t);
  const parent = await session(), { sessions } = services;
  const { saved: draft } = await sessions.agents.change(owner, { action: 'draft' });
  const { sessionId: editing } = await sessions.ensure(owner, { type: 'ensure_session', draft }) as { sessionId: string };
  await sessions.command(owner, { session: sessions.store.sessions.get(editing)!, input: { type: 'prompt', message: '帮我写一个' }, images: [],
    verify() {}, admitWrite() {} });
  const { stdout } = await pf(parent, ['agent', 'list']);
  assert.deepEqual([stdout.includes(parent), stdout.includes(editing)], [true, false]);
  latest(editing).settle();
  const child = await start(editing, '--agent', '代码审查', '--text', '看一遍');
  latest(child).say('没有问题。');
  latest(child).settle();
  await eventually(() => assert.deepEqual(results(editing), ['没有问题。']));
});
