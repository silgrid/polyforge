// carries: packages/session/src/agent-timers.ts packages/session/src/timer-times.ts packages/session/src/service/pages.ts packages/session/src/store.ts packages/session/src/service/handover.ts packages/session/src/service/turns.ts
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentTimer } from '@polyforge/contract';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

const T = { timeout: 90_000 };

async function timerWorld(t: TestContext, options?: Parameters<typeof letterWorld>[1]) {
  const w = await letterWorld(t, options);
  const sessions = () => w.services.sessions;
  const row = (id: string) => sessions().store.sessions.get(id)!;
  const timersOf = (agentId: string) => sessions().agents.read().timers?.[agentId];
  const saveTimers = (id: string, on: boolean, timers: AgentTimer[]) =>
    sessions().agents.change(owner, { action: 'timers', id, on, timers });
  const file = join(w.root, 'state', 'agent-timers.json');
  const setNext = (agentId: string, timerId: string, next: number) => {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const entry = saved[agentId].timers.find((row: { id: string }) => row.id === timerId);
    entry.next = next;
    writeFileSync(file, JSON.stringify(saved, null, 2));
  };
  return { w, sessions, row, timersOf, saveTimers, file, setNext };
}

test('a due timer opens a new session matching manual start, skips opening message, and reports all five session states', T, async t => {
  const projects = ['gmi/polyforge', 'gmi/网关'];
  const { w, sessions, row, timersOf, saveTimers } = await timerWorld(t, { projects });
  const agent = await w.makeAgent({
    name: '依赖巡检',
    prompt: '你负责检查依赖。',
    models: [{ harness: 'claude', model: { id: 'opus' }, effort: 'high' }],
    access: 'guard',
    public: true,
  });
  await sessions().agents.change(owner, { action: 'draft', id: agent });
  await sessions().agents.change(owner, { action: 'draft-change', id: agent, change: { opening: '默认开场消息不应发出' } });
  await sessions().agents.change(owner, { action: 'draft-change', id: agent, change: { openings: { 'gmi/网关': '项目开场消息不应发出' } } });
  await sessions().agents.change(owner, { action: 'draft-save', id: agent });
  const timer: AgentTimer = {
    id: 't-dep',
    at: '09:00',
    zone: 'Asia/Shanghai',
    workspace: w.root,
    project: 'gmi/网关',
    text: '检查依赖有没有安全更新',
  };
  await saveTimers(agent, true, [timer]);
  const due = timersOf(agent)!.timers[0]!.next!;

  await sessions().checkTimers(due + 5_000);
  const listed = sessions().rows(owner).sessions;
  assert.equal(listed.length, 1);
  const created = listed[0]!;
  assert.equal(created.timed, true);
  assert.equal(created.public, true);
  assert.deepEqual(created.agent, { id: agent, name: '依赖巡检', project: 'gmi/网关' });
  await w.eventually(() => assert.deepEqual(w.latest(created.id).prompts, ['检查依赖有没有安全更新']));
  const live = w.latest(created.id);
  assert.equal(live.requested?.model?.id, 'opus');
  assert.equal(live.requested?.effort, 'high');
  assert.deepEqual(live.access, presets.guard);
  assert.match(live.agentPrompt!, /^你负责检查依赖。[\s\S]*这次做的项目：网关（AIHub：gmi）/);
  assert.equal(sessions().store.turns(created.id)[0]!.requestId, `timer:t-dep:${due}`);

  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '在做', session: created.id });

  live.raw({ type: 'extension_ui_request', id: 'q1', method: 'confirm', title: '升级吗', message: 'npm update' });
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '等你回答', session: created.id });
  live.raw({ type: 'extension_ui_closed', id: 'q1' });

  live.raw({ type: 'prompt_error', errorMessage: 'network error' });
  live.settle();
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '停下了没做完', session: created.id });

  await sessions().deliver(owner, { id: created.id, text: '继续' });
  live.say('都检查完了');
  live.settle();
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '已完成', session: created.id });

  await sessions().erase(owner, { id: created.id, removeWorktrees: false });
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due });
  assert.equal(row(created.id), undefined);
});

test('on-duty timer reuses the duty session, queues ahead of letters, follows handover and restart, and wakes cold sessions', T, async t => {
  const { w, sessions, row, timersOf, saveTimers } = await timerWorld(t);
  const agent = await w.makeAgent({ name: '值班看护', prompt: '长期值守。', models: [{ harness: 'claude' }] });
  await sessions().agents.change(owner, { action: 'change', id: agent, change: { onDuty: true } });
  const peer = await w.session('pi', '队友会话');
  const timer: AgentTimer = {
    id: 't-duty',
    at: '08:30',
    zone: 'Asia/Shanghai',
    workspace: w.root,
    text: '汇总昨晚的告警',
  };
  await saveTimers(agent, true, [timer]);

  const due1 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due1 + 2_000);
  const duty1 = sessions().rows(owner).sessions.find(s => s.onDuty)!;
  assert.equal(duty1.timed, undefined);
  await w.eventually(() => assert.deepEqual(w.latest(duty1.id).prompts, ['汇总昨晚的告警']));
  await w.eventually(() => assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due1, text: '已发给值守会话', session: duty1.id }));
  w.latest(duty1.id).say('没有告警');
  w.latest(duty1.id).settle();

  await w.write(peer, duty1.id, '先查一封来信');
  const countBefore = sessions().rows(owner).sessions.length;
  const due2 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due2 + 2_000);
  assert.equal(sessions().rows(owner).sessions.length, countBefore);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due2, text: '等值守会话忙完再发', session: duty1.id });
  await w.ask(peer, duty1.id, '后到的来信');
  w.latest(duty1.id).say('查完了');
  w.latest(duty1.id).settle();
  await w.eventually(() => assert.equal(w.latest(duty1.id).prompts.at(-1), '汇总昨晚的告警'));
  await w.eventually(() => assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due2, text: '已发给值守会话', session: duty1.id }));
  w.latest(duty1.id).say('第二轮完成');
  w.latest(duty1.id).settle();
  await w.eventually(() => assert.match(w.latest(duty1.id).prompts.at(-1)!, /后到的来信/));
  w.latest(duty1.id).say('来信也回完了');
  w.latest(duty1.id).settle();

  await sessions().command(owner, { session: row(duty1.id), input: { type: 'handover' }, images: [], verify() {}, admitWrite() {} });
  await w.eventually(() => assert.ok(w.latest(duty1.id).prompts.at(-1)!.includes('交接')));
  const due3 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due3 + 2_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due3, text: '等值守会话忙完再发', session: duty1.id });
  w.latest(duty1.id).say('接着值班');
  w.latest(duty1.id).settle();
  await w.eventually(() => assert.ok(row(duty1.id).handedTo));
  const duty2 = row(duty1.id).handedTo!;
  await w.eventually(() => assert.ok(w.latest(duty2).prompts.length >= 1));
  w.latest(duty2).say('接班了');
  w.latest(duty2).settle();
  await w.eventually(() => assert.equal(w.latest(duty2).prompts.at(-1), '汇总昨晚的告警'));
  assert.equal(w.live.filter(x => x.id === duty1.id || x.id === duty2).flatMap(x => x.prompts).filter(x => x === '汇总昨晚的告警').length, 3);
  w.latest(duty2).say('新会话完成');
  w.latest(duty2).settle();

  await w.write(peer, duty2, '重启前在忙');
  const due4 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due4 + 2_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due4, text: '等值守会话忙完再发', session: duty2 });
  await w.restart({ stop: true });
  await w.eventually(() => assert.equal(w.latest(duty2).prompts.at(-1), '汇总昨晚的告警'));
  await w.eventually(() => assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due4, text: '已发给值守会话', session: duty2 }));
  assert.equal(w.live.filter(x => x.id === duty2).flatMap(x => x.prompts).filter(x => x === '汇总昨晚的告警').length, 2);
  w.latest(duty2).say('重启后完成');
  w.latest(duty2).settle();

  await w.restart({ stop: true });
  assert.equal(sessions().hosts.get(duty2), undefined);
  const due5 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due5 + 2_000);
  await w.eventually(() => assert.equal(w.latest(duty2).prompts.at(-1), '汇总昨晚的告警'));
  w.latest(duty2).say('冷启动完成');
  w.latest(duty2).settle();
});

test('deleting or archiving a busy duty session with a waiting timer succeeds without restarting it', T, async t => {
  const { w, sessions, timersOf, saveTimers } = await timerWorld(t);
  const peer = await w.session('pi', '来信方');

  for (const mode of ['erase', 'archive'] as const) {
    const agent = await w.makeAgent({ name: `值守-${mode}`, prompt: '值守。', models: [{ harness: 'claude' }] });
    await sessions().agents.change(owner, { action: 'change', id: agent, change: { onDuty: true } });
    const { sessionId: dutyId } = await sessions().ensure(owner, { agent, cwd: w.root });
    await w.write(peer, dutyId, '正忙着');
    await saveTimers(agent, true, [{ id: `t-${mode}`, at: '09:00', zone: 'Asia/Shanghai', workspace: w.root, text: '定时任务' }]);
    const due = timersOf(agent)!.timers[0]!.next!;
    await sessions().checkTimers(due + 1_000);
    assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '等值守会话忙完再发', session: dutyId });

    if (mode === 'erase') {
      await sessions().erase(owner, { id: dutyId, removeWorktrees: false });
      assert.equal(sessions().store.sessions.get(dutyId), undefined);
    } else {
      await sessions().patch(owner, { id: dutyId, archived: true });
      assert.equal(sessions().store.sessions.get(dutyId)?.archived, true);
    }
    assert.equal(w.live.filter(x => x.id === dutyId).flatMap(x => x.prompts).includes('定时任务'), false);
  }
});

test('unfinished previous run skips across all four busy states, while error, abort and duty busy elsewhere do not skip', T, async t => {
  const { w, sessions, row, timersOf, saveTimers } = await timerWorld(t);
  const agent = await w.makeAgent({ name: '巡检', prompt: '做巡检。', models: [{ harness: 'claude' }] });
  const timer: AgentTimer = { id: 't1', at: '09:00', every: 4, zone: 'Asia/Shanghai', workspace: w.root, text: '跑巡检' };
  await saveTimers(agent, true, [timer]);

  const due1 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due1 + 1_000);
  const s1 = timersOf(agent)!.timers[0]!.last!.session!;

  const due2 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due2 + 1_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due2, text: '跳过了：上一次还没做完', skipped: true, session: s1 });

  w.latest(s1).raw({ type: 'extension_ui_request', id: 'q-busy', method: 'confirm', title: '确认', message: '继续吗' });
  const due3 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due3 + 1_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due3, text: '跳过了：上一次还没做完', skipped: true, session: s1 });
  w.latest(s1).raw({ type: 'extension_ui_closed', id: 'q-busy' });

  w.latest(s1).background('running');
  w.latest(s1).settle();
  const due4 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due4 + 1_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due4, text: '跳过了：上一次还没做完', skipped: true, session: s1 });
  w.latest(s1).background('completed');

  const child = await w.start(s1, '--agent', 'review', '--text', '帮我查一下');
  const due5 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due5 + 1_000);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due5, text: '跳过了：上一次还没做完', skipped: true, session: s1 });
  w.latest(child).say('查完了');
  w.latest(child).settle();
  await w.eventually(() => assert.ok(w.latest(s1).prompts.length >= 2));
  w.latest(s1).raw({ type: 'prompt_error', errorMessage: 'boom' });
  w.latest(s1).settle();

  const due6 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due6 + 1_000);
  const s2 = timersOf(agent)!.timers[0]!.last!.session!;
  assert.notEqual(s2, s1);

  await sessions().command(owner, { session: row(s2), input: { type: 'abort' }, images: [], verify() {}, admitWrite() {} });
  const due7 = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due7 + 1_000);
  const s3 = timersOf(agent)!.timers[0]!.last!.session!;
  assert.notEqual(s3, s2);
  w.latest(s3).settle();

  const dutyAgent = await w.makeAgent({ name: '值守忙别的', prompt: '值守。', models: [{ harness: 'claude' }] });
  await sessions().agents.change(owner, { action: 'change', id: dutyAgent, change: { onDuty: true } });
  const peer = await w.session('pi', '来信方');
  const { sessionId: dutySession } = await sessions().ensure(owner, { agent: dutyAgent, cwd: w.root });
  await w.write(peer, dutySession, '忙别的事');
  await saveTimers(dutyAgent, true, [{ id: 'td', at: '09:00', every: 4, zone: 'Asia/Shanghai', workspace: w.root, text: '定时汇总' }]);
  const dueDuty = timersOf(dutyAgent)!.timers[0]!.next!;
  await sessions().checkTimers(dueDuty + 1_000);
  assert.deepEqual(timersOf(dutyAgent)!.timers[0]!.last, { at: dueDuty, text: '等值守会话忙完再发', session: dutySession });
  w.latest(dutySession).settle();
  await w.eventually(() => assert.equal(w.latest(dutySession).prompts.at(-1), '定时汇总'));

  const dueDuty2 = timersOf(dutyAgent)!.timers[0]!.next!;
  await sessions().checkTimers(dueDuty2 + 1_000);
  assert.deepEqual(timersOf(dutyAgent)!.timers[0]!.last, { at: dueDuty2, text: '跳过了：上一次还没做完', skipped: true, session: dutySession });
  w.latest(dutySession).settle();
});

test('missed fires while host is off record only the latest skip, within-one-minute runs once, and crash after next advance does not double-run', T, async t => {
  const { w, sessions, timersOf, saveTimers, setNext } = await timerWorld(t);
  const agent = await w.makeAgent({ name: '重启巡检', prompt: '巡检。', models: [{ harness: 'claude' }] });
  const timer: AgentTimer = { id: 't-off', at: '09:00', every: 4, zone: 'Asia/Shanghai', workspace: w.root, text: '定时检查' };
  await saveTimers(agent, true, [timer]);

  const first = Date.parse('2026-12-31T01:00:00Z');
  const third = Date.parse('2026-12-31T09:00:00Z');
  const fourth = Date.parse('2026-12-31T13:00:00Z');
  setNext(agent, 't-off', first);
  await w.restart({ stop: true });
  await sessions().checkTimers(third + 120_000);
  assert.equal(sessions().rows(owner).sessions.length, 0);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: third, text: '跳过了：那时主机关着', skipped: true });
  assert.equal(timersOf(agent)!.timers[0]!.next, fourth);

  await w.restart({ stop: true });
  await sessions().checkTimers(fourth + 30_000);
  assert.equal(sessions().rows(owner).sessions.length, 1);

  const fifth = timersOf(agent)!.timers[0]!.next!;
  const fifthSessionCount = sessions().rows(owner).sessions.length;
  const hold = Promise.withResolvers<void>();
  w.checking.set('claude', hold.promise);
  const ticking = sessions().checkTimers(fifth + 10_000);
  await delay(30);
  assert.equal(JSON.parse(readFileSync(join(w.root, 'state', 'agent-timers.json'), 'utf8'))[agent].timers[0].next, fifth + 4 * 3_600_000);
  await w.restart({ stop: false });
  w.checking.delete('claude');
  hold.resolve();
  await ticking;
  await sessions().checkTimers(fifth + 20_000);
  assert.equal(sessions().rows(owner).sessions.length, fifthSessionCount);
});

test('deregistered workspace, disabled workspace, unbound project and unavailable agent skip with reasons and resume once restored', T, async t => {
  const projects = ['gmi/polyforge'];
  const { w, sessions, timersOf, saveTimers } = await timerWorld(t, { projects });
  const ws = join(w.root, 'ws-a');
  mkdirSync(ws);
  w.places.push(ws);
  w.bound.set(ws, ['gmi/polyforge']);
  const agent = await w.makeAgent({ name: '环境巡检', prompt: '检查环境。', models: [{ harness: 'claude' }] });
  const timer: AgentTimer = { id: 't-env', at: '09:00', every: 4, zone: 'Asia/Shanghai', workspace: ws, project: 'gmi/polyforge', text: '查一下' };
  await saveTimers(agent, true, [timer]);

  w.gone.at = 'ws-a';
  let due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  assert.equal(sessions().rows(owner).sessions.length, 0);
  assert.deepEqual(timersOf(agent)!.timers[0]!.last, { at: due, text: '跳过了：工作空间已注销', skipped: true });
  delete w.gone.at;

  w.gone.disabled = true;
  due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  assert.equal(sessions().rows(owner).sessions.length, 0);
  assert.match(timersOf(agent)!.timers[0]!.last!.text!, /跳过了：.*工作空间已停用/);
  delete w.gone.disabled;

  w.bound.set(ws, []);
  due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  assert.equal(sessions().rows(owner).sessions.length, 0);
  assert.match(timersOf(agent)!.timers[0]!.last!.text!, /跳过了：这个工作空间没绑项目「gmi\/polyforge」/);
  w.bound.set(ws, ['gmi/polyforge']);

  w.absent.add('claude');
  due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  assert.equal(sessions().rows(owner).sessions.length, 0);
  assert.match(timersOf(agent)!.timers[0]!.last!.text!, /跳过了：.*Claude Code/);
  w.absent.delete('claude');

  due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  assert.equal(sessions().rows(owner).sessions.length, 1);
  w.latest(sessions().rows(owner).sessions[0]!.id).settle();
});

test('a timed session can start workflows and keeps its timed mark across handover, harness switch and backup model', T, async t => {
  const { w, sessions, row, timersOf, saveTimers } = await timerWorld(t);
  const agent = await w.makeAgent({
    name: '多模型定时',
    prompt: '定时干活。',
    models: [{ harness: 'claude', model: { id: 'big' } }, { harness: 'pi', model: { provider: 'z', id: 'glm' } }],
  });
  await saveTimers(agent, true, [{ id: 't-keep', at: '09:00', zone: 'Asia/Shanghai', workspace: w.root, text: '跑检查' }]);
  const due = timersOf(agent)!.timers[0]!.next!;
  await sessions().checkTimers(due + 1_000);
  const s1 = sessions().rows(owner).sessions[0]!.id;
  assert.equal(sessions().rows(owner).sessions.find(s => s.id === s1)!.timed, true);
  assert.doesNotThrow(() => sessions().refuseWorkflowStart(s1));

  await w.eventually(() => assert.deepEqual(w.latest(s1).prompts, ['跑检查']));
  w.latest(s1).settle();
  const handed = await sessions().command(owner, { session: row(s1), input: { type: 'handover', text: '继续查' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  assert.equal(sessions().rows(owner).sessions.find(s => s.id === handed.sessionId)!.timed, true);
  await w.eventually(() => assert.ok(w.latest(handed.sessionId).prompts.length >= 1));
  w.latest(handed.sessionId).settle();

  const switched = await sessions().command(owner, { session: row(handed.sessionId), input: { type: 'prompt', message: '换 codex 继续', harness: 'codex' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  assert.equal(sessions().rows(owner).sessions.find(s => s.id === switched.sessionId)!.timed, true);
  await w.eventually(() => assert.ok(w.latest(switched.sessionId).prompts.length >= 1));
  w.latest(switched.sessionId).settle();

  const agent2 = await w.makeAgent({
    name: '备用定时',
    prompt: '干活。',
    models: [{ harness: 'claude', model: { id: 'big' } }, { harness: 'pi', model: { provider: 'z', id: 'glm' } }],
  });
  await saveTimers(agent2, true, [{ id: 't-back', at: '10:00', zone: 'Asia/Shanghai', workspace: w.root, text: '跑备用' }]);
  const due2 = timersOf(agent2)!.timers[0]!.next!;
  await sessions().checkTimers(due2 + 1_000);
  const b1 = timersOf(agent2)!.timers[0]!.last!.session!;
  await w.eventually(() => assert.deepEqual(w.latest(b1).prompts, ['跑备用']));
  w.latest(b1).raw({ type: 'prompt_error', errorMessage: '402: usage limit' });
  w.latest(b1).settle();
  w.latest(b1).raw({ type: 'prompt_done' });
  await w.eventually(() => assert.ok(sessions().rows(owner).sessions.find(s => s.id === b1)?.modelOut?.next));
  const backup = await sessions().command(owner, { session: row(b1), input: { type: 'next_model' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  assert.equal(sessions().rows(owner).sessions.find(s => s.id === backup.sessionId)!.timed, true);
  await w.eventually(() => assert.ok(w.latest(backup.sessionId).prompts.length >= 1));
  w.latest(backup.sessionId).settle();
});
