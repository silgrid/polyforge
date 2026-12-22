import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox } from '@polyforge/messaging';
import { Guard, Slots, type Members } from '../../src/guard/index.ts';
import { memberMailboxPort } from '../../src/station/connect.ts';

const scope = { hub: 'red', project: 'demo' };
const lane = { project: 'demo', header: { lane: 'alpha-lane', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
] } };
const address = (id: string) => `agent:${id}@localhost` as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'guard-mailbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = new Guard({
    root, hub: 'red', stepTimeoutMs: 60_000,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {},
    pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} },
  });
  let members: Members = { agents: {}, butler: '', woken: {} };
  return { root, guard, setMembers(value: Members) { members = value; }, members: () => members };
}

function mailbox(t: TestContext, root: string, guard: Guard, members: () => Members) {
  const delivered: string[] = [];
  const persisted: string[] = [];
  const port = memberMailboxPort({
    runs: () => guard.list(),
    members: wi => guard.members(wi),
    startedStep: (wi, session) => {
      const change = guard.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === session)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: () => undefined,
    logicalButler: project => `butler:red/${project}`,
  });
  void members;
  const box = createMailbox({
    state: join(root, 'mail'),
    bus: { publish() {}, snapshotOf() {} },
    projectOf: () => scope,
    members: port,
    dispatchOf: session => {
      const view = guard.view(session);
      return view ? { step: view.step, round: view.round, session } : undefined;
    },
    deliver: async () => {},
    admitMail: input => { delivered.push(input.message.text); return { outcome: 'accepted', queued: true }; },
    echoed: () => false,
    recordFormal: () => {},
    formalRoute: () => 'direct',
    formalUndelivered: input => { persisted.push(input.message.text); return true; },
  });
  t.after(() => guard.close());
  return { box, delivered, persisted };
}

test('hold before step.started keeps mail pending until resume, using the real guard member mapping', async t => {
  const f = fixture(t);
  const { box, delivered } = mailbox(t, f.root, f.guard, f.members);
  await f.guard.open('w', lane, {});
  f.setMembers(f.guard.members('w'));
  const session = randomUUID();
  await box.hold(session);
  await f.guard.apply('w', { kind: 'step.started', step: 'alpha', session });
  const step = f.guard.members('w').agents.alpha!;
  const sent = await box.local({ kind: 'user' }).send({ to: address(step), text: 'before-brief', workItem: 'w', scope });
  assert.equal(sent.state, 'pending');
  assert.deepEqual(delivered, [], 'mail stays held during startup');
  await box.resume(session);
  assert.deepEqual(delivered, ['before-brief']);
});

test('after handoff a queued owner formal answer still expires into the ticket via the ledger step mapping', async t => {
  const f = fixture(t);
  const { box, delivered, persisted } = mailbox(t, f.root, f.guard, f.members);
  await f.guard.open('w', lane, {});
  f.setMembers(f.guard.members('w'));
  const first = randomUUID();
  await f.guard.apply('w', { kind: 'step.started', step: 'alpha', session: first });
  const answer = await box.answer(scope, f.guard.get('w'), 'OWNER ANSWER');
  assert.equal(answer.delivered, false);
  await f.guard.handoff('w', first, async () => {});
  assert.equal(f.guard.get('w').session, undefined);
  await box.expireDispatch(first, 'dispatch-ended', undefined, { retainFormal: false });
  assert.deepEqual(persisted, ['OWNER ANSWER']);
  const second = randomUUID();
  await f.guard.apply('w', { kind: 'step.started', step: 'alpha', session: second });
  const before = delivered.length;
  await box.resume(second);
  assert.deepEqual(delivered.slice(before), [], 'a rework session never receives the answered round');
});
