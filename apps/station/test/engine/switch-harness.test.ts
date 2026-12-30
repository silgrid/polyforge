// carries: packages/session/src/service/handover.ts packages/session/src/service/pages.ts packages/session/src/store.ts packages/session/src/host.ts apps/station/src/faces/sessions.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { handoverPrompt } from '@polyforge/contract';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { switchWorld } from './switch-world.ts';

const T = { timeout: 60_000 };

async function world(t: TestContext) {
  const w = await switchWorld(t), old = await w.session();
  /** What its user said, as its history has it. */
  const said = (id: string) => w.store().history(id, 200).messages.flatMap(row => 'role' in row && row.role === 'user' ? [(row.content[0] as { text: string }).text] : []);
  return { w, old, said, row: w.row };
}

test('one request changes the harness and sends the words, once and as they were written', T, async t => {
  const { w, old, said, row } = await world(t);
  await w.round(old, '代号是蓝鲸，别改 README', '记住了');
  w.store().update(row(old), { access: presets.look, pinnedAt: 5, public: true, requested: { model: { id: 'opus' } } });
  const next = await w.switched(old, '接着做', 'codex', {}, 'r1');
  assert.notEqual(next, old);
  assert.deepEqual(w.latest(next).prompts, ['接着做']);
  assert.deepEqual(said(next), ['代号是蓝鲸，别改 README', '接着做']);
  assert.equal(w.store().turns(next).at(-1)!.requestId, 'r1');
  const { harness, title, access, pinnedAt, public: shared, requested, cwd } = row(next);
  assert.deepEqual({ harness, title, access, pinnedAt, shared, requested, cwd },
    { harness: 'codex', title: '修登录超时', access: presets.look, pinnedAt: 5, shared: true, requested: undefined, cwd: w.root });
  const { carried } = w.latest(next);
  assert.match(carried!, /用户：\n代号是蓝鲸，别改 README/);
  assert.match(carried!, /回答（Claude Code）：\n记住了/);
  assert.doesNotMatch(carried!, /接着做$/m);
  assert.equal(w.services.sessions.hosts.get(old)?.gone, true);
  assert.deepEqual(await w.page('POST', '/api/agent/{id}/lease', { id: old }), { status: 409, value: { error: 'Session is not running.', code: 'not-running' } });
  w.latest(next).settle();

  await w.restart({ stop: true });
  await w.send(old, '再来一句');
  await w.heard(next, /^再来一句$/);
  assert.equal(w.latest(next).carried, carried);
});

test('it stays one session in the list, its messages and rounds added up', T, async t => {
  const { w, old } = await world(t);
  await w.round(old, '一', '好');
  await w.round(old, '二', '好');
  const next = await w.switched(old, '三', 'codex');
  w.latest(next).say('好');
  w.latest(next).settle();
  await w.eventually(() => assert.deepEqual(w.listed().filter(row => !('continued' in row)).map(({ id, messageCount, age }) => [id, messageCount, age.rounds]), [[next, 6, 3]]));
  const before = w.listed().find(({ id }) => id === old)! as Record<string, unknown>;
  assert.deepEqual([before.continued, before.handedTo, before.archived], [true, next, true]);
  assert.equal(w.store().tally(w.row(next))!.messages, 2);
});

test('a letter to the old address comes after the words, and the agent and its prompt stay through a change back', T, async t => {
  const { w } = await world(t), agent = await w.makeAgent({ name: '审查', prompt: '只看不改' });
  const { sessionId: old } = await w.services.sessions.ensure(owner, { agent, cwd: w.root }) as { sessionId: string };
  await w.round(old, '看看这个', '看了');
  const friend = await w.session('pi', '同事'), next = await w.switched(old, '接着看', 'codex');
  await w.ask(friend, old, '登录页也看一眼');
  w.latest(next).say('这是 Codex 说的');
  w.latest(next).settle();
  await w.heard(next, /登录页也看一眼/);
  assert.equal(w.latest(next).prompts[0], '接着看');
  w.latest(next).settle();
  const back = await w.switched(old, '你来收尾', 'claude');
  assert.deepEqual(w.latest(back).prompts, ['你来收尾']);
  assert.match(w.latest(back).carried!, /回答（Codex）：\n这是 Codex 说的/);
  assert.match(w.latest(back).carried!, /来信：\n.*\n.*\n登录页也看一眼/);
  for (const id of [next, back]) assert.deepEqual([w.row(id).agent!.id, w.latest(id).agentPrompt], [agent, '只看不改']);
  assert.equal(w.store().now(old), back);
});

test('the same request again changes and sends nothing', T, async t => {
  const { w, old, said, row } = await world(t);
  await w.round(old, '先看', '好');
  const next = await w.switched(old, '接着做', 'codex', {}, 'r1');
  assert.equal(await w.switched(old, '接着做', 'codex', {}, 'r1'), next);
  w.latest(next).settle();
  const again = async (at: string) => {
    const starts = w.live.length, before = said(at);
    assert.equal((await w.send(old, '接着做', 'codex', {}, 'r1')).value.sessionId, at);
    assert.equal((await w.send(next, '接着做', 'codex', {}, 'r1')).value.sessionId, at);
    assert.deepEqual([w.live.length, said(at)], [starts, before]);
  };
  await w.restart({ stop: true });
  await again(next);
  w.store().truncateHistory(next, w.store().turns(next).at(-1)!.entryId);
  w.store().append(next, { role: 'user', content: [{ type: 'text', text: '改过的话' }] });
  await w.restart({ stop: true });
  await again(next);
  const third = await w.switched(next, '再换', 'pi', {}, 'r2');
  w.latest(third).settle();
  await w.restart({ stop: true });
  await again(third);
  assert.equal([...w.store().sessions.values()].length, 3);
  assert.equal(row(third).switchedBy, 'r2');
});

test('one asked for the harness it has by now takes the words as any other', T, async t => {
  const { w, old } = await world(t);
  await w.round(old, '先看', '好');
  const next = await w.switched(old, '接着做', 'codex', {}, 'r1');
  w.latest(next).settle();
  assert.deepEqual((await w.send(old, '另一台设备说的', 'codex', {}, 'r2')).value, { success: true });
  await w.heard(next, /^另一台设备说的$/);
});

test('a long conversation asks nothing more of the harness it leaves', T, async t => {
  const { w, old } = await world(t);
  await w.round(old, '开头的要求', `很长${'长'.repeat(30_000)}`);
  await w.round(old, '后来的要求', '短');
  const prompts = [...w.latest(old).prompts], { entryIds } = w.store().history(old, 200);
  const next = await w.switched(old, '接着做', 'codex');
  assert.deepEqual(w.live.filter(({ id }) => id === old).flatMap(session => session.prompts), prompts);
  assert.deepEqual(w.store().history(old, 200).entryIds, entryIds);
  assert.ok(Buffer.byteLength(w.latest(next).carried!) <= 64 * 1024);
  for (const words of [/开头的要求/, /后来的要求/]) assert.match(w.latest(next).carried!, words);
});

test('one on duty stays on duty, and its next handover begins from the first model', { timeout: 90_000 }, async t => {
  const { w, row } = await world(t), agent = await w.makeAgent({ name: '值守', prompt: '看家', models: [{ harness: 'claude' }] });
  w.lines.messages = 6; w.lines.megabytes = 0;
  await w.services.sessions.agents.change(owner, { action: 'change', id: agent, change: { onDuty: true } } as never);
  const { sessionId: old } = await w.services.sessions.ensure(owner, { agent, cwd: w.root }) as { sessionId: string };
  await w.round(old, '一', '好');
  const next = await w.switched(old, '二', 'codex');
  w.latest(next).say('好');
  w.latest(next).settle();
  assert.deepEqual(w.listed().flatMap(row => 'onDuty' in row ? [row.id] : []), [next]);
  await w.eventually(() => assert.equal(row(next).shortSince !== undefined, true));
  await w.round(next, '三', '好');
  await w.round(next, '四', '好');
  await w.eventually(() => assert.ok(w.latest(next).prompts.at(-1)!.startsWith(handoverPrompt)));
  w.latest(next).say('做到一半');
  w.latest(next).settle();
  await w.eventually(() => assert.ok(row(next).handedTo));
  const heir = row(row(next).handedTo!);
  assert.deepEqual([heir.harness, heir.continues, w.store().now(old)], ['claude', undefined, next]);
});
