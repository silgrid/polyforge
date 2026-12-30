import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type LocalAddress, type Message } from '@polyforge/messaging';
import { Guard, Slots, type LaneSnapshot } from '../../src/guard/index.ts';
import { ticketMembers } from '../../src/station/members.ts';
import { ticketMail } from '../../src/station/ticket-mail.ts';

const scope = { hub: 'red', project: 'demo' };
const lane: LaneSnapshot = { project: 'demo', header: { lane: 'two-steps', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
] } };
const at = (id: string) => `session:${id}` as LocalAddress;
const uuid = (n: number) => `${String(n).padStart(8, '0')}-ea66-41bb-8a09-6fa48381bdee`;
const butlerOf = (wi: string) => uuid(9_000 + Number(wi.slice(1)));

function world(t: TestContext, { root = '', look = () => {} } = {}) {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), 'member-index-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
  }
  const guard = new Guard({
    root: join(root, 'runs'), hub: 'red', stepTimeoutMs: 60_000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} }, bus: { publish: look }, crashpoint: look,
  });
  t.after(() => guard.close());
  const projects = { rowFor: (_project: string, wi: string) => ({ view: () => ({ sessionId: butlerOf(wi) }) }) };
  const members = ticketMembers({ c: { profile: 'red' }, station: { sessions: { store: { sessions: new Map() } } }, guard, projects,
    workspace: () => root } as never);
  const { rules } = ticketMail({ hubs: new Map([['red', { guard, projects, memberMailbox: members.mailbox }]]), runs: () => undefined } as never);
  return { root, guard, rules, resolve: rules.members.resolve, fixedStep: rules.members.fixedStep, projectOf: members.projectOf,
    open: (wi: string) => rules.ticketOpen(scope, wi) };
}

test('listing letters does not read the tickets again for each letter', async t => {
  const { root, guard, rules } = world(t);
  const tickets = Array.from({ length: 20 }, (_, n) => `w${n}`);
  for (const [n, wi] of tickets.entries()) {
    await guard.open(wi, lane, {});
    await guard.apply(wi, { kind: 'step.started', step: 'alpha', session: uuid(100 + n) });
  }
  function mailbox(count: number) {
    const state = join(root, `mail-${count}`), chat = at(uuid(1)), boxes = new Map<string, Message[]>();
    for (let n = 0; n < count; n++) {
      const wi = tickets[n % tickets.length]!, butler = n % 3 ? at(butlerOf(wi)) : at(guard.members(wi).butler);
      const [from, to] = n % 2 ? [chat, butler] : [butler, chat];
      const letter: Message = { id: `letter-${n}`, from, to, text: `第 ${n} 封`, at: new Date(n * 1_000).toISOString(), read: false,
        status: 'delivered', source: 'agent', ...scope, workItem: wi };
      boxes.set(to, [...boxes.get(to) ?? [], letter]);
    }
    mkdirSync(join(state, 'mailbox'), { recursive: true });
    for (const [to, letters] of boxes) {
      writeFileSync(join(state, 'mailbox', `${encodeURIComponent(to)}.jsonl`), letters.map(row => JSON.stringify(row) + '\n').join(''));
    }
    return createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, agent: () => ({ name: '会话' }),
      admitMail: () => ({ outcome: 'accepted' }), members: rules.members, ticketOpen: rules.ticketOpen,
      butlerTicket: id => tickets.find(wi => butlerOf(wi) === id) });
  }

  const reads = new Map<string, number>();
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((file: string, ...rest: []) => {
    if (/ledger\.jsonl$|[\\/]\.members[\\/]/.test(String(file))) reads.set(file, (reads.get(file) ?? 0) + 1);
    return real(file, ...rest);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const list = t.mock.method(guard, 'list');
  function listed(box: ReturnType<typeof mailbox>) {
    reads.clear();
    list.mock.resetCalls();
    const rounds = box.rounds();
    return { rounds, files: reads.size, most: Math.max(0, ...reads.values()), lists: list.mock.callCount() };
  }
  const few = mailbox(10), many = mailbox(300);
  await guard.setWoken('w0', 'beta', { session: uuid(200) });
  const small = listed(few);
  await guard.setWoken('w0', 'beta', { session: uuid(201) });
  const large = listed(many), again = listed(many);
  assert.deepEqual([small.rounds.length, large.rounds.length], [10, 300]);
  assert.ok(large.rounds.every(({ from, to }) => (from.wi ?? to.wi) !== undefined && !from.gone && !to.gone), 'each letter names its open ticket');
  assert.deepEqual([small.files, small.most], [40, 1], 'the ledger and the members of 20 tickets, once each');
  assert.deepEqual([large.files, large.most, large.lists], [small.files, small.most, small.lists]);
  assert.deepEqual([again.files, again.lists], [0, small.lists]);
  assert.deepEqual(again.rounds, large.rounds);
});

test('an address follows its ticket at once', async t => {
  let look = () => {};
  const w = world(t, { look: () => look() }), { guard, resolve, fixedStep, projectOf } = w;
  await guard.open('w1', lane, {});
  const { agents, butler } = guard.members('w1'), alpha = at(agents.alpha!), beta = at(agents.beta!);
  const [first, woken, second] = [uuid(11), uuid(12), uuid(13)] as [string, string, string];
  look = () => { for (const id of [agents.alpha!, agents.beta!, butler, first, woken, second]) [resolve(at(id)), fixedStep(id), projectOf(id)]; };
  const step = (session?: string) => ({ kind: 'step', wi: 'w1', session: session && at(session) });
  assert.deepEqual([resolve(alpha), resolve(beta)], [step(), step()]);
  assert.deepEqual([fixedStep(first), projectOf(first)], [undefined, undefined]);
  assert.deepEqual(['alpha', 'beta'].map(name => projectOf(agents[name]!)), ['demo', 'demo']);

  await guard.apply('w1', { kind: 'step.started', step: 'alpha', session: first });
  assert.deepEqual([resolve(alpha), fixedStep(first), projectOf(first)], [step(first), alpha, 'demo'], 'a step started');

  await guard.setWoken('w1', 'beta', { session: woken });
  assert.deepEqual([resolve(beta), fixedStep(woken), projectOf(woken)], [step(woken), beta, 'demo'], 'a member woken');

  await guard.apply('w1', { kind: 'step.ended', session: first });
  assert.deepEqual([resolve(alpha), fixedStep(first)], [step(), alpha], 'an ended step keeps its own address');
  await guard.apply('w1', { kind: 'step.started', step: 'beta', session: second });
  assert.deepEqual([resolve(beta), fixedStep(second), fixedStep(woken), projectOf(woken)], [step(second), beta, undefined, undefined], 'the next round');

  assert.deepEqual([resolve(at(butler)), w.open('w1')], [{ kind: 'butler', wi: 'w1', target: at(butlerOf('w1')) }, true]);
  await guard.apply('w1', { kind: 'step.ended', session: second });
  await guard.apply('w1', { kind: 'decision', action: 'done', why: 'ok' }, guard.get('w1'));
  assert.deepEqual([resolve(at(butler)), w.open('w1')], [{ kind: 'butler', wi: 'w1' }, false], 'the ticket ended');

  const later = world(t, { root: w.root });
  assert.deepEqual([later.resolve(at(butler)), later.fixedStep(first)], [undefined, undefined]);
  await later.guard.recover();
  assert.deepEqual([later.resolve(at(butler)), later.fixedStep(first)], [{ kind: 'butler', wi: 'w1' }, alpha], 'the host started again');

  await guard.discard('w1', () => {});
  assert.deepEqual([resolve(alpha), resolve(at(butler)), fixedStep(first), projectOf(first), projectOf(butler), w.open('w1')],
    [undefined, undefined, undefined, undefined, undefined, false], 'the ticket taken away');
});
