// carries: packages/session/src/agents.ts packages/session/src/agent-drafts.ts packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { later } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { talkingWorld } from './liaison-world.ts';

const T = { timeout: 40_000 };
const agent = 'liaison';

test('a restart takes the new prompt; letters before, during and after are each read once and what waits stays', T, async t => {
  const w = await talkingWorld(t);
  const first = await w.arrives('第一封');
  const old = w.liaison()!;
  assert.equal(w.row().outdated, undefined);
  await w.savePrompt('我自己写的');
  assert.equal(w.row().outdated, true);
  assert.ok(!w.latest(old).agentPrompt!.includes('我自己写的'));

  await w.handOver(old);
  await w.handOver(old);
  assert.equal(w.row(old).handover?.step, 'waiting');
  w.settleAll();
  await w.writing(old);
  const second = await w.write('第二封');
  await w.turn();
  w.writeNote(old);
  const next = await w.heir(old);
  assert.match(w.latest(next).agentPrompt!, /^我自己写的\n\n下面是主机固定的做法/);
  assert.equal(w.row(next).outdated, undefined);
  await w.eventually(async () => {
    w.settleAll();
    await w.turn();
    assert.ok(w.told(next).some(text => text.includes(second)));
  });

  const third = await w.arrives('第三封');
  const told = [...w.told(old), ...w.told(next)];
  assert.deepEqual([first, second, third].map(id => told.filter(text => text.includes(id)).length), [1, 1, 1]);
  assert.deepEqual((await w.unhandled()).sort(), ['第一封', '第三封', '第二封'].sort());
  assert.deepEqual(w.atWork(), [next]);
});

test('a restart that comes to nothing leaves the old one at work and says why; stopped with the host, it is asked for again', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const old = w.liaison()!;
  await w.savePrompt('我自己写的');
  w.settleAll();
  await w.handOver(old);
  await w.writing(old);
  for (const harness of ['claude', 'pi', 'codex', 'antigravity']) w.broken.add(harness);
  w.writeNote(old);
  await w.eventually(() => assert.ok(w.row(old).handover?.failed));
  assert.deepEqual([w.liaison(), w.row(old).outdated], [old, true]);

  w.broken.clear();
  await w.arrives('第二封');
  w.settleAll();
  await w.handOver(old);
  await w.writing(old);
  await w.restart({ stop: true });
  w.connect();
  await w.turn();
  assert.deepEqual([w.liaison(), w.row(old).handover?.step, w.row(old).outdated], [old, undefined, true]);

  const next = await w.restartLiaison(old);
  assert.match(w.latest(next).agentPrompt!, /^我自己写的/);
});

test('stopped while the new one starts, the old one is at work and the other is put away', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const old = w.liaison()!;
  w.settleAll();
  await w.handOver(old);
  await w.writing(old);
  let started = () => {};
  w.slow.set(w.row(old).harness as never, new Promise(resolve => { started = resolve; }));
  later(t, () => started());
  const before = w.services.sessions.store.sessions.size;
  w.writeNote(old);
  await w.eventually(() => assert.equal(w.services.sessions.store.sessions.size, before + 1));

  await w.restart();
  w.slow.clear();
  w.connect();
  await w.turn();
  assert.deepEqual([w.liaison(), w.atWork()], [old, [old]]);
  await w.restart();
  assert.deepEqual(w.atWork(), [old]);
});

test('what makes it the liaison is not the user\'s, in the page or in what an AI writes', T, async t => {
  const w = await talkingWorld(t);
  await w.change({ action: 'draft', id: agent });
  const settings = [{ public: false }, { onDuty: false }, { callable: true }, { handover: { auto: false } }, { picks: { access: 'allow-all' } }, { opening: '开始' }];
  for (const change of settings) {
    await assert.rejects(w.change({ action: 'draft-change', id: agent, change }), /联络员只能修改/, JSON.stringify(change));
  }
  await assert.rejects(w.change({ action: 'draft-change', id: agent, change: { name: '甲' } }), /不能改名/);
  await assert.rejects(w.change({ action: 'delete', id: agent }), /不能删除/);

  const file = join(w.root, 'state/builtin-drafts/liaison/agent.json');
  const models = [{ harness: 'claude' }];
  const written = { public: false, onDuty: false, access: 'allow-all', callable: true, opening: '开始', models };
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...written }));
  await w.change({ action: 'draft-change', id: agent, change: { prompt: '新的' } });
  const { agents } = await w.change({ action: 'draft-save', id: agent });
  const { fixed, ...saved } = agents.find(({ id }) => id === agent)!;
  assert.match(fixed!, /^下面是主机固定的做法/);
  assert.deepEqual(
    [saved.public, saved.onDuty, saved.access, saved.callable, saved.opening, saved.prompt, saved.models, saved.name],
    [true, true, 'look', undefined, undefined, '新的', models, '联络员']);
});

test('a change of its models waits for a restart too, a spare that takes over does not', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const old = w.liaison()!;
  w.absent.add('codex');
  await w.saveModels('codex', 'claude');
  assert.equal(w.row(old).outdated, true);
  const next = await w.restartLiaison(old);
  assert.deepEqual([w.row(next).harness, w.row(next).outdated], ['claude', undefined]);
  await w.restart({ stop: true });
  assert.equal(w.row(next).outdated, undefined);
});

test('one whose models were changed goes on with those it began with, says so until it is restarted, and not once they are changed back', T, async t => {
  const w = await talkingWorld(t);
  const standing = (id: string) => [w.row(id).harness, w.row(id).outdated];
  await w.saveModels('claude', 'pi', 'codex');
  await w.arrives('第一封');
  const first = await w.restartLiaison(w.liaison()!);
  assert.deepEqual(standing(first), ['claude', undefined]);

  await w.saveModels('claude', 'antigravity');
  w.fails(first);
  const second = await w.heir(first);
  assert.deepEqual(standing(second), ['pi', true]);
  await w.restart({ stop: true });
  w.connect();
  await w.services.sessions.resume(owner, { id: second });
  w.fails(second);
  const third = await w.heir(second);
  assert.deepEqual(standing(third), ['codex', true]);

  await w.saveModels('claude', 'pi', 'codex');
  assert.equal(w.row(third).outdated, undefined);
});

test('a change waits for a restart whatever goes wrong before it: on the host\'s own model it stays, a spare goes on with the old prompt', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const old = w.liaison()!;
  w.settleAll();
  const { harness } = w.row(old);
  const spare = harness === 'codex' ? 'pi' : 'codex';
  const { size } = w.services.sessions.store.sessions;
  await w.savePrompt('我自己写的');
  await w.saveModels(harness, spare);
  w.fails(old);
  await w.arrives('第二封');
  assert.deepEqual([w.liaison(), w.services.sessions.store.sessions.size, w.row(old).outdated], [old, size, true]);

  const next = await w.restartLiaison(old);
  assert.equal(w.row(next).outdated, undefined);
  await w.savePrompt('又改了');
  w.fails(next);
  const last = await w.heir(next);
  assert.deepEqual([w.row(last).harness, w.row(last).outdated], [spare, true]);
  assert.match(w.latest(last).agentPrompt!, /^我自己写的/);
});

test('one whose model fails at every turn is restarted on another with a note its user wrote, and no letter is lost', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const old = w.liaison()!;
  w.settleAll();
  const spare = w.row(old).harness === 'codex' ? 'pi' : 'codex';
  await w.saveModels(spare);
  await w.handOver(old);
  await w.writing(old);
  const second = await w.write('第二封');
  await w.turn();
  w.latest(old).raw({ type: 'prompt_error', errorMessage: '402: usage limit' });
  w.latest(old).settle();
  await w.eventually(() => assert.match(w.row(old).handover?.failed ?? '', /402/));
  await w.reads(old, second);
  w.fails(old);
  assert.equal(w.liaison(), old);

  await w.handOver(old, '还差一封没转');
  const next = await w.heir(old);
  assert.deepEqual([w.row(next).harness, w.row(next).outdated], [spare, undefined]);
  assert.match(w.prompts(next)[0]!, /还差一封没转/);
  w.settleAll();
  await w.arrives('第三封');
  assert.deepEqual((await w.unhandled()).sort(), ['第一封', '第三封', '第二封'].sort());
});

test('a restart asked for goes on with the spare that takes over first', T, async t => {
  const w = await talkingWorld(t);
  await w.saveModels('claude', 'pi');
  await w.arrives('第一封');
  const first = await w.restartLiaison(w.liaison()!);
  w.settleAll();
  await w.savePrompt('我自己写的');
  await w.services.sessions.deliver(owner, { id: first, text: '看一下' });
  await w.handOver(first);
  assert.equal(w.row(first).handover?.step, 'waiting');
  w.fails(first);
  const spare = await w.heir(first);
  assert.deepEqual([w.row(spare).harness, w.row(spare).outdated], ['pi', true]);
  await w.eventually(() => assert.equal(w.row(spare).handover?.byUser, true));

  w.settleAll();
  await w.eventually(() => assert.equal(w.row(spare).handover?.step, 'writing'));
  w.writeNote(spare);
  const last = await w.heir(spare);
  assert.equal(w.row(last).outdated, undefined);
  assert.match(w.latest(last).agentPrompt!, /^我自己写的/);
});

test('a letter written to the liaison itself is read once, also when it is restarted before it is answered', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('在吗');
  const old = w.liaison()!;
  w.settleAll();
  await w.turn();
  const direct = await w.write('直接问你', { to: old });
  await w.turn();
  await w.reads(old, `id=${direct}`);
  const next = await w.restartLiaison(old);
  w.settleAll();
  for (const _ of [1, 2, 3]) await w.turn();
  const read = [...w.prompts(old), ...w.prompts(next)]
    .filter(text => text.split('\n')[0]!.includes(direct) || text.includes(`信号 ${direct}`));
  assert.equal(read.length, 1);
  assert.ok((await w.unhandled()).includes('直接问你'));
});

test('the liaison starts no session', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  assert.deepEqual(w.latest(w.liaison()!).agents ?? [], []);
  const { code, stderr } = await w.pf(w.liaison(), ['agent', 'start', '--agent', 'coder', '--text', '改一下']);
  assert.notEqual(code, 0);
  assert.match(stderr, /联络员不开新会话/);
});
