import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type MailboxPorts, type Project, type MailNetwork } from '@polyforge/messaging';

const project = { hub: 'red', project: 'demo' };
const me = 'butler:red/demo';
const human = { kind: 'user' } as const;
const agent = { kind: 'butler' } as const;

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const machines = ['east', 'west', 'third'];
  const groups: { id: string; kind: string; name: string }[] = [];
  const history: { text: string; seq: number }[] = [];
  const afters: number[] = [];
  const delivered: string[] = [];
  let listings = 0;
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  const push = (text: string) => history.push({ seq: history.length + 1, text });
  const client: MailNetwork['client'] = {
    async listConversations() { listings++; return json({ conversations: groups.map(g => ({ ...g, last_seq: history.length })) }); },
    async projectContacts(name) {
      assert.equal(name, 'demo');
      return [{ id: 'member', display_name: 'Member' }];
    },
    async createGroup(input) {
      assert.deepEqual(input, { name: 'agents:demo', members: ['member'] });
      groups.push({ id: 'conv_agents', kind: 'group', name: input.name });
      return json(groups.at(-1));
    },
    async sendMessage({ text, conversation_id }) {
      assert.equal(conversation_id, 'conv_agents');
      push(text);
      return json({ seq: history.length });
    },
    async listMessages(id, after) {
      assert.equal(id, 'conv_agents');
      const seq = Number(after);
      afters.push(seq);
      const messages = history.slice(seq, seq + 2);
      return json({ messages, last_seq: messages.at(-1)?.seq ?? 0 });
    },
  };
  const hosts = (scope: Project) => scope.hub === 'red' && scope.project === 'demo' ? machines : ['east'];
  const host = (machine: string, ports: Partial<MailboxPorts> = {}) => createMailbox({
    state: join(dir, machine),
    bus: { publish() {}, snapshotOf() {} },
    network: scope => ({ machine, machines: hosts(scope), client }),
    projectOf: id => id === 'task' ? project : undefined,
    async deliver({ id, text }) { delivered.push(`${machine}:${id}:${text}`); },
    ...ports,
  });
  return { host, machines, groups, history, afters, delivered, push, client, listings: () => listings };
}

test('one registration for this hub and project never starts a conversation poll', async t => {
  const { host, listings, machines } = world(t);
  const east = host('east');
  await east.poll({ ...project, hub: 'blue' });
  await east.poll({ ...project, project: 'different' });
  machines.splice(1);
  await east.poll(project);
  await assert.rejects(east.for(human, project).send('owner', 'owner@west', { text: 'missing' }));
  assert.equal(listings(), 0);
});

test('one project group carries owner choices and replies only to the named machines', async t => {
  const { host, history, groups } = world(t);
  const east = host('east');
  const west = host('west');
  const third = host('third');
  const box = east.for(agent, project);
  const owner = west.for(human, project);
  await west.poll(project);
  assert.equal(groups.length, 0);
  const ref = { wi: 'demo#1' };
  const { id } = await box.send(me, 'owner@west', { text: 'Confirm?', ref });
  assert.equal(JSON.parse(history[0]!.text).to, 'owner@west');
  for (const node of [east, west, third]) await node.poll(project);
  for (const node of [east, third]) assert.deepEqual(await node.for(human, project).inbox('owner'), []);
  const [message] = await owner.inbox('owner');
  assert.equal(message?.id, id);
  assert.equal(message?.from, `${me}@east`);
  await owner.ack('owner', id, 'go');
  await east.poll(project);
  const [reply] = await box.inbox(me);
  assert.equal(reply?.from, 'owner@west');
  assert.deepEqual(reply?.ref, ref);
  assert.equal(reply?.text, 'go');
  assert.equal(groups.length, 1);
});

test('a lost cross-machine reply receipt leaves the question open and retry reaches the origin only once', async t => {
  const { host, client } = world(t);
  const east = host('east');
  const west = host('west');
  const { id } = await east.for(agent, project).send(me, 'owner@west', { text: 'Confirm?', ref: { wi: 'one' } });
  await west.poll(project);
  const send = client.sendMessage;
  client.sendMessage = async input => { await send(input); throw new Error('lost receipt'); };
  await assert.rejects(west.for(human, project).ack('owner', id, 'go'), /lost receipt/);
  client.sendMessage = send;
  assert.equal((await west.questions(project, 'one')).length, 1);
  await west.for(human, project).ack('owner', id, 'go');
  await east.poll(project);
  const box = east.for(agent, project);
  const replies = await box.inbox(me);
  assert.equal(replies.length, 1);
  const reply = replies[0]!;
  await box.ack(me, reply.id);
  assert.equal((await east.message(project, reply.id))?.from, 'owner@west');
});

test('group history pages skip unrelated bodies and other scopes; reconnect never repeats delivery', async t => {
  const { host, push, history, delivered, afters } = world(t);
  const east = host('east');
  const west = host('west');
  const box = east.for(agent, project);
  await box.send(me, 'session:task@west', { text: 'go' });
  const wire = JSON.parse(history[0]!.text);
  push('a team message');
  for (const change of [{ hub: 'blue' }, { project: 'other' }, { to: 'butler:red/other@west' }]) {
    push(JSON.stringify({ ...wire, id: crypto.randomUUID(), ...change }));
  }
  await west.poll(project);
  assert.deepEqual(afters, [0, 2, 4]);
  await west.poll(project);
  assert.equal(afters.at(-1), 5);
  await host('west').poll(project);
  assert.deepEqual(delivered, ['west:task:go']);
  assert.deepEqual(await west.for(human, project).inbox('butler:red/other'), []);
  await assert.rejects(box.send(me, 'session:foreign@west', { text: 'wrong' }), { code: 'AUTH-403' });
});

test('legacy cross-machine mail from the local user is decoded once at the target and replayed once', async t => {
  const { host, history, delivered, push, client } = world(t);
  const east = host('east');
  const west = host('west');
  const sent = await east.local(human).send({ to: 'session:task@west', text: 'hello', scope: project });
  assert.equal(sent.to, 'session:task@west');
  assert.equal(sent.state, 'delivered');
  const wire = JSON.parse(history[0]!.text);
  assert.equal(wire.from, 'user:owner@localhost@east');
  assert.equal(wire.to, 'session:task@west');
  assert.equal(wire.source, 'user');
  await west.poll(project);
  await west.poll(project);
  await host('west').poll(project);
  assert.deepEqual(delivered.filter(row => row.endsWith(':task:hello')), ['west:task:hello']);
  push(JSON.stringify(wire));
  await west.poll(project);
  assert.equal(delivered.filter(row => row.endsWith(':task:hello')).length, 1);
  await assert.rejects(east.local(human).send({ to: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@west', text: 'no', scope: project }),
    { code: 'CORE-409' });
});
test('new remote agent addresses are refused without touching the legacy project group or double-delivering replays', async t => {
  const { host, history, groups, delivered, push, client } = world(t);
  const east = host('east');
  const west = host('west');
  const id = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
  const actor = { kind: 'step' as const, address: `agent:${id}@localhost`, dispatch: { step: 'review', round: 1, session: id } };
  await assert.rejects(east.local(actor).send({ to: `agent:${id}@west`, text: 'remote agent' }), { code: 'CORE-409' });
  await assert.rejects(east.local(actor).send({ to: 'user:usr_1@aihub', text: 'remote user' }), { code: 'CORE-409' });
  assert.equal(history.length, 0);
  assert.equal(groups.length, 0);
  assert.deepEqual(delivered, []);
  await east.for(agent, project).send(me, 'session:task@west', { text: 'legacy business' });
  push(JSON.stringify({ hub: 'red', project: 'demo', id: '0faf1898-ea66-41bb-8a09-6fa48381bee0', at: new Date().toISOString(),
    text: 'new remote envelope', from: `agent:${id}@east`, to: `agent:${id}@west` }));
  await west.poll(project);
  await west.poll(project);
  await host('west').poll(project);
  assert.deepEqual(delivered, ['west:task:legacy business']);
});


test('an explicit cross-machine scope is not overridden by another Cell project lookup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent: Record<string, unknown>[] = [];
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  const client: MailNetwork['client'] = {
    async listConversations() { return json({ conversations: [{ id: 'g', kind: 'group', name: 'agents:demo', last_seq: 0 }] }); },
    async sendMessage({ text }) { sent.push(JSON.parse(text) as Record<string, unknown>); return json({ seq: 1 }); },
    async listMessages() { return json({ messages: [] }); },
    async projectContacts() { return []; },
    async createGroup() { return json({ id: 'g', kind: 'group', name: 'agents:demo' }); },
  };
  const mailbox = createMailbox({ state: dir, bus: { publish() {}, snapshotOf() {} },
    projectOf: () => ({ hub: 'red', project: 'demo' }), machines: () => ['east'],
    network: scope => ({ machine: 'east', machines: ['east', 'west'], client }), async deliver() {} });
  await mailbox.local(human).send({ to: 'session:task@west', text: 'scoped', scope: { hub: 'blue', project: 'demo' } });
  assert.equal(sent[0]?.hub, 'blue');
  assert.equal(sent[0]?.project, 'demo');
});

test('a letter from another machine to butler takes the same route here, and a replay finds it where it first went', async t => {
  const w = world(t);
  const open = new Set(['wi_a']);
  const start = () => w.host('west', { ticketOpen: (_scope, wi) => open.has(wi), resolveButler: () => 'session:task',
    dispatchOf: id => ({ session: id, generation: 3 }) });
  const east = w.host('east', { dispatchOf: id => ({ session: id, generation: 1 }) }).for(agent, project);
  const running = await east.send(me, `${me}@west`, { text: 'running', ref: { wi: 'wi_a' } });
  const elsewhere = await east.send(me, `${me}@west`, { text: 'not here', ref: { wi: 'wi_b' } });
  const west = start();
  await west.poll(project);
  const kept = async (box: typeof west, id: string) => { const found = await box.message(project, id); return [found?.to, found?.toGeneration]; };
  assert.deepEqual(await kept(west, running.id), ['session:task', 3]);
  assert.deepEqual(await kept(west, elsewhere.id), ['user:owner@localhost', undefined]);
  open.clear();
  const again = start();
  await again.poll(project);
  assert.deepEqual((await again.local(human).inbox()).map(message => message.id), [elsewhere.id]);
  assert.deepEqual(w.delivered.filter(line => line.includes('running')).length, 1);
});
