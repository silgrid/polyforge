import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { createMailbox } from '@polyforge/messaging';
import { memberMailboxPort } from '../../src/station/connect.ts';
import { world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'WakeMail', lane: 'wake', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
] };
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (f: () => boolean) => { for (const end = Date.now() + 20_000; !f() && Date.now() < end;) await tick(1); return f(); };

function wakeWorld(t: Parameters<typeof world>[0]) {
  const w = world(t, header);
  (w.settings as { step: Record<string, unknown> }).step = {
    alpha: { models: ['pi:vendor/model-a'] },
    beta: { models: ['claude:model-b'] },
  };
  return w;
}

function realMail(w: ReturnType<typeof world>, order: string[]) {
  const alive = new Set<string>();
  let wakeWanted = 0;
  let queued = false;
  let n = 0;
  const sessions = w.options.sessions!;
  sessions.start = async () => { const id = `s${++n}`; alive.add(id); order.push('start'); return { id }; };
  sessions.resume = async (_, input) => { alive.add(input.id); order.push('resume'); return { id: input.id }; };
  sessions.stop = (_, input) => { alive.delete(input.id); order.push('stop'); };
  sessions.deliver = async (_, input) => { order.push(`brief:${input.text.slice(0, 8)}`); return { accepted: true }; };
  const members = memberMailboxPort({
    runs: () => w.guard.list(),
    members: wi => w.guard.members(wi),
    startedStep: (wi, session) => {
      const change = w.guard.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === session)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: () => undefined,
    logicalButler: project => `butler:test/${project}`,
  });
  const box = createMailbox({
    state: join(w.root, 'mail-state'),
    bus: { publish() {}, snapshotOf() {}, subscribe() { return () => {}; } } as never,
    projectOf: () => ({ hub: 'test', project: 'p' }),
    network: () => undefined as never,
    members,
    deliver: async () => undefined,
    admitMail: async ({ address, message }) => {
      const id = address.startsWith('session:') ? address.slice('session:'.length) : '';
      const mem = w.guard.members(w.wi);
      const step = Object.entries(mem.agents).find(([, fixed]) => fixed === id)?.[0];
      const run = w.guard.get(w.wi);
      const session = step ? (run.step === step && run.session ? run.session : mem.woken[step]?.session) : undefined;
      if (!session || !alive.has(session)) {
        wakeWanted++;
        order.push('want-wake');
        return { outcome: 'deferred', reason: 'waking', wait: false };
      }
      order.push(`mail:${message.text}`);
      return queued ? { outcome: 'accepted', queued: true } : { outcome: 'accepted' };
    },
  });
  const mailbox = w.options.mailbox!;
  mailbox.hold = box.hold;
  mailbox.resume = box.resume as typeof mailbox.resume;
  mailbox.expireDispatch = box.expireDispatch as typeof mailbox.expireDispatch;
  async function send(text: string) {
    const fixed = w.guard.members(w.wi).agents.beta!;
    return box.local({ kind: 'user' }).send({
      to: `agent:${fixed}@localhost` as never, text, scope: { hub: 'test', project: 'p' }, ref: { wi: w.wi },
    });
  }
  return { send, setQueued(value: boolean) { queued = value; }, alive, wakeWanted: () => wakeWanted };
}

for (const how of ['stop', 'ended'] as const) {
  test(`blocking 8: ${how} keeps an unread ordinary letter pending and redelivers it on the next wake`, async t => {
    const w = wakeWorld(t);
    await w.start();
    const order: string[] = [];
    const mail = realMail(w, order);
    await mail.send('L1');
    assert.deepEqual(order, ['want-wake']);
    mail.setQueued(true);
    await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
    await tick(10);
    const first = w.guard.members(w.wi).woken.beta!.session;
    assert.ok(order.includes('mail:L1'));
    mail.setQueued(false);
    if (how === 'stop') await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
    else await w.tools.ended(first, 'exit_other');
    order.length = 0;
    const again = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
    assert.equal(again.state, 'started');
    await tick(10);
    assert.ok(order.includes('mail:L1'), `letter redelivered after ${how}: ${order.join(',')}`);
  });
}

test('blocking 9: an abandoned wake releases the fixed-address hold so later mail reaches admitMail again', async t => {
  const w = wakeWorld(t);
  await w.start();
  const order: string[] = [];
  const mail = realMail(w, order);
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const first = w.guard.members(w.wi).woken.beta!.session;
  await w.tools.ended(first, 'ended_without_result');
  const hold = w.options.mailbox!.hold!;
  let entered = false;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  w.options.mailbox!.hold = async id => { await hold(id); entered = true; await gate; };
  const pending = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(await until(() => entered), true);
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  open();
  assert.deepEqual(await pending, { state: 'queued', step: 'beta' });
  w.options.mailbox!.hold = hold;
  order.length = 0;
  await mail.send('after stop');
  assert.ok(order.includes('want-wake'), `mailbox still held: ${order.join(',')}`);
  const again = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(again.state, 'started');
  await tick(10);
  assert.ok(order.includes('mail:after stop'));
});

test('explicit model replacement keeps the new session hold and delivers only after its brief', async t => {
  const w = wakeWorld(t);
  await w.start();
  const order: string[] = [];
  const mail = realMail(w, order);
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const first = w.guard.members(w.wi).woken.beta!.session;
  const apply = w.guard.apply.bind(w.guard);
  w.guard.apply = (async (...args: Parameters<typeof apply>) => {
    const run = await apply(...args);
    if (args[1].kind === 'step.started') await mail.send('during-new');
    return run;
  }) as typeof w.guard.apply;
  order.length = 0;
  const dispatched = await w.tools.call(w.owner, '/agent/start', {
    role: 'step', wi: w.wi, step: 'beta', harness: 'claude', model: 'replacement',
  });
  assert.notEqual((dispatched as { session: string }).session, first);
  await tick(10);
  const brief = order.findIndex(row => row.startsWith('brief:'));
  const delivered = order.indexOf('mail:during-new');
  assert.ok(brief >= 0 && delivered > brief, order.join(','));
});

test('resume failure fallback new keeps its hold and delivers mail sent during startup after the brief', async t => {
  const w = wakeWorld(t);
  await w.start();
  const order: string[] = [];
  const mail = realMail(w, order);
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const first = w.guard.members(w.wi).woken.beta!.session;
  await w.tools.ended(first, 'ended_without_result');
  w.options.sessions!.resume = async () => { throw new Error('gone'); };
  const setWoken = w.guard.setWoken.bind(w.guard);
  w.guard.setWoken = (async (...args: Parameters<typeof setWoken>) => {
    const woken = await setWoken(...args);
    if (woken.session !== first) await mail.send('during-fallback');
    return woken;
  }) as typeof w.guard.setWoken;
  order.length = 0;
  const opened = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(opened.state, 'started');
  assert.notEqual(opened.session, first);
  await tick(10);
  const brief = order.findIndex(row => row.startsWith('brief:'));
  const delivered = order.indexOf('mail:during-fallback');
  assert.ok(brief >= 0 && delivered > brief, order.join(','));
  assert.equal(w.guard.members(w.wi).woken.beta?.session, opened.session);
});
