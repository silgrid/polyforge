import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError } from '@polyforge/kernel';
import { pollMail, type MailState } from '../../src/index.ts';

const T = { timeout: 10_000 };
const machine = (id: string) => ({ id, name: id } as never);
const auth403 = () => new PfError('AUTH-403', 'forbidden');
const boom = () => new Error('hub unreachable');

function harness(options: {
  list?: () => Promise<{ machines?: ReturnType<typeof machine>[] }>;
  projects?: string[];
}) {
  const state: MailState = { machines: [], nonAdmin: false };
  const logs: string[] = [];
  const polled: string[] = [];
  let listed = 0;
  const run = () => pollMail(state, {
    listMachines: async () => { listed++; return options.list ? options.list() : { machines: [] }; },
    projects: () => options.projects ?? ['alpha', 'beta'],
    poll: async project => { polled.push(project); },
    log: line => { logs.push(line); },
  });
  return { state, logs, polled, run, listed: () => listed };
}

test('AUTH-403 remembers a non-admin connection and keeps polling mailboxes', T, async () => {
  const h = harness({ list: async () => { throw auth403(); } });
  await h.run();
  await h.run();
  assert.equal(h.listed(), 1);
  assert.deepEqual(h.state.machines, []);
  assert.equal(h.state.nonAdmin, true);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /此连接不是 AIHub 管理员，跨机器消息不可用/);
  assert.deepEqual(h.polled, ['alpha', 'beta', 'alpha', 'beta']);
});

test('other listMachines errors are logged every round and polling continues', T, async () => {
  const h = harness({ list: async () => { throw boom(); } });
  await h.run();
  await h.run();
  assert.equal(h.listed(), 2);
  assert.equal(h.logs.length, 2);
  assert.equal(h.logs[0], 'hub unreachable');
  assert.deepEqual(h.polled, ['alpha', 'beta', 'alpha', 'beta']);
});

test('a successful listMachines updates machines and polling continues', T, async () => {
  const h = harness({ list: async () => ({ machines: [machine('m1'), machine('m2')] }) });
  await h.run();
  assert.deepEqual(h.state.machines.map(m => m.id), ['m1', 'm2']);
  assert.deepEqual(h.logs, []);
  assert.deepEqual(h.polled, ['alpha', 'beta']);
});
