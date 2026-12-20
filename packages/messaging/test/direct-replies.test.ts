import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDirectReplies, type DirectReplyRecord } from '../src/direct-replies.ts';
import { createTeam, type TeamHub, type TeamSendRemember } from '../src/team-messages.ts';

const stamp = '2026-11-29T15:50:03.123456789Z';

test('team send projects reply_to, registers raw receipt before projection and keeps retries single', async () => {
  const calls: { to?: string; conversation_id?: string; text: string; reply_to?: string }[] = [];
  const remembers: TeamSendRemember[] = [];
  let rememberFails = false;
  let seq = 10;
  const hub: TeamHub = {
    who: async () => ({ owner: 'usr_owner' }),
    contacts: async () => ({ contacts: [{ id: 'peer', display_name: 'Peer' }] }),
    conversations: async () => ({ conversations: [] }),
    history: async () => ({}),
    project: async () => ({}),
    ack: async () => ({}),
    create: async () => ({}),
    remove: async () => ({}),
    send: async (_target, input) => {
      calls.push(input);
      seq++;
      return { id: `msg_${seq}`, seq, conversation_id: 'conv_1', sender_id: 'usr_owner', text: input.text,
        created_at: stamp, ...(input.reply_to && { reply_to: input.reply_to }) };
    },
    remember: async entry => { remembers.push(entry); if (rememberFails) throw new Error('index write failed'); },
  };
  const team = createTeam(() => hub);
  const send = (body: Record<string, unknown>, key = randomUUID()) => team.send({ kind: 'user' },
    { profile: 'cell', verify() {}, resolve: async () => ({ cwd: '/', projects: ['p'] }), key, session: 'sess',
      agent: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@localhost', body }, new AbortController().signal);
  const first = await send({ to: 'peer', text: 'summary' }) as { message: { id: string; replyTo?: string }; conversationId: string; warning?: string };
  assert.equal('seq' in first.message, false);
  assert.deepEqual(remembers[0], { owner: 'usr_owner', conversationId: 'conv_1', messageId: 'msg_11', seq: 11,
    recipient: 'peer', agent: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@localhost' });
  const reply = await send({ to: 'peer', text: 'quoted', reply_to: 'msg_original' }) as { message: { id: string; replyTo?: string }; conversationId: string; warning?: string };
  assert.equal(calls.at(-1)?.reply_to, 'msg_original');
  assert.equal(reply.message.replyTo, 'msg_original');
  assert.equal(remembers.at(-1)?.replyTo, 'msg_original');
  rememberFails = true;
  const key = randomUUID();
  const warned = await send({ to: 'peer', text: 'lost index' }, key) as { message: { id: string }; conversationId: string; warning?: string };
  assert.equal(warned.warning, '已发送，自动回投未登记');
  const sent = calls.length;
  const retried = await send({ to: 'peer', text: 'lost index' }, key) as { message: { id: string }; conversationId: string; warning?: string };
  assert.deepEqual(retried, warned);
  assert.equal(calls.length, sent);
  await assert.rejects(send({ conversation: 'conv_group', text: 'no', reply_to: 'msg_original' }), { code: 'HTTP-400' });
});

function rows(prefix: string) {
  return [
    { id: 'msg_r1', seq: 2, conversation_id: 'conv_1', sender_id: 'peer', text: `${prefix}-one`, created_at: stamp, reply_to: 'msg_orig1' },
    { id: 'msg_n1', seq: 3, conversation_id: 'conv_1', sender_id: 'peer', text: 'plain', created_at: stamp },
    { id: 'msg_own', seq: 4, conversation_id: 'conv_1', sender_id: 'me', text: 'own', created_at: stamp, reply_to: 'msg_orig1' },
    { id: 'msg_r2', seq: 5, conversation_id: 'conv_1', sender_id: 'peer', text: `${prefix}-two`, created_at: stamp, reply_to: 'msg_orig2' },
    { id: 'msg_r3', seq: 6, conversation_id: 'conv_1', sender_id: 'peer', text: `${prefix}-three`, created_at: stamp, reply_to: 'msg_orig1' },
    { id: 'msg_r1', seq: 7, conversation_id: 'conv_1', sender_id: 'peer', text: `${prefix}-one`, created_at: stamp, reply_to: 'msg_orig1' },
  ];
}

function client(all: ReturnType<typeof rows>, failAfter?: () => number | undefined) {
  const afters: number[] = [];
  return {
    afters,
    listMessages: async (_conv: string, after: number | bigint) => {
      const seq = Number(after);
      afters.push(seq);
      if (failAfter && failAfter() !== undefined && seq >= failAfter()!) throw new Error('offline page');
      return Buffer.from(JSON.stringify({ messages: all.filter(row => row.seq > seq).slice(0, 2) }));
    },
  };
}

test('direct replies route reverse and repeated replies by exact agent, domain and dedupe key, and survive page failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const delivered: DirectReplyRecord[] = [];
  const failed: DirectReplyRecord[] = [];
  let failC: number | undefined;
  const failedTargets = new Set<string>();
  const manager = createDirectReplies({ state: dir, pageSize: 2, intervalMs: 60_000, log: () => {},
    deliver: record => {
      delivered.push(record);
      return failedTargets.has(record.profile) ? 'failed' : 'delivered';
    },
    failed: record => { failed.push(record); },
  });
  const agent1 = 'agent:11111111-1111-4111-8111-111111111111@localhost';
  const agent2 = 'agent:22222222-2222-4222-8222-222222222222@localhost';
  for (const profile of ['a', 'b']) {
    await manager.remember({ profile, owner: 'me', conversationId: 'conv_1', messageId: 'msg_orig1', recipient: 'peer', agent: agent1, seq: 1 });
    await manager.remember({ profile, owner: 'me', conversationId: 'conv_1', messageId: 'msg_orig2', recipient: 'peer', agent: agent2, seq: 3 });
  }
  await manager.remember({ profile: 'c', owner: 'me', conversationId: 'conv_c', messageId: 'msg_c1', recipient: 'peer', agent: agent1, seq: 1 });
  await manager.remember({ profile: 'd', owner: 'me', conversationId: 'conv_d', messageId: 'msg_d1', recipient: 'peer', agent: agent1, seq: 1 });
  failedTargets.add('d');
  const ca = client(rows('a'));
  manager.attach('a', ca);
  await manager.poll('a');
  assert.deepEqual(delivered.map(record => `${record.profile}:${record.agent}:${record.replyId}`),
    [`a:${agent1}:msg_r1`, `a:${agent2}:msg_r2`, `a:${agent1}:msg_r3`]);
  assert.deepEqual(ca.afters, [1, 3, 5, 7]);
  await manager.poll('a');
  assert.equal(delivered.length, 3);
  assert.equal(delivered.some(record => record.profile === 'b'), false);
  const cb = client(rows('b'));
  manager.attach('b', cb);
  await manager.poll('b');
  assert.deepEqual(delivered.filter(record => record.profile === 'b').map(record => record.replyId), ['msg_r1', 'msg_r2', 'msg_r3']);
  await manager.detach('a');
  await manager.poll('b');
  assert.equal(delivered.filter(record => record.profile === 'a').length, 3);

  const rowsFor = (profile: string, conversation: string) => [
    { id: `msg_${profile}r1`, seq: 2, conversation_id: conversation, sender_id: 'peer', text: 'one', created_at: stamp, reply_to: `msg_${profile}1` },
    { id: `msg_${profile}n1`, seq: 3, conversation_id: conversation, sender_id: 'peer', text: 'plain', created_at: stamp },
    { id: `msg_${profile}r2`, seq: 4, conversation_id: conversation, sender_id: 'peer', text: 'two', created_at: stamp, reply_to: `msg_${profile}1` },
  ];
  failC = 3;
  const cc = client(rowsFor('c', 'conv_c'), () => failC);
  manager.attach('c', cc);
  await assert.rejects(manager.poll('c'), /offline page/);
  assert.deepEqual(delivered.filter(record => record.profile === 'c').map(record => record.replyId), ['msg_cr1']);
  failC = undefined;
  await manager.poll('c');
  assert.deepEqual(delivered.filter(record => record.profile === 'c').map(record => record.replyId), ['msg_cr1', 'msg_cr2']);

  const cd = client(rowsFor('d', 'conv_d'));
  manager.attach('d', cd);
  await manager.poll('d');
  await manager.poll('d');
  assert.deepEqual(failed.filter(record => record.profile === 'd').map(record => record.replyId), ['msg_dr1', 'msg_dr2']);
  assert.equal(delivered.filter(record => record.profile === 'd').length, 2);
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'x');
  const broken = createDirectReplies({ state: join(blocker, 'state'), deliver: () => 'delivered' });
  await assert.rejects(broken.remember({ profile: 'x', owner: 'me', conversationId: 'conv_x', messageId: 'msg_x', recipient: 'peer', agent: agent1, seq: 1 }));
});


test('direct replies register during an in-flight page and restart at the persisted cursor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-replies-inflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const delivered: DirectReplyRecord[] = [];
  const manager = createDirectReplies({ state: dir, intervalMs: 60_000, log: () => {}, deliver: record => {
    delivered.push(record); return 'delivered';
  } });
  const agent = 'agent:11111111-1111-4111-8111-111111111111@localhost';
  const record = { profile: 'p', owner: 'me', conversationId: 'conv', messageId: 'old', recipient: 'peer', agent, seq: 1 };
  await manager.remember(record);
  const gate = Promise.withResolvers<void>();
  const afters: number[] = [];
  manager.attach('p', { listMessages: async (_conv, after) => {
    const seq = Number(after);
    afters.push(seq);
    await gate.promise;
    const all = [
      { id: 'new', seq: 2, sender_id: 'me', text: 'sent', created_at: stamp },
      { id: 'reply', seq: 3, sender_id: 'peer', text: 'answer', created_at: stamp, reply_to: 'new' },
    ];
    return Buffer.from(JSON.stringify({ messages: all.filter(row => row.seq > seq) }));
  } });
  await manager.remember({ ...record, messageId: 'new', seq: 2 });
  gate.resolve();
  await manager.poll('p');
  await manager.detach('p');
  assert.equal(delivered.some(row => row.replyId === 'reply'), true);
  assert.equal(Math.min(...afters), 1);
});
