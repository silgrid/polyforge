// carries: apps/station/src/engine/{runs,routes,station}.ts, apps/station/src/{services,local}.ts, packages/workflow/src/engine/runs.ts, packages/execution/src/station/ticket-mail.ts, packages/execution/src/ticket-only.ts, packages/messaging/src/mailbox/*, packages/messaging/src/{directory,local-mail}.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WorkflowRun } from '@polyforge/contract';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { address, decide, dispatch, T, verdict, world, type Live } from './run-world.ts';

test('steps write and check side by side, letters wake whoever is not up yet, and the opener hears the end once', T, async t => {
  const w = await world(t), opener = await w.session();
  const said = await w.ok(opener, 'workflow', 'start', 'note', '--param', 'topic=发版', '--text', '写给新人看');
  assert.match(said, /^run_1（note）开跑了。\n目录：/);
  const wi = 'run_1', { dir } = await w.show(wi);
  const first = await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  for (const part of ['# 启动智能体手册', '写给新人看', '- topic：发版', '写好一页，审过才算完。', 'agent:']) assert.ok(first.includes(part), part);
  const write = await w.step(wi, 'write'), text = write.prompts[0]!;
  for (const part of ['# 步骤会话速查', 'write 的说明。', '启动智能体']) assert.ok(text.includes(part), part);
  assert.equal(write.env.PF_PARAM_TOPIC, '发版');

  await w.ok(write, 'msg', 'send', '--to', address(text, 'check'), '--text', '先看看开头');
  const check = await w.step(wi, 'check');
  const letterTo = async (it: Live, words: string) => {
    await eventually(() => assert.match(it.prompts.at(-1)!, new RegExp(words)));
    return /id=([^\s]+)/.exec(it.prompts.at(-1)!)![1]!;
  };
  const letter = await letterTo(check, '先看看开头');
  assert.equal(write.closed, false);
  assert.match((await w.handoff(check, 'done', verdict('可以'))).stderr, /还没轮到 check/);
  await w.ok(check, 'msg', 'reply', letter, '--text', '开头太长');
  await eventually(() => assert.match(write.prompts.at(-1)!, /开头太长/));

  await writeFile(join(dir, 'artifacts', 'note.md'), '一页。\n');
  assert.equal((await w.handoff(write, 'done', '写了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'check'));
  assert.equal((await w.step(wi, 'check')).id, check.id);
  assert.equal((await w.handoff(check, 'done', verdict('重写'))).code, 0);
  await w.turn(wi, 'step.handed_off', async it => { await decide(w, wi, '--rework', 'write', '--why', '开头太长')(it); await dispatch(w, wi, 'write')(it); });
  const again = await w.step(wi, 'write');
  assert.equal(again.id, write.id);

  await w.ok(again, 'msg', 'send', '--to', address(text, 'check'), '--text', '改好了，看一眼');
  const back = await w.step(wi, 'check');
  assert.equal(back.id, check.id);
  await w.ok(back, 'msg', 'reply', await letterTo(back, '改好了'), '--text', '行');
  back.settle();
  await eventually(() => assert.equal(back.closed, true));
  await w.restart();
  await w.turn(wi, 'run.recovered', dispatch(w, wi, 'write'));
  assert.equal((await w.handoff(await w.step(wi, 'write'), 'done', '改了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'check'));
  const last = await w.step(wi, 'check');
  assert.equal(last.id, check.id);
  assert.equal((await w.handoff(last, 'done', verdict('可以'))).code, 0);
  await w.turn(wi, 'step.handed_off', decide(w, wi, '--done', '--why', '写好了，审过'));
  await eventually(() => assert.equal(w.heard(opener).filter(prompt => prompt.includes('做完了：写好了，审过')).length, 1));
  assert.equal((await w.show(wi)).state, 'done');
  await w.restart();
  assert.equal(w.heard(opener).length, 0);
});

test('what it cannot decide waits in the run for the user, and goes to no session', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  assert.equal((await w.handoff(await w.step(wi, 'write'), 'ask', '原话：写给谁看？')).code, 0);
  await w.turn(wi, 'step.handed_off', decide(w, wi, '--park', '--question', '读者是谁', '--why', '定不了'));
  const question = '读者是谁\n\n步骤 write 的原话：\n原话：写给谁看？', waiting = await w.show(wi);
  assert.deepEqual([waiting.state, waiting.question], ['waiting', question]);
  assert.ok((await w.pf(undefined, 'workflow', 'continue', wi)).stderr.includes(question));
  await w.restart();
  assert.deepEqual([(await w.show(wi)).question, w.live.length, w.services.mailbox.lettersIn('user:owner@localhost')], [question, 0, []]);
  await w.ok(undefined, 'workflow', 'continue', wi, '--text', '新人');
  assert.match(await w.turn(wi, 'run.resumed', dispatch(w, wi, 'write')), /正式答复 run_1 — answer:run_1:\d+\n新人/);
});

test('a session that takes a run over leaves its step running, and hears its end', T, async t => {
  const w = await world(t);
  await w.ok(await w.session(), 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  const before = await w.step(wi, 'write'), next = await w.session();
  assert.match(await w.ok(next, 'workflow', 'continue', wi), /在跑，现在是 write/);
  assert.equal(before.closed, false);
  assert.equal((await w.handoff(before, 'done', '写了。')).code, 0);
  await w.turn(wi, 'step.handed_off', dispatch(w, wi, 'write'));
  await w.restart();
  await w.turn(wi, 'run.recovered', dispatch(w, wi, 'write'));
  const after = await w.step(wi, 'write');
  assert.equal(after.id, before.id);
  await w.services.sessions.resume(owner, { id: next });
  assert.match(await w.ok(next, 'workflow', 'stop', wi), /run_1 已暂停/);
  await eventually(() => assert.match(w.heard(next).at(-1)!, /source=system\]\nnote（run_1）已暂停：用户暂停/));
  await eventually(() => assert.equal(after.closed, true));
  await w.restart();
  assert.equal((await w.show(wi)).state, 'stopped');
  assert.equal(w.live.length, 0);
  await w.services.sessions.resume(owner, { id: next });
  await w.ok(next, 'workflow', 'continue', wi, '--text', '不写了');
  assert.match(await w.turn(wi, 'run.resumed', decide(w, wi, '--fail', '--why', '不写了')), /不写了/);
  await eventually(() => assert.match(w.heard(next).at(-1)!, /没做成：不写了/));
});

test('who may open a run, and what may be opened', T, async t => {
  const w = await world(t), opener = await w.session();
  for (const name of ['develop', 'epic', 'integrate', 'release']) {
    assert.match((await w.pf(opener, 'workflow', 'start', name)).stderr, new RegExp(`${name} 要有工单才能跑：[\\s\\S]*pf submit`));
  }
  assert.equal(existsSync(join(w.ws, 'capsules', 'run_1')), false);
  assert.match((await w.pf(opener, 'workflow', 'start', 'develop')).stderr, /sync、publish、merge 是工单的工具步骤[\s\S]*plan-/);

  await saveAgent(input => w.services.sessions.agents.change(owner, input), { name: '主编', prompt: '话要短。', callable: true });
  const child = await w.services.sessions.startFrom(owner, opener, { agent: '主编', text: '看一眼' });
  assert.match((await w.pf(child.id, 'workflow', 'start', 'note')).stderr, /派出来的/);
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  for (const words of [['run', 'stop', wi], ['run', 'decide', wi, '--fail', '--why', '不要了', '--expect', '@0'], ['agent', 'start', '--role', 'step', wi, 'write']]) {
    assert.match((await w.pf(child.id, ...words)).stderr, /派出来的/, words.join(' '));
  }
  await w.turn(wi, 'run.opened', async it => {
    assert.notEqual((await w.pf(it, 'workflow', 'start', 'note')).code, 0);
    assert.notEqual((await w.pf(it, 'agent', 'start', '--harness', 'pi', '--text', '看一眼')).code, 0);
    assert.match((await w.pf(it, 'run', 'merge', wi)).stderr, /这是工单的动作/);
    await dispatch(w, wi, 'write')(it);
  });
  const step = await w.step(wi, 'write');
  const ticket = w.ticket();
  for (const from of [undefined, 'terminal', child.id]) for (const argv of [['workflow', 'start', 'note'],
    ['submit', ticket, '--allow-no-acceptance'], ['submit', ticket, '--session'], ['submit', ticket, '--adopt-capsule', 'chain.bundle']]) {
    const { code, stderr } = await w.pf(from, ...argv);
    assert.equal(code, 1);
    assert.match(stderr, /在会话里让它开，或者到页面上点。/, `${argv.join(' ')}: ${stderr}`);
  }
  assert.match((await w.pf(step, 'workflow', 'start', 'note')).stderr, /refused inside a workflow step/);
  assert.match((await w.pf(step, 'submit', ticket)).stderr, /在会话里让它开，或者到页面上点。/);
  assert.equal(w.tickets.get(ticket)!.status, 'ready');
  assert.equal(w.hub.starts.submission(ticket), undefined);

  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_2', 'run.opened', async it => {
    assert.match((await w.pf(it, 'run', 'stop', wi)).stderr, /not the run it decides/);
    await dispatch(w, 'run_2', 'write')(it);
  });
  const other = await w.step('run_2', 'write');
  for (const to of [w.runs.guard.members('run_2').agents.write, other.id]) {
    assert.notEqual((await w.pf(step, 'msg', 'send', '--to', `agent:${to}@localhost`, '--text', '别的运行')).code, 0, to);
  }
});

test('a run and the third ticket of a project of the same name are each found by their own commands', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async () => {});
  w.asked.length = 0;
  assert.match(await w.ok(opener, 'run', 'show', 'run_1'), /"wi":"run_1"/);
  await w.ok(opener, 'run', 'stop', 'run_1');
  assert.deepEqual(w.asked.filter(url => url.includes('work-items')), []);
  assert.notEqual((await w.pf(opener, 'run', 'show', 'note#3')).code, 0);
  assert.ok(w.asked.some(url => decodeURIComponent(url).includes('note#3')), w.asked.join('\n'));
  assert.notEqual((await w.pf(opener, 'workflow', 'status', 'note#3')).code, 0);
});

test('a letter to the one that runs a stopped run waits until it goes on', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', async () => {});
  const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
  await w.ok(opener, 'workflow', 'stop', wi);
  await w.restart();
  await w.services.sessions.resume(owner, { id: opener });
  await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '停着时的信');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(w.latest(own), undefined);
  await w.ok(opener, 'workflow', 'continue', wi);
  await eventually(() => assert.equal(w.heard(own).filter(prompt => prompt.includes('停着时的信')).length, 1));
});

test('a letter that waits while the one that runs a run hands over is kept through a stop, and the next one hears it', T, async t => {
  const w = await world(t), opener = await w.session(), wi = 'run_1', { sessions } = w.services;
  const asked = Promise.withResolvers<void>(), written = Promise.withResolvers<string>();
  let long = false;
  t.mock.method(sessions, 'tooLong', () => long);
  t.mock.method(sessions, 'writeNote', () => {
    long = false;
    asked.resolve();
    return written.promise;
  });
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn(wi, 'run.opened', async it => {
    await dispatch(w, wi, 'write')(it);
    long = true;
    await w.ok(opener, 'msg', 'send', '--to', `agent:${w.runs.guard.members(wi).butler}@localhost`, '--text', '交接时的信');
  });
  await asked.promise;
  const first = w.runs.rows.get(wi)!.view().sessionId!;
  await w.ok(opener, 'workflow', 'stop', wi);
  written.resolve('还差 write 的交接。');
  await w.ok(opener, 'workflow', 'continue', wi);
  await eventually(() => assert.notEqual(w.runs.rows.get(wi)!.view().sessionId ?? first, first));
  const next = w.runs.rows.get(wi)!.view().sessionId!;
  await eventually(() => assert.equal(w.heard(next).filter(prompt => prompt.includes('交接时的信')).length, 1));
  assert.equal(w.heard(first).some(prompt => prompt.includes('交接时的信')), false);
});

for (const [when, restarts] of [['', false], [' after a restart', true]] as const) {
  test(`the answer is heard before the letters that waited${when}`, T, async t => {
    const w = await world(t), opener = await w.session(), wi = 'run_1';
    await w.ok(opener, 'workflow', 'start', 'note');
    await w.turn(wi, 'run.opened', decide(w, wi, '--park', '--question', '写给谁看？', '--why', '不知道'));
    const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
    const letters = () => w.heard(own).filter(prompt => prompt.includes('积压的信')).length;
    await w.ok(opener, 'workflow', 'stop', wi);
    await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '积压的信');
    await w.ok(opener, 'workflow', 'continue', wi, '--text', '写给新人');
    if (restarts) await w.restart();
    const text = await w.turn(wi, restarts ? 'run.recovered' : 'run.resumed', async it => {
      assert.equal(letters(), 0);
      await dispatch(w, wi, 'write')(it);
    });
    assert.match(text, /# 正式答复[^\n]*\n写给新人/);
    await eventually(() => assert.equal(letters(), 1));
  });
}

test('a run stopped while its executor waits to be started again keeps the letters for it', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  const wi = 'run_1';
  await w.turn(wi, 'run.opened', async () => {});
  const executor = w.runs.guard.members(wi).butler, own = w.runs.rows.get(wi)!.view().sessionId!;
  w.latest(own)!.exit();
  await eventually(() => assert.equal(w.runs.rows.get(wi)!.view().state, 'restarting'));
  await w.ok(opener, 'workflow', 'stop', wi);
  await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '等重试时的信');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(w.services.mailbox.pending().map(({ message }) => message.text), ['等重试时的信']);
  await w.ok(opener, 'workflow', 'continue', wi);
  await eventually(() => assert.equal(w.heard(own).filter(prompt => prompt.includes('等重试时的信')).length, 1));
});

test('an answer outlives a stop while the one it is for is still starting, and is heard once', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', decide(w, 'run_1', '--park', '--question', '写给谁看', '--why', '不清楚'));
  const own = w.runs.rows.get('run_1')!.view().sessionId!;
  await eventually(() => assert.equal(w.services.sessions.hosts.has(own), false));
  const { promise, resolve } = Promise.withResolvers<void>(), before = w.heard(own).length;
  w.slow.start = promise;
  await w.ok(opener, 'workflow', 'continue', 'run_1', '--text', '写给新人看');
  await eventually(() => assert.equal(w.services.sessions.hosts.has(own), true));
  const stopping = w.ok(opener, 'workflow', 'stop', 'run_1');
  await eventually(async () => assert.equal((await w.show('run_1')).state, 'stopped'));
  resolve();
  await stopping;
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual([w.heard(own).length, w.services.sessions.hosts.has(own)], [before, false]);
  await w.ok(opener, 'workflow', 'continue', 'run_1');
  assert.match(await w.turn('run_1', 'run.resumed', async () => {}), /正式答复 run_1[^]*写给新人看/);
  await w.ok(opener, 'workflow', 'stop', 'run_1');
  await w.ok(opener, 'workflow', 'continue', 'run_1');
  await w.turn('run_1', 'run.resumed', async () => {});
  assert.equal(w.heard(own).filter(prompt => prompt.includes('写给新人看')).length, 1);
});

test('a run stopped while its first session is starting sends it nothing', T, async t => {
  const w = await world(t), opener = await w.session();
  const { promise, resolve } = Promise.withResolvers<void>();
  w.slow.start = promise;
  await w.ok(opener, 'workflow', 'start', 'note');
  const starting = () => [...w.services.sessions.store.sessions.values()].find(({ butler }) => butler?.wi === 'run_1');
  await eventually(() => assert.ok(starting()));
  const { id } = starting()!, stopping = w.ok(opener, 'workflow', 'stop', 'run_1');
  await eventually(async () => assert.equal((await w.show('run_1')).state, 'stopped'));
  resolve();
  await stopping;
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual([w.heard(id), w.services.sessions.hosts.has(id), w.runs.rows.get('run_1')!.view().state], [[], false, 'starting']);
  await w.ok(opener, 'workflow', 'continue', 'run_1');
  await w.turn('run_1', 'run.resumed', async () => {});
});

test('the end of a run reaches its opener once, whoever took over from it', T, async t => {
  const w = await world(t), opener = await w.session();
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async () => {});
  const told = async (end: string) => {
    await eventually(() => assert.ok(w.heard(opener).some(prompt => prompt.includes(end)), end));
    w.latest(opener)!.settle();
  };
  await w.ok(opener, 'workflow', 'stop', 'run_1');
  await told('run_1）已暂停');
  await w.ok(opener, 'workflow', 'start', 'note');
  await w.turn('run_2', 'run.opened', decide(w, 'run_2', '--fail', '--why', '不写了'));
  await told('run_2）没做成');
  const { sessions } = w.services, old = sessions.store.sessions.get(opener)!;
  const { sessionId: heir } = await sessions.command(owner, { session: old, input: { type: 'handover', text: '接着做' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  await w.restart();
  const next = await w.session('接手的');
  await w.ok(next, 'workflow', 'continue', 'run_1');
  await w.turn('run_1', 'run.resumed', async () => {});
  assert.deepEqual([w.heard(next), w.services.mailbox.lettersIn(`session:${heir}`).filter(({ source }) => source === 'system').map(({ id }) => id)], [[], []]);
});
