import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentRun } from '@polyforge/contract';
import { createMailbox, type LocalAddress, type Message } from '@polyforge/messaging';
import { dashboardLinks, sessionDispatches, sessionDispatchLetters } from '@polyforge/messaging/host';
import { admitTo } from './admit.ts';

const baseAt = Date.UTC(2026, 11, 31, 8, 0, 0);
const min = 60_000;

function mailboxFixture(t: TestContext, opts: {
  agents?: Record<string, { name?: string; startedBy?: string; gone?: boolean }>;
  heir?: (id: string) => string;
} = {}) {
  const state = mkdtempSync(join(tmpdir(), 'dashboard-links-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const service = createMailbox({
    state,
    bus: { publish() {}, snapshotOf() {} },
    projectOf: () => undefined,
    agent: id => opts.agents?.[id],
    heir: opts.heir,
    admitMail: admitTo(({ id, sendId }) => {
      service.sessionRow(id, { type: 'message_end', message: { role: 'user', requestId: sendId } });
    }),
  });
  return service;
}

test('dispatched session exchange yields one start and no letter edges; peer exchange yields two letters with no body leaked', async t => {
  const service = mailboxFixture(t, {
    agents: {
      parent: { name: '主会话' },
      child: { name: '代码审查', startedBy: 'parent' },
      peerA: { name: '商城改版' },
      peerB: { name: '订单提速' },
    },
  });

  const parentBox = service.local({ kind: 'agent', address: 'session:parent' });
  const childBox = service.local({ kind: 'agent', address: 'session:child' });
  const peerABox = service.local({ kind: 'agent', address: 'session:peerA' });
  const peerBBox = service.local({ kind: 'agent', address: 'session:peerB' });

  const secrets = [
    'SECRET_TASK_ONE',
    'SECRET_REPLY_ONE',
    'SECRET_TASK_TWO',
    'SECRET_REPLY_TWO',
    'SECRET_CHILD_DIRECT_TO_PARENT',
    'SECRET_PEER_ALPHA',
    'SECRET_PEER_BETA',
  ];

  const t1 = await parentBox.send({ to: 'session:child', text: secrets[0]!, at: new Date(baseAt + 1 * min).toISOString() });
  const r1 = await childBox.reply(t1.id, { text: secrets[1]!, at: new Date(baseAt + 2 * min).toISOString() });
  const t2 = await parentBox.reply(r1.id, { text: secrets[2]!, at: new Date(baseAt + 3 * min).toISOString() });
  await childBox.reply(t2.id, { text: secrets[3]!, at: new Date(baseAt + 4 * min).toISOString() });
  const direct = await childBox.send({ to: 'session:parent', text: secrets[4]!, at: new Date(baseAt + 4.5 * min).toISOString() });
  assert.equal(direct.id.startsWith('result:'), false);

  const p1 = await peerABox.send({
    to: 'session:peerB',
    text: secrets[5]!,
    ref: { wi: 'wi_501' },
    at: new Date(baseAt + 5 * min).toISOString(),
  });
  await peerBBox.reply(p1.id, { text: secrets[6]!, at: new Date(baseAt + 6 * min).toISOString() });

  const runs: AgentRun[] = [{
    session: 'child',
    title: '审查支付改动',
    agent: { id: 'review', name: '代码审查' },
    harness: 'codex',
    project: 'team/商城前端',
    by: { kind: 'session', session: 'parent', title: '主会话' },
    at: baseAt + 1 * min,
    last: baseAt + 4 * min,
    state: 'running',
  }];

  const sessions: Record<string, { title: string; harness: 'claude' | 'codex' | 'pi'; project?: string }> = {
    parent: { title: '主会话', harness: 'claude', project: 'team/商城前端' },
    child: { title: '审查支付改动', harness: 'codex', project: 'team/商城前端' },
    peerA: { title: '商城改版', harness: 'claude', project: 'team/商城前端' },
    peerB: { title: '订单提速', harness: 'pi', project: 'team/订单服务' },
  };

  const reply = dashboardLinks({
    runs,
    letters: service.all(),
    from: baseAt,
    to: baseAt + 10 * min,
    session: id => sessions[id],
  });

  assert.deepEqual(reply.starts, [{
    from: 's:parent',
    to: 'a:review',
    session: 'child',
    at: baseAt + 1 * min,
    project: 'team/商城前端',
    live: true,
  }]);

  assert.deepEqual(reply.letters, [
    {
      from: 's:peerA',
      to: 's:peerB',
      at: baseAt + 5 * min,
      session: 'peerA',
      project: 'team/商城前端',
      wi: 'wi_501',
    },
    {
      from: 's:peerB',
      to: 's:peerA',
      at: baseAt + 6 * min,
      session: 'peerB',
      project: 'team/订单服务',
      wi: 'wi_501',
    },
  ]);

  assert.deepEqual(reply.nodes, [
    { id: 'a:review', kind: 'agent', name: '代码审查', harness: 'codex' },
    { id: 's:parent', kind: 'session', name: '主会话', harness: 'claude' },
    { id: 's:peerA', kind: 'session', name: '商城改版', harness: 'claude' },
    { id: 's:peerB', kind: 'session', name: '订单提速', harness: 'pi' },
  ]);

  const json = JSON.stringify(reply);
  for (const word of secrets) {
    assert.equal(json.includes(word), false, `body leaked: ${word}`);
  }
});

test('dispatches and link graph collapse handover chains to the chain tail', () => {
  const heir = (id: string) => {
    if (id === 'child1' || id === 'child2') return 'child3';
    if (id === 'parent1') return 'parent2';
    if (id === 'peerOld') return 'peerTail';
    return id;
  };
  const msg = (partial: Partial<Message> & Pick<Message, 'id' | 'from' | 'to' | 'at'>): Message => ({
    text: 'SECRET_DISPATCH_TEXT',
    read: true,
    status: 'delivered',
    source: 'agent',
    ...partial,
  });

  const letters: { address: LocalAddress; message: Message }[] = [
    { address: 'session:child1', message: msg({ id: 'd1', from: 'session:parent1', to: 'session:child1', at: new Date(baseAt + 1 * min).toISOString(), task: 'own', workItem: 'wi_1' }) },
    { address: 'session:child2', message: msg({ id: 'd2', from: 'session:parent1', to: 'session:child2', at: new Date(baseAt + 2 * min).toISOString(), task: 'own' }) },
    { address: 'session:child3', message: msg({ id: 'd2', from: 'session:parent1', to: 'session:child3', at: new Date(baseAt + 2 * min).toISOString(), task: 'own', first: 'session:child2' }) },
    { address: 'session:child3', message: msg({ id: 'd3', from: 'session:parent2', to: 'session:child3', at: new Date(baseAt + 3 * min).toISOString(), task: 'shared' }) },
    { address: 'session:child3', message: msg({ id: 'd4', from: 'session:parent2', to: 'session:child3', at: new Date(baseAt + 4 * min).toISOString(), task: 'own' }) },
    { address: 'session:child3', message: msg({ id: 'd-fail', from: 'session:parent2', to: 'session:child3', at: new Date(baseAt + 5 * min).toISOString(), task: 'own', status: 'failed' }) },
    { address: 'session:parent2', message: msg({ id: 'plain-back', from: 'session:child3', to: 'session:parent2', at: new Date(baseAt + 6 * min).toISOString() }) },
    { address: 'session:peerOld', message: msg({ id: 'peer-msg', from: 'session:parent1', to: 'session:peerOld', at: new Date(baseAt + 7 * min).toISOString() }) },
  ];

  const counts = sessionDispatches(letters, heir);
  assert.equal(counts.get('child3'), 4);
  assert.equal(counts.size, 1);

  const runs: AgentRun[] = [{
    session: 'child1',
    title: '写代码',
    agent: { id: 'code', name: '写代码' },
    harness: 'claude',
    project: 'team/商城前端',
    by: { kind: 'session', session: 'parent1', title: '旧主会话' },
    at: baseAt + 1 * min,
    last: baseAt + 4 * min,
    state: 'done',
  }];

  const reply = dashboardLinks({
    runs,
    letters,
    from: baseAt,
    to: baseAt + 10 * min,
    heir,
    session: id => {
      if (id === 'parent2') return { title: '新主会话', harness: 'claude', project: 'team/商城前端' };
      if (id === 'peerTail') return { title: '接手后的会话', harness: 'pi' };
      return undefined;
    },
  });

  assert.deepEqual(reply.starts, [{
    from: 's:parent2',
    to: 'a:code',
    session: 'child3',
    at: baseAt + 1 * min,
    project: 'team/商城前端',
  }]);
  assert.deepEqual(reply.letters, [{
    from: 's:parent2',
    to: 's:peerTail',
    at: baseAt + 7 * min,
    session: 'parent2',
    project: 'team/商城前端',
  }]);
  assert.deepEqual(reply.nodes, [
    { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
    { id: 's:parent2', kind: 'session', name: '新主会话', harness: 'claude' },
    { id: 's:peerTail', kind: 'session', name: '接手后的会话', harness: 'pi' },
  ]);
});

test('supports user, timer, ad-hoc harness starts and filters out notices, formal owner, steps, aihub, failed, and out-of-range rows', () => {
  const runs: AgentRun[] = [
    {
      session: 's-manual',
      title: '排查问题',
      agent: { id: 'dig', name: '排查问题' },
      harness: 'pi',
      by: { kind: 'user' },
      at: baseAt + 1 * min,
      last: baseAt + 2 * min,
      state: 'done',
    },
    {
      session: 's-timer',
      title: '值班巡检',
      agent: { id: 'duty', name: '值班看护' },
      harness: 'claude',
      project: 'team/运维',
      by: { kind: 'timer', timer: 'duty-daily' },
      at: baseAt + 2 * min,
      last: baseAt + 3 * min,
      state: 'awaiting',
    },
    {
      session: 's-adhoc',
      title: '临时开的 Codex',
      harness: 'codex',
      project: 'team/商城前端',
      by: { kind: 'session', session: 'main', title: '商城改版' },
      at: baseAt + 3 * min,
      last: baseAt + 4 * min,
      state: 'background',
    },
    {
      session: 's-old',
      title: '昨天跑的',
      agent: { id: 'dig', name: '排查问题' },
      harness: 'pi',
      by: { kind: 'user' },
      at: baseAt - 1 * min,
      last: baseAt - 1 * min,
      state: 'done',
    },
  ];

  const row = (address: LocalAddress, partial: Partial<Message> & Pick<Message, 'id' | 'from' | 'to'>): { address: LocalAddress; message: Message } => ({
    address,
    message: {
      text: 'SECRET_NOISE',
      at: new Date(baseAt + 2 * min).toISOString(),
      read: false,
      status: 'delivered',
      source: 'agent',
      ...partial,
    },
  });

  const letters: { address: LocalAddress; message: Message }[] = [
    row('session:b', { id: 'notice-1', from: 'session:a', to: 'session:b', notice: true }),
    row('session:b', { id: 'sys-1', from: 'session:a', to: 'session:b', source: 'system' }),
    row('owner', { id: 'formal-1', from: 'butler:team/shop', to: 'owner', source: 'butler' }),
    row('session:b', { id: 'formal-2', from: 'owner', to: 'session:b', source: 'user' }),
    row('session:b', { id: 'step-1', from: 'session:a', to: 'session:b', source: 'step' }),
    row('session:b', { id: 'step-2', from: 'session:a', to: 'session:b', toStep: true }),
    row('session:b', { id: 'aihub-1', from: 'agent:remote@aihub', to: 'session:b', aihub: 'team' }),
    row('session:b', { id: 'fail-1', from: 'session:a', to: 'session:b', status: 'failed' }),
    row('session:b', { id: 'out-of-range', from: 'session:a', to: 'session:b', at: new Date(baseAt + 20 * min).toISOString() }),
    row('user:owner@localhost', {
      id: 'redirected-1',
      from: 'session:a',
      to: 'user:owner@localhost',
      was: { address: 'session:gone-peer', name: '已归档会话' },
    }),
  ];

  const reply = dashboardLinks({
    runs,
    letters,
    from: baseAt,
    to: baseAt + 10 * min,
    timerName: id => (id === 'duty-daily' ? '值班汇总' : undefined),
    session: id => (id === 'a' ? { title: '甲会话', harness: 'claude', project: 'team/商城前端' } : undefined),
  });

  assert.deepEqual(reply.starts, [
    { from: 'p:me', to: 'a:dig', session: 's-manual', at: baseAt + 1 * min },
    { from: 't:duty-daily', to: 'a:duty', session: 's-timer', at: baseAt + 2 * min, project: 'team/运维', live: true },
    { from: 's:main', to: 'a:harness:codex', session: 's-adhoc', at: baseAt + 3 * min, project: 'team/商城前端', live: true },
  ]);

  assert.deepEqual(reply.letters, [
    { from: 's:a', to: 's:gone-peer', at: baseAt + 2 * min, session: 'a', project: 'team/商城前端' },
  ]);

  assert.deepEqual(reply.nodes.find(node => node.id === 'p:me'), {
    id: 'p:me', kind: 'person', name: '你',
  });
  assert.deepEqual(reply.nodes.find(node => node.id === 'a:harness:codex'), {
    id: 'a:harness:codex', kind: 'agent', name: '临时开的 Codex', harness: 'codex',
  });
  assert.deepEqual(reply.nodes.find(node => node.id === 't:duty-daily'), {
    id: 't:duty-daily', kind: 'timer', name: '值班汇总',
  });
  assert.deepEqual(reply.nodes.find(node => node.id === 's:gone-peer'), {
    id: 's:gone-peer', kind: 'session', name: '已归档会话',
  });
  assert.equal(JSON.stringify(reply).includes('SECRET_NOISE'), false);
});

test('sessionDispatchLetters groups deduped valid task letters by chain tail in chronological order', () => {
  const row = (
    address: LocalAddress,
    partial: Partial<Message> & Pick<Message, 'id' | 'from' | 'to' | 'at'>,
  ): { address: LocalAddress; message: Message } => ({
    address,
    message: {
      text: 'body',
      read: true,
      status: 'delivered',
      source: 'agent',
      task: 'own',
      ...partial,
    },
  });

  const letters = [
    row('session:c2', { id: 'm2', from: 'session:p', to: 'session:c2', at: new Date(baseAt + 2 * min).toISOString() }),
    row('session:c1', { id: 'm1', from: 'session:p', to: 'session:c1', at: new Date(baseAt + 1 * min).toISOString() }),
    row('session:c2', { id: 'm1', from: 'session:p', to: 'session:c1', at: new Date(baseAt + 1 * min).toISOString() }),
    row('session:c2', { id: 'bad1', from: 'session:p', to: 'session:c2', at: new Date(baseAt + 3 * min).toISOString(), status: 'failed' }),
    row('session:c2', { id: 'bad2', from: 'session:p', to: 'session:c2', at: new Date(baseAt + 4 * min).toISOString(), notice: true }),
    row('session:c2', { id: 'bad3', from: 'session:p', to: 'session:c2', at: new Date(baseAt + 5 * min).toISOString(), source: 'system' }),
    row('session:c2', { id: 'notask', from: 'session:p', to: 'session:c2', at: new Date(baseAt + 6 * min).toISOString(), task: undefined }),
  ];

  const heir = (id: string) => (id === 'c1' ? 'c2' : id);
  const grouped = sessionDispatchLetters(letters, heir);
  assert.deepEqual([...grouped.keys()], ['c2']);
  assert.deepEqual(grouped.get('c2')!.map(msg => msg.id), ['m1', 'm2']);
  assert.equal(sessionDispatches(letters, heir).get('c2'), 2);
});
