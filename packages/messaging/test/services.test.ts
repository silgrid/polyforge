import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PfError } from '@polyforge/kernel';
import { createTeam } from '../src/team-messages.ts';
import { createAlerts } from '../src/alerts.ts';

const user = { kind: 'user' } as const;
const signal = new AbortController().signal;
const verify = () => {};
const unused = () => assert.fail('unexpected hub call');
const ports = { drafts: { find: () => undefined, sent() {} }, connection: () => undefined };

test('unavailable scope leaves a readable empty listing, but refuses writes', async () => {
  const team = createTeam(() => { throw new Error('unexpected lookup'); }, ports);
  const input = { profile: 'fixture', verify, resolve: async () => { throw new PfError('HTTP-503', 'offline'); } };
  assert.deepEqual(await team.list(user, input, signal), { contacts: [], conversations: [], projects: [], owner: null, unavailable: 'offline' });
  await assert.rejects(team.createGroup(user, { ...input, body: { name: 'test', members: ['peer'] } }, signal), { code: 'HTTP-503' });
});

test('同一个连接只问一次身份，换密钥重问', async () => {
  let asked = 0, owner: string | undefined = 'me', connection = { apiKey: 'first' };
  const team = createTeam(() => ({
    async who() { asked++; return { owner }; }, contacts: async () => ({ contacts: [] }), conversations: async () => ({ conversations: [] }),
    async create() { return { id: 'conv_g', kind: 'group', name: 'g', members: [owner, 'peer'], created_by: owner }; },
    project: unused, history: unused, ack: unused, send: unused, image: unused, deleteImage: unused, remove: unused, addMembers: unused, removeMember: unused, leave: unused,
  }), { ...ports, connection: () => connection });
  const input = { profile: 'fixture', verify, resolve: async () => ({ cwd: '/fixture', projects: [] }) };
  const listed = async () => (await team.list(user, input, signal)).owner;
  assert.deepEqual([await listed(), await listed()], ['me', 'me']);
  await team.createGroup(user, { ...input, body: { name: 'g', members: ['peer'] } }, signal);
  assert.equal(asked, 1, 'a refresh and a write use what the connection answered');
  connection.apiKey = 'second';
  owner = 'someone-else';
  assert.deepEqual([await listed(), await listed(), asked], ['someone-else', 'someone-else', 2], 'a new key is asked for');
  connection = { apiKey: 'second' };
  owner = undefined;
  assert.deepEqual([await listed(), await listed(), asked], [null, null, 4], 'a new connection is asked, and again while it does not say');
});

test('a retry reuses the send and its receipt after the first caller disconnects', async () => {
  let sends = 0;
  const team = createTeam(() => ({
    who: async () => ({ owner: 'me' }), contacts: async () => ({ contacts: [{ id: 'peer', display_name: 'Peer' }] }),
    conversations: async () => ({ conversations: [] }), async send(target) {
      sends++;
      assert.equal(target.signal, undefined);
      return { id: 'msg_a', conversation_id: 'conv_a', text: 'hello', seq: 1, sender_id: 'me', created_at: '2026-01-01T01:00:00Z' };
    },
    project: unused, history: unused, ack: unused, image: unused, deleteImage: unused, create: unused, remove: unused, addMembers: unused, removeMember: unused, leave: unused,
  }), ports);
  const input = { profile: 'fixture', verify, resolve: async () => ({ cwd: '/fixture', projects: [] }),
    session: 'session', key: '0faf1898-ea66-41bb-8a09-6fa48381bdee', body: { to: 'peer', text: 'hello' } };
  const receipt = await team.send(user, input, AbortSignal.abort());
  assert.deepEqual(await team.send(user, input, signal), receipt);
  assert.equal(sends, 1);
  await assert.rejects(team.send(user, { ...input, body: { ...input.body, text: 'different' } }, signal), { code: 'HTTP-409' });
});

test('the receipt kept for a request\'s retries holds none of its images', async () => {
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  const team = createTeam(() => ({
    who: async () => ({ owner: 'me' }), contacts: async () => ({ contacts: [{ id: 'peer', display_name: 'Peer' }] }),
    conversations: async () => ({ conversations: [] }), async send(_target, input) {
      sent = new WeakRef(input.images!);
      return { id: 'msg_a', conversation_id: 'conv_a', text: input.text, seq: 1, sender_id: 'me', created_at: '2026-01-01T01:00:00Z' };
    },
    project: unused, history: unused, ack: unused, image: unused, deleteImage: unused, create: unused, remove: unused, addMembers: unused, removeMember: unused, leave: unused,
  }), ports);
  let sent: WeakRef<object> | undefined;
  const send = () => team.send(user, { profile: 'fixture', verify, resolve: async () => ({ cwd: '/fixture', projects: [] }), session: 'session',
    key: '0faf1898-ea66-41bb-8a09-6fa48381bdee', body: { to: 'peer', text: 'hello', images: [{ mime: 'image/gif', data: 'R0lGODlh' }] } }, signal);
  const receipt = await send();
  for (let n = 0; sent!.deref() && n < 20; n++) {
    await turn();
    collect();
  }
  assert.equal(sent!.deref(), undefined);
  assert.equal(await send(), receipt);
});

test('open alerts say which hub failed and omit inactive hubs', async () => {
  const alerts = createAlerts(async () => ['serving', 'degraded', 'stopped'].map((state, i) => ({ profile: `${i}`, state })),
    async profile => { if (profile === '1') throw new PfError('HTTP-500', 'fixture'); return []; });
  assert.deepEqual(await alerts.list(user, { verify }, signal), { cells: [
    { profile: '0', alerts: [] }, { profile: '1', error: '无法读取告警。' },
  ] });
});
