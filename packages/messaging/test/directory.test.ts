import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDirectory, DefaultChannel, runAnchor, ticketChannel } from '@polyforge/messaging';
import { parseAddress } from '@polyforge/contract';

const idA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const idB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const idC = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
const idD = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
const wsOne = '/srv/work/a';
const wsTwo = '/srv/work/b';
const user = { kind: 'user' } as const;
const opened = (seq = 1) => [{ seq, change: { kind: 'run.opened', settings: {} } }];

test('default channel lists recoverable ordinary sessions without Hub and excludes history, archived and disabled spaces', () => {
  const dir = createDirectory({
    sessions: [
      { id: idA, harness: 'pi', cwd: `${wsOne}/repo`, workspace: wsOne, title: '同名', inFlight: true, model: 'p/m' },
      { id: idB, harness: 'claude', cwd: `${wsOne}/repo`, workspace: wsOne, title: '同名' },
      { id: idC, harness: 'pi', cwd: `${wsOne}/repo`, workspace: wsOne, archived: true },
      { id: idD, harness: 'pi', cwd: '/srv/work/off', workspace: '/srv/work/off', workspaceState: 'disabled' },
      { id: '4faf1898-ea66-41bb-8a09-6fa48381bdee', harness: 'pi', cwd: `${wsOne}/repo`, dispatch: 'step' },
      { id: '5faf1898-ea66-41bb-8a09-6fa48381bdee', harness: 'pi', cwd: `${wsOne}/repo`, kind: 'butler', butler: { cell: 'local', project: 'demo', generation: 1 } },
      { id: '7faf1898-ea66-41bb-8a09-6fa48381bdee', harness: 'pi', cwd: `${wsOne}/repo`, kind: 'workflow' },
      { id: '6faf1898-ea66-41bb-8a09-6fa48381bdee', harness: 'pi', cwd: `${wsOne}/repo`, nonSession: true },
    ],
  });
  const listed = dir.list(user);
  assert.deepEqual(listed.map(m => m.address), [`agent:${idA}@localhost`, `agent:${idB}@localhost`]);
  assert.equal(listed[0]!.channel, DefaultChannel);
  assert.equal(listed[0]!.role, 'session');
  assert.equal(listed[0]!.state, 'running');
  assert.equal(listed[0]!.model, 'p/m');
  assert.equal(listed[1]!.state, 'idle');
  assert.equal(listed[0]!.scope.project, undefined, 'no execution record means no project guess');
  assert.deepEqual(parseAddress(listed[0]!.address)?.canonical, `agent:${idA}@localhost`);
});

test('same-name sessions and member selectors return candidates instead of guessing; fixed addresses stay fixed', () => {
  let sessions = [
    { id: idA, harness: 'pi', cwd: `${wsOne}/repo`, workspace: wsOne, title: '同名' },
    { id: idB, harness: 'pi', cwd: `${wsOne}/repo`, workspace: wsOne, title: '同名' },
  ];
  const dir = createDirectory(() => ({ sessions }));
  const byName = dir.resolve(user, { member: '同名' });
  assert.equal(byName.kind, 'ambiguous');
  assert.deepEqual(byName.kind === 'ambiguous' && byName.candidates.map(m => m.address).sort(),
    [`agent:${idA}@localhost`, `agent:${idB}@localhost`]);
  const byShort = dir.resolve(user, `agent:${idA.slice(0, 8)}@localhost`);
  assert.equal(byShort.kind, 'unique');
  assert.equal(byShort.kind === 'unique' && byShort.member.address, `agent:${idA}@localhost`);
  sessions = [{ ...sessions[0]!, title: '改名' }, { ...sessions[1]!, title: '也改名' }];
  assert.equal(dir.resolve(user, { member: '同名' }).kind, 'unavailable');
  assert.equal(dir.resolve(user, `agent:${idA}@localhost`).kind, 'unique');
  assert.equal(dir.resolve(user, { to: `agent:${idA}@localhost`, member: '同名' }).kind, 'unavailable');
  assert.equal((dir.resolve(user, `agent:${idC}@m-abc123def456`) as { reason?: string }).reason, 'remote-unsupported');
});

test('two Cells with the same project keep channels and project filters apart', () => {
  const dir = createDirectory({
    sessions: [
      { id: idA, harness: 'pi', cwd: wsOne, workspace: wsOne, dispatch: 'step' },
      { id: idB, harness: 'pi', cwd: wsTwo, workspace: wsTwo, dispatch: 'step' },
    ],
    mappings: [
      { cell: 'alpha', workspace: wsOne, projects: ['demo'] },
      { cell: 'beta', workspace: wsTwo, projects: ['demo'] },
    ],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'review', round: 1, session: idA, ledger: opened(), members: { agents: { review: idA } } },
      { cell: 'beta', project: 'demo', wi: 'wi_2', status: 'active', step: 'review', round: 1, session: idB, ledger: opened(), members: { agents: { review: idB } } },
    ],
    butlers: [
      { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', session: idC, state: 'running' },
      { cell: 'beta', project: 'demo', generation: 1, wi: 'wi_2', session: idD, state: 'running' },
    ],
  });
  const alpha = dir.list(user, { cell: 'alpha', project: 'demo' });
  assert.deepEqual(alpha.map(m => [m.role, m.address, m.channel]).sort(), [
    ['butler', `agent:${idC}@localhost`, ticketChannel('alpha', 'demo', 'wi_1', 1)],
    ['step', `agent:${idA}@localhost`, ticketChannel('alpha', 'demo', 'wi_1', 1)],
  ]);
  const steps = dir.list(user, { role: 'step', project: 'demo' });
  assert.deepEqual(steps.map(m => m.address).sort(), [`agent:${idA}@localhost`, `agent:${idB}@localhost`]);
  const ambiguous = dir.resolve(user, { member: 'review' });
  assert.equal(ambiguous.kind, 'ambiguous');
  const channel = ticketChannel('beta', 'demo', 'wi_2', 1);
  const unique = dir.resolve(user, { member: 'review', channel });
  assert.equal(unique.kind === 'unique' && unique.member.address, `agent:${idB}@localhost`);
  const stepActor = { kind: 'step' as const, id: idA, cell: 'alpha', project: 'demo' };
  const own = dir.resolve(stepActor, { member: 'review' });
  assert.equal(own.kind === 'unique' && own.member.address, `agent:${idA}@localhost`);
  assert.equal(dir.list(stepActor).some(m => m.address === `agent:${idB}@localhost`), false);
});

test('same Step reclaim fixes step+round+session and only settings reclaims move the channel anchor', () => {
  const oldSession = idA;
  const current = idB;
  const dir = createDirectory({
    sessions: [
      { id: oldSession, harness: 'pi', cwd: `${wsOne}/capsule`, dispatch: 'step' },
      { id: current, harness: 'pi', cwd: `${wsOne}/capsule`, dispatch: 'step' },
    ],
    mappings: [{ cell: 'alpha', workspace: wsOne, projects: ['demo'] }],
    executions: [{
      cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'review', round: 2, session: current,
      members: { agents: { review: current } },
      ledger: [
        { seq: 1, change: { kind: 'run.opened', settings: {} } },
        { seq: 2, change: { kind: 'step.started' } },
        { seq: 3, change: { kind: 'decision' } },
        { seq: 4, change: { kind: 'run.resumed' } },
        { seq: 5, change: { kind: 'step.ended' } },
        { seq: 6, change: { kind: 'run.resumed', settings: { models: [] } } },
      ],
    }],
  });
  assert.equal(runAnchor([
    { seq: 1, change: { kind: 'run.opened', settings: {} } },
    { seq: 2, change: { kind: 'run.resumed' } },
  ]), 1);
  const channel = ticketChannel('alpha', 'demo', 'wi_1', 6);
  const ticket = dir.list(user, { channel });
  assert.deepEqual(ticket.map(m => [m.role, m.member, m.dispatch, m.address]), [
    ['step', 'review', { step: 'review', round: 2, session: current }, `agent:${current}@localhost`],
  ]);
  assert.equal(dir.list(user, { channel: ticketChannel('alpha', 'demo', 'wi_1', 1) }).length, 0);
  assert.equal(dir.resolve(user, `agent:${oldSession}@localhost`).kind, 'unavailable');
  assert.equal(dir.resolve(user, `agent:${current.slice(0, 8)}@localhost`).kind, 'unique');
});

test('old butler generations stay hidden; archived and disabled spaces remove their members', () => {
  const dir = createDirectory({
    sessions: [
      { id: idA, harness: 'pi', cwd: wsOne, title: 'keep' },
      { id: idB, harness: 'pi', cwd: wsOne, archived: true, title: 'archived' },
      { id: idC, harness: 'pi', cwd: wsOne, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1' } },
      { id: idD, harness: 'claude', cwd: wsOne, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 2, wi: 'wi_1' }, title: 'current' },
    ],
    mappings: [
      { cell: 'alpha', workspace: wsOne, projects: ['demo'] },
      { cell: 'beta', workspace: wsTwo, projects: ['other'], disabled: true },
    ],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', ledger: opened() },
      { cell: 'beta', project: 'other', wi: 'wi_9', status: 'active', step: 'build', round: 1, session: idB, ledger: opened(), workspace: wsTwo, members: { agents: { build: idB } } },
    ],
    butlers: [
      { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', session: idC, state: 'stopped' },
      { cell: 'alpha', project: 'demo', generation: 2, wi: 'wi_1', session: idD, state: 'running' },
    ],
  });
  const current = dir.list(user, { role: 'butler', project: 'demo' });
  assert.deepEqual(current.map(m => [m.address, m.generation]), [[`agent:${idD}@localhost`, 2]]);
  assert.equal(dir.resolve(user, `agent:${idC}@localhost`).kind, 'unavailable');
  assert.equal(dir.resolve(user, `agent:${idB}@localhost`).kind, 'unavailable');
  assert.deepEqual(dir.list(user, { channel: DefaultChannel }).map(m => m.address), [`agent:${idA}@localhost`]);
  assert.equal(dir.list(user, { project: 'other' }).length, 0);
  assert.equal(dir.list({ kind: 'butler', cell: 'alpha', project: 'demo' }, { role: 'butler' }).length, 1);
});


test('only a ticket has a butler: a project has none, and a ticket channel names its latest one', () => {
  const projectId = idC;
  const ticketId = idD;
  const dir = createDirectory({
    sessions: [
      { id: projectId, harness: 'pi', cwd: wsOne, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 2 } },
      { id: ticketId, harness: 'claude', cwd: wsOne, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 5, wi: 'wi_1' } },
    ],
    mappings: [{ cell: 'alpha', workspace: wsOne, projects: ['demo'] }],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'work', round: 1, ledger: opened(), members: { agents: { work: idA }, butler: ticketId } },
    ],
    butlers: [
      { cell: 'alpha', project: 'demo', generation: 2, session: projectId, state: 'running' } as never,
      { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', session: idB, state: 'old' },
      { cell: 'alpha', project: 'demo', generation: 5, wi: 'wi_1', session: ticketId, state: 'running' },
    ],
  });
  const butlers = dir.list(user, { role: 'butler', project: 'demo' });
  assert.deepEqual(butlers.map(member => [member.address, member.channel, member.scope.wi, member.generation]), [
    [`agent:${ticketId}@localhost`, ticketChannel('alpha', 'demo', 'wi_1', 1), 'wi_1', 5],
  ]);
  assert.equal(dir.resolve(user, `agent:${projectId}@localhost`).kind, 'unavailable');
  assert.equal(dir.resolve(user, `agent:${ticketId}@localhost`).kind, 'unique');
  const ticketMember = dir.resolve(user, { member: 'butler', channel: ticketChannel('alpha', 'demo', 'wi_1', 1) });
  assert.equal(ticketMember.kind === 'unique' && ticketMember.member.address, `agent:${ticketId}@localhost`);
  assert.equal(dir.resolve(user, `agent:${idB}@localhost`).kind, 'unavailable');
});

test('a Step query maps an ordinary session by workspace and active project without an execution row', () => {
  const dir = createDirectory({
    sessions: [
      { id: idA, harness: 'pi', cwd: `${wsOne}/capsule`, workspace: wsOne, dispatch: 'step' },
      { id: idB, harness: 'pi', cwd: `${wsOne}/repo`, workspace: wsOne, title: 'helper' },
      { id: idC, harness: 'pi', cwd: `${wsTwo}/repo`, workspace: wsTwo, title: 'other' },
    ],
    mappings: [
      { cell: 'alpha', workspace: wsOne, projects: ['demo'] },
      { cell: 'beta', workspace: wsTwo, projects: ['demo'] },
    ],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'review', round: 1, session: idA, ledger: opened(), members: { agents: { review: idA } } },
    ],
  });
  const stepActor = { kind: 'step' as const, id: idA, cell: 'alpha', project: 'demo' };
  const listed = dir.list(stepActor, { role: 'session' });
  assert.deepEqual(listed.map(m => m.address), [`agent:${idB}@localhost`]);
  assert.equal(listed[0]!.scope.project, 'demo');
  const resolved = dir.resolve(stepActor, `agent:${idB}@localhost`);
  assert.equal(resolved.kind, 'unique');
});
