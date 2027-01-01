// carries: packages/workflow/src/engine/{butler-session,runs,start}.ts, packages/execution/src/station/ticket-butler-session.ts, apps/station/src/engine/{runs,routes}.ts, packages/session/src/service/{pages,turns}.ts
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ProjectSettings } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { presets } from '@polyforge/session/host';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { address, decide, dispatch, T, world, type Live, type World } from './run-world.ts';

const agent = (w: World, text: string) => writeFile(join(w.custom, 'AGENT.md'), text);
const project = (w: World, note: ProjectSettings['workflows'], hub = 'default') => writeProjectSettings(w.config, hub, 'note', { workflows: note });
const row = (w: World, wi: string) => w.cell(wi).projects.rowFor('note', wi)!;
const model = (it: Live) => [it.requested?.model?.id, it.requested?.effort].filter(Boolean).join(':');

for (const kind of ['a run', 'a ticket'] as const) test(`${kind} is driven the way its workflow and its project say: models, access, and an opening in order`, T, async t => {
  const w = await world(t), opener = await w.session();
  await agent(w, '---\nmodels: [pi:fixture/gone, pi:fixture/two:high]\naccess: look\n---\n先问清给谁看。');
  project(w, { note: { agent: { note: '这个项目写给新人。' } } });
  w.bound.push('default/note');
  const wi = kind === 'a run' ? 'run_1' : w.ticket();
  await (kind === 'a run' ? w.ok(opener, 'workflow', 'start', 'note') : w.ok(opener, 'submit', wi, '--allow-no-acceptance'));
  let first!: Live;
  const opening = await w.turn(wi, 'run.opened', async it => {
    first = it;
    project(w, { note: { agent: { note: '这个项目写给老手。', models: ['pi:fixture/one'] } } });
    await agent(w, '改过的提示词。');
    await decide(w, wi, '--park', '--question', '给谁看', '--why', '不清楚')(it);
  });
  assert.match(opening, /# 启动智能体手册[^]*先问清给谁看。\n\n这个项目写给新人。[^]*\n\n写好一页，审过才算完。[^]*## 地址簿/);
  assert.deepEqual([model(first), first.access?.files], ['two:high', 'read-only']);
  await eventually(() => assert.equal(first.closed, true));

  await (kind === 'a run' ? w.ok(undefined, 'workflow', 'continue', wi, '--text', '老手') : w.hub.tools.resume(wi));
  let second!: Live;
  const again = await w.turn(wi, 'run.resumed', async it => { second = it; });
  assert.match(again, /先问清给谁看。\n\n这个项目写给老手。/);
  assert.deepEqual([second.id, model(second), second.access?.files], [first.id, 'two:high', 'read-only']);

  await row(w, wi).restart();
  const third = w.live.findLast(({ env }) => env.PF_BUTLER_WI === wi)!;
  assert.notEqual(third.id, first.id);
  assert.deepEqual([model(third), third.access?.files], ['one', 'read-only']);
});

test('without AGENT.md and settings the host decides, and a session whose access differs is not taken up again', T, async t => {
  const w = await world(t);
  await w.ok(await w.session(), 'workflow', 'start', 'note');
  let first!: Live;
  await w.turn('run_1', 'run.opened', async it => { first = it; });
  assert.deepEqual([model(first), first.access], ['one', undefined]);
  await row(w, 'run_1').restart();
  assert.equal(w.latest(first.id)!.id, first.id);
  assert.equal(w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1')!.id, first.id);
  const { store } = w.services.sessions;
  store.update(store.sessions.get(first.id)!, { access: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] } });
  await row(w, 'run_1').restart();
  assert.notEqual(w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1')!.id, first.id);
});

test('a workflow that may only look never takes up a session that may do more', T, async t => {
  const w = await world(t);
  await agent(w, '---\naccess: look\n---\n');
  await w.ok(await w.session(), 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async () => {});
  const { store } = w.services.sessions, latest = () => w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1')!, first = latest();
  await row(w, 'run_1').restart();
  assert.equal(latest().id, first.id);
  store.update(store.sessions.get(first.id)!, { access: presets.guard });
  await row(w, 'run_1').restart();
  assert.notEqual(latest().id, first.id);
  assert.deepEqual(latest().access, presets.look);
});

test('a run takes the settings of the project it names, keeps them, and never sends out a step they skip', T, async t => {
  const w = await world(t), opener = await w.session();
  await writeFile(join(w.custom, 'steps', 'write.md'), '写 `$PF_PARAM_TOPIC`。\n');
  project(w, { note: { step: { write: { params: { topic: '头一个' } } } } });
  project(w, { note: { step: { write: { models: ['pi:fixture/two'], params: { topic: '第二个' } }, check: { skip: true } } } }, 'second');
  const start = (...args: string[]) => w.pf(opener, 'workflow', 'start', 'note', ...args);
  assert.equal((await start()).code, 0);
  w.bound.push('default/note', 'second/note');
  assert.match((await start('--project', '别的')).stderr, /这个工作空间没绑项目「别的」。绑了的：note、note/);
  for (const args of [[], ['--project', 'note'], ['--project', 'second/note'], ['--project', 'second/note', '--param', 'topic=这一次的']]) assert.equal((await start(...args)).code, 0);
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map(async n => (await w.show(`run_${n}`)).project)), [undefined, undefined, 'default/note', 'second/note']);
  await w.restart();

  const written: Live[] = [];
  for (const wi of ['run_2', 'run_3', 'run_4', 'run_5']) {
    await w.turn(wi, 'run.recovered|run.opened', dispatch(w, wi, 'write'));
    written.push(await w.step(wi, 'write'));
  }
  assert.deepEqual(written.map(({ env }) => env.PF_PARAM_TOPIC), ['', '头一个', '第二个', '这一次的']);
  assert.deepEqual(written.map(model), ['one', 'one', 'two', 'two']);
  assert.deepEqual(written.map(({ prompts }) => /这一步的参数，以它为准：\n- \$PF_PARAM_TOPIC：(.*)/.exec(prompts[0]!)?.[1]), ['', '头一个', '第二个', '这一次的']);

  const it = w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_4')!, [, , write] = written;
  assert.match(it.prompts[0]!, /这个项目跳过的步骤，不派：check/);
  await w.pf(write, 'msg', 'send', '--to', address(write!.prompts[0]!, 'check'), '--text', '看一眼');
  await writeFile(join((await w.show('run_4')).dir, 'artifacts', 'note.md'), '一页。\n');
  assert.equal((await w.handoff(write!, 'done', '写了。')).code, 0);
  await w.turn('run_4', 'step.handed_off', async butler => {
    const refused = await w.pf(butler, 'agent', 'start', '--role', 'step', 'run_4', 'check', '--resume');
    assert.deepEqual([refused.code, /设置里跳过了步骤 check/.test(refused.stderr)], [1, true]);
    await decide(w, 'run_4', '--done', '--why', '写好了')(butler);
  });
  assert.equal((await w.show('run_4')).state, 'done');
  assert.ok(!w.live.some(({ env }) => env.PF_WI_ID === 'run_4' && env.PF_STEP === 'check'));
});

test('repeated output-limit truncation never makes a workflow butler restart or stop', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  let opening!: Live;
  await eventually(() => {
    const it = w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1');
    assert.ok(it && it.prompts.length >= 1);
    opening = it;
  });
  const firstId = opening.id;
  const butler = w.runs.rows.get('run_1')!;
  const cell = butler.view().cell;
  opening.settle({ truncated: true });
  await eventually(() => assert.equal(butler.driver.busy, false));
  await butler.checkStuck();
  await eventually(() => assert.equal(opening.prompts.length, 2));
  assert.match(opening.prompts[1]!, /run\.stuck/);
  opening.settle({ truncated: true });
  await eventually(() => assert.equal(butler.driver.busy, false));
  for (let round = 3; round <= 7; round++) {
    w.services.bus.publish(topics.run(cell, 'run_1'), 'run.recovered', { step: 'write', round });
    await eventually(() => assert.equal(opening.prompts.length, round));
    opening.settle({ truncated: true });
    await eventually(() => assert.equal(butler.driver.busy, false));
  }
  assert.equal(butler.view().state, 'running');
  assert.equal(butler.view().sessionId, firstId);
  assert.equal(w.live.filter(({ env }) => env.PF_BUTLER_WI === 'run_1').length, 1);
});

test('a workflow butler keeps its current session when handover writeNote is truncated at the output limit', T, async t => {
  const w = await world(t), opener = await w.session();
  let long = false;
  t.mock.method(w.services.sessions, 'tooLong', () => long);
  await w.ok(opener, 'workflow', 'start', 'note');
  let opening!: Live;
  await eventually(() => {
    const it = w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1');
    assert.ok(it && it.prompts.length >= 1);
    opening = it;
  });
  const firstId = opening.id;
  const butler = w.runs.rows.get('run_1')!;
  long = true;
  opening.settle();
  await eventually(() => assert.equal(opening.prompts.length, 2));
  long = false;
  opening.settle({ truncated: true });
  await eventually(() => assert.equal(butler.driver.busy, false));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(butler.view().state, 'running');
  assert.equal(butler.view().sessionId, firstId);
  assert.equal(w.live.filter(({ env }) => env.PF_BUTLER_WI === 'run_1').length, 1);
});
