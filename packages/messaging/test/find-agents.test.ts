import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDirectory, createMailbox, type DirectoryExecution, type LocalAddress, type Member, type MemberMailboxPort, type MemberResolution } from '@polyforge/messaging';

const id = (n: number) => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`;
const at = (n: number) => `agent:${id(n)}@localhost` as const;
const box = (n: number) => `session:${id(n)}` as LocalAddress;
const review1 = 0, review2 = 1, build1 = 2, butler1 = 3, butler2 = 4, helper = 5, stepSession = 6, laterSession = 7, lone = 8, audit2 = 9;
const ws = '/srv/work/a';
const user = { kind: 'user' } as const;
const session = { kind: 'session', id: id(helper) } as const;
const step = { kind: 'step', id: id(stepSession), cell: 'alpha', project: 'demo', wi: 'wi_1' } as const;
const found = (result: MemberResolution) => result.kind === 'unique' ? result.member.address
  : result.kind === 'ambiguous' ? result.candidates.map(member => member.address).sort() : result.reason;
const addresses = (rows: readonly Member[]) => rows.map(row => row.address);

function world() {
  const first: DirectoryExecution = { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'review', round: 1, session: id(stepSession),
    members: { agents: { build: id(build1), review: id(review1) }, butler: id(butler1) } };
  const second: DirectoryExecution = { cell: 'alpha', project: 'demo', wi: 'wi_2', status: 'active', step: 'build', round: 1,
    members: { agents: { review: id(review2) }, butler: id(butler2) } };
  const executions = [first, second];
  const dir = createDirectory(() => ({
    sessions: [{ id: id(helper), harness: 'pi', cwd: ws, workspace: ws, title: 'helper' }],
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions,
    butlers: [
      { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', state: 'running' },
      { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_2', state: 'running' },
    ],
  }));
  return { dir, executions };
}

test('a step finds its own ticket: a name shared with another ticket is its own step or butler', () => {
  const { dir } = world();
  assert.equal(found(dir.resolve(step, { member: 'review' })), at(review1));
  assert.equal(found(dir.resolve(step, { member: 'butler' })), at(butler1));
  const butler = { kind: 'butler', cell: 'alpha', project: 'demo', wi: 'wi_2' } as const;
  assert.equal(found(dir.resolve(butler, { member: 'review' })), at(review2));
  assert.equal(found(dir.resolve(butler, { member: 'build' })), 'not-found', 'a ticket butler names only its own steps');
});

test('two of one name are both offered: a session or a person picks one', () => {
  const { dir } = world();
  for (const actor of [user, session]) {
    assert.deepEqual(found(dir.resolve(actor, { member: 'review' })), [at(review1), at(review2)]);
  }
  assert.equal(found(dir.resolve(user, { member: 'nobody' })), 'not-found');
});

test('a ticket narrows a name to one, and so do a project and a workspace', () => {
  const { dir } = world();
  assert.equal(found(dir.resolve(session, { member: 'review', wi: 'wi_1' })), at(review1));
  assert.equal(found(dir.resolve(session, { member: 'review', wi: 'wi_2' })), at(review2));
  assert.equal(found(dir.resolve(session, { member: 'review', wi: 'wi_3' })), 'not-found');
  assert.equal(found(dir.resolve(session, { member: 'build', project: 'demo', workspace: ws })), at(build1));
  assert.equal(found(dir.resolve(session, { member: 'build', project: 'other' })), 'not-found');
  assert.equal(found(dir.resolve(session, { member: 'build', workspace: '/srv/work/b' })), 'not-found');
});

test('a reclaimed ticket keeps its addresses, and its id still finds one member', () => {
  const { dir, executions } = world();
  const rows = () => dir.list(user, { wi: 'wi_1' }).map(row => [row.address, row.dispatch?.session, row.dispatch?.round]);
  const none = (n: number) => [at(n), undefined, undefined];
  assert.deepEqual(rows(), [none(butler1), none(build1), [at(review1), id(stepSession), 1]]);
  executions[0] = { ...executions[0]!, round: 2, session: id(laterSession) };
  assert.deepEqual(rows(), [none(butler1), none(build1), [at(review1), id(laterSession), 2]]);
  assert.equal(found(dir.resolve(session, { member: 'review', wi: 'wi_1' })), at(review1));
  executions[0] = { ...executions[0]!, step: 'build', round: 4 };
  assert.deepEqual(rows(), [none(butler1), [at(build1), id(laterSession), 4], none(review1)], 'the session moves to the step that runs');
});

test('a step reaches only its own ticket, and still answers whoever writes to it', async t => {
  const { dir } = world();
  assert.deepEqual(addresses(dir.list(step)), [at(butler1), at(build1), at(review1)]);
  assert.deepEqual(dir.list(step, { role: 'session' }), []);
  assert.deepEqual(dir.list(step, { wi: 'wi_2' }), []);
  for (const other of [helper, review2, butler2]) {
    assert.equal(found(dir.resolve(step, at(other))), 'not-found');
    assert.equal(found(dir.resolve(step, `agent:${id(other).slice(0, 8)}@localhost`)), 'not-found');
  }
  assert.equal(found(dir.resolve(step, { member: 'helper' })), 'not-found');
  assert.equal(found(dir.resolve(step, { member: 'review', wi: 'wi_2' })), 'not-found');
  assert.equal(found(dir.resolve(step, at(build1))), at(build1));

  const state = mkdtempSync(join(tmpdir(), 'find-agents-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const members: MemberMailboxPort = {
    fixedStep: value => value === id(stepSession) ? box(review1) : undefined,
    resolve: address => address === box(review1) ? { kind: 'step', wi: 'wi_1', session: box(stepSession) }
      : address === box(review2) ? { kind: 'step', wi: 'wi_2' }
      : address === box(butler2) ? { kind: 'butler', wi: 'wi_2', target: box(lone) } : undefined,
  };
  const mailbox = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => ({ hub: 'alpha', project: 'demo' }),
    async deliver() {}, admitMail: () => ({ outcome: 'accepted' }), members,
    butlerTicket: value => value === id(lone) ? 'wi_2' : undefined, resolveButler: (_scope, wi) => wi === 'wi_2' ? box(lone) : box(butler1) });
  const mine = mailbox.local({ kind: 'step', address: at(review1) });
  for (const [sender, back] of [
    [{ kind: 'agent', address: at(helper) }, box(helper)],
    [{ kind: 'step', address: at(review2) }, box(review2)],
    [{ kind: 'butler', address: at(butler2) }, box(lone)],
  ] as const) {
    const letter = await mailbox.local(sender).send({ to: at(review1), text: 'question', scope: { hub: 'alpha', project: 'demo' } });
    assert.equal((await mine.reply(letter.id, { text: 'answer' })).to, back);
  }
  // This way in, every ticket's butler signs with the address they all share.
  const shared = await mailbox.for({ kind: 'butler', wi: 'wi_2' }, { hub: 'alpha', project: 'demo' })
    .send('butler:alpha/demo', box(stepSession), { text: 'question', ref: { wi: 'wi_2' } });
  assert.equal((await mine.reply(shared.id, { text: 'answer' })).to, box(lone), 'the answer goes to the butler that asked, not to its own');
});

test('the Cell tells two projects of one name apart, even with one ticket id in both', () => {
  const dir = createDirectory({
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }, { cell: 'beta', workspace: '/srv/work/b', projects: ['demo'] }],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', members: { agents: { review: id(review1) } } },
      { cell: 'beta', project: 'demo', wi: 'wi_1', status: 'active', members: { agents: { review: id(review2) } } },
    ],
  });
  assert.deepEqual(addresses(dir.list(step)), [at(review1)]);
  assert.equal(found(dir.resolve(step, { member: 'review' })), at(review1));
  assert.equal(found(dir.resolve(step, at(review2))), 'not-found');
  assert.deepEqual(addresses(dir.list(user, { project: 'demo', name: 'review' })), [at(review1), at(review2)]);
  assert.deepEqual(addresses(dir.list(user, { project: 'demo', name: 'review', cell: 'beta' })), [at(review2)]);
});

test('members sort by ticket, role and name after the sessions, and a session without a name is never found by one', () => {
  const sessions = [
    { id: id(helper), harness: 'pi', cwd: ws, workspace: ws },
    { id: id(lone), harness: 'pi', cwd: ws, workspace: ws, title: '' },
    { id: id(stepSession), harness: 'pi', cwd: ws, workspace: ws, title: 'Ada' },
  ];
  const dir = createDirectory({ sessions, mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }], executions: [
    { cell: 'alpha', project: 'demo', wi: 'wi_2', status: 'active', members: { agents: { review: id(review2), audit: id(audit2) } } },
    { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', members: { agents: { review: id(review1), build: id(build1) } } },
  ] });
  assert.deepEqual(addresses(dir.list(user, { project: 'demo' })),
    [at(helper), at(lone), at(stepSession), at(build1), at(review1), at(audit2), at(review2)]);
  for (const name of ['', ' ']) assert.equal(dir.resolve(user, { kind: 'member', member: name }).kind, 'unavailable');
});
