// carries: packages/session/src/access/antigravity.ts packages/session/src/harness/antigravity.ts packages/session/src/service/pages.ts packages/messaging/src/hand-back.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAntigravityAdapter, presets } from '@polyforge/session/host';
import { later } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';

const fakeAgy = new URL('../../../../packages/session/src/adapters/fixtures/acp.mjs', import.meta.url);
const next = (scenario: string) => { process.env.S4_ACP_FIXTURE_SCENARIO = scenario; };

async function world(t: TestContext, scenario = '') {
  const dir = await mkdtemp(join(tmpdir(), 'pf-agy-')), bin = join(dir, 'acp.mjs'), log = join(dir, 'log');
  later(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await copyFile(fakeAgy, bin);
  await chmod(bin, 0o755);
  process.env.S4_ACP_FIXTURE_LOG = log;
  next(scenario);
  const made = await agentWorld(t, { antigravity: createAntigravityAdapter(() => bin, dir) });
  return Object.assign(made, {
    running: (id: string) => made.services.sessions.rows(owner).runningSessionIds.includes(id),
    sent: async (method: string) => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.kind === 'recv' && row.message.method === method).map(row => row.message.params),
  });
}

test('Antigravity runs an agent and its answer goes back, and once more when asked further', { timeout: 30_000 }, async t => {
  const { root, services, session, pf, ask, latest, results, eventually, sent } = await world(t);
  const parent = await session();
  const { code, stdout } = await pf(parent, ['agent', 'start', '--agent', '代码审查', '--harness', 'antigravity', '--text', '看改动']);
  assert.equal(code, 0);
  const id = /^started 代码审查 \(antigravity\) agent:([0-9a-f-]+)@localhost\n/.exec(stdout)![1]!;
  await eventually(() => assert.deepEqual(results(parent), ['fixture reply']));
  const child = services.sessions.store.sessions.get(id)!;
  assert.deepEqual([child.harness, child.cwd, child.startedBy, child.access], ['antigravity', root, parent, presets.look]);
  const [opened] = await sent('session/new'), { append } = opened._meta.antigravity.systemPrompt;
  assert.equal(opened.cwd, root);
  assert.match(append, /pf agent start --agent[\s\S]*你负责审查代码，只看不改/);
  latest(parent).settle();
  await ask(parent, id, '再看测试');
  await eventually(() => assert.deepEqual(results(parent), ['fixture reply', 'fixture reply']));
});

test('an Antigravity turn that fails is handed back with its reason', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, eventually } = await world(t);
  const parent = await session(), reasons = {
    'prompt-error': 'ACP session/prompt failed (-32000): fixture prompt failed',
    refusal: 'ACP stopReason=refusal',
    exit: 'Runtime exited before the prompt completed.',
  };
  for (const [index, [scenario, reason]] of Object.entries(reasons).entries()) {
    next(scenario);
    await start(parent, '--harness', 'antigravity', '--text', '看改动');
    await eventually(() => assert.equal(results(parent)[index], `出错停下了：${reason}`));
    latest(parent).settle();
  }
  assert.equal(results(parent).length, 3);
});

test('a started Antigravity session is stopped, and goes on when asked again', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, pf, latest, results, eventually, running, sent } = await world(t);
  const parent = await session(), ids: string[] = [];
  for (const scenario of ['tool-hang', 'ignore-cancel']) {
    next(scenario);
    const id = await start(parent, '--harness', 'antigravity', '--text', '看改动');
    ids.push(id);
    assert.ok(running(id));
    const { code, stdout } = await pf(parent, ['agent', 'stop', `agent:${id}@localhost`]);
    assert.deepEqual([code, running(id)], [0, false], stdout);
  }
  assert.deepEqual(results(parent), []);
  next('');
  await ask(parent, ids[0]!, '再看测试');
  await eventually(() => assert.deepEqual(results(parent), ['fixture reply']));
  const [resumed] = await sent('session/resume');
  assert.match(resumed._meta.antigravity.systemPrompt.append, /pf agent start --agent/);
  latest(parent).settle();
  next('tool-hang');
  const last = await start(parent, '--harness', 'antigravity', '--text', '看改动');
  assert.ok(running(last));
  await services.sessions.patch(owner, { id: parent, archived: true });
  assert.equal(running(last), false);
  assert.ok([...ids, last].every(id => services.sessions.store.sessions.get(id)!.archived));
  assert.equal(results(parent).length, 1);
});

test('Antigravity takes over as a backup, and is begun with when the first model rests', { timeout: 30_000 }, async t => {
  const { root, services, session, makeAgent, start, live, latest, results, eventually } = await world(t), parent = await session();
  const agent = await makeAgent({ name: '查错', prompt: '查。', models: [{ harness: 'codex' }, { harness: 'antigravity' }] });
  await start(parent, '--agent', '查错', '--text', '看改动');
  await eventually(() => assert.equal(live.at(-1)!.prompts.length, 1));
  live.at(-1)!.raw({ type: 'prompt_error', errorMessage: '402: usage limit', resetsAt: Date.now() + 3_600_000 });
  live.at(-1)!.settle();
  await eventually(() => assert.deepEqual(results(parent), ['fixture reply']));
  latest(parent).settle();
  await start(parent, '--agent', '查错', '--text', '再看');
  await eventually(() => assert.deepEqual(results(parent), ['fixture reply', 'fixture reply']));
  const { sessionId: id } = await services.sessions.ensure(owner, { agent, cwd: root }), { store } = services.sessions;
  await services.sessions.command(owner, { session: store.sessions.get(id)!, input: { type: 'prompt', message: '看' }, images: [], verify() {}, admitWrite() {} });
  await eventually(() => assert.match(JSON.stringify(store.history(id, 10).messages), /这次用备用：[^"]*Antigravity[\s\S]*fixture reply/));
});

test('without network nothing is started on Antigravity', { timeout: 30_000 }, async t => {
  const { services, session, pf } = await world(t), { store } = services.sessions, parent = await session();
  store.update(store.sessions.get(parent)!, { access: { ...presets.look, network: 'off' } });
  const before = store.sessions.size;
  for (const args of [['--harness', 'antigravity'], ['--agent', 'review', '--harness', 'antigravity']]) {
    const { code, stderr } = await pf(parent, ['agent', 'start', ...args, '--text', '看']);
    assert.notEqual(code, 0);
    assert.match(stderr, /这个会话不能联网，派出去的也不能，Antigravity 做不到。换 Pi、Claude Code 或 Codex。（Antigravity cannot enforce network: off/);
  }
  assert.equal(store.sessions.size, before);
});
