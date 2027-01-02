import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import type { Adapter } from '@polyforge/session/host';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { dispatch, T, world } from './run-world.ts';
import { wiredServices } from './wired.ts';

async function settleWithin<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(value => ({ settled: true as const, value })),
      new Promise<{ settled: false }>(resolve => {
        timer = setTimeout(() => resolve({ settled: false }), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function observe(promise: Promise<unknown>) {
  return promise.then(
    () => ({ rejected: false as const, error: undefined }),
    error => ({ rejected: true as const, error }),
  );
}

test('deleting a running session with a queued turn and queued agent mail removes it without restarting, rejects the turn, and routes mail to the owner', { timeout: 30_000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-delete-queued-'));
  const prompts: string[] = [];
  const firstTurnStarted = Promise.withResolvers<void>();
  let starts = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent, onExit }) {
      starts++;
      return {
        async prompt(text) {
          prompts.push(text);
          onEvent({ type: 'agent_start' });
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          firstTurnStarted.resolve();
        },
        async deliver() {},
        async abort() {},
        close() { setImmediate(() => onExit()); },
      };
    },
  };
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const target = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const writer = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    for (const id of [target.id, writer.id]) {
      if (station.sessions.store.sessions.has(id)) await station.sessions.stop(owner, { id }).catch(() => undefined);
    }
    await rm(state, { recursive: true, force: true });
  });

  const running = station.sessions.turn(owner, { id: target.id, text: 'first turn' }).catch(() => undefined);
  await firstTurnStarted.promise;

  const queuedTurn = observe(station.sessions.turn(owner, { id: target.id, text: 'queued turn' }));
  const sent = await station.mailbox.local({ kind: 'agent', address: `session:${writer.id}` })
    .send({ to: `session:${target.id}`, text: 'queued letter' });
  assert.deepEqual([sent.state, prompts], ['pending', ['first turn']]);

  const startsBeforeErase = starts;
  const deleted = await station.sessions.erase(owner, { id: target.id, removeWorktrees: false });
  await running;

  assert.deepEqual(deleted, { ok: true, sessionId: target.id });
  assert.equal(station.sessions.store.sessions.has(target.id), false);
  assert.equal(starts, startsBeforeErase);
  assert.deepEqual(prompts, ['first turn']);

  const queuedOutcome = await settleWithin(queuedTurn, 2_000);
  assert.equal(queuedOutcome.settled, true, 'queued turn must reject immediately instead of hanging');
  assert.equal(queuedOutcome.value.rejected, true);
  assert.ok(
    queuedOutcome.value.error instanceof PfError
      && ((queuedOutcome.value.error.httpStatus === 409 && queuedOutcome.value.error.detail === '会话已归档。')
        || (queuedOutcome.value.error.httpStatus === 404 && queuedOutcome.value.error.detail === 'Session not found.')),
    `unexpected queued turn error: ${String(queuedOutcome.value.error)}`,
  );

  const inbox = () => station.mailbox.local({ kind: 'user' }).inbox();
  for (const deadline = Date.now() + 10_000; !(await inbox()).some(mail => mail.text === 'queued letter'); await new Promise(resolve => setTimeout(resolve, 10))) {
    assert.ok(Date.now() < deadline, 'queued letter must return to the owner inbox');
  }
});

test('a step cannot hand off while its started child is still stopping during deletion, and hands off once the deletion result arrives', T, async t => {
  const w = await world(t);
  await saveAgent(
    input => w.services.sessions.agents.change(owner, input),
    { name: '主编', prompt: '话要短。', callable: true, access: 'allow-all' },
  );
  await w.ok(await w.session(), 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', dispatch(w, 'run_1', 'write'));
  const step = await w.step('run_1', 'write');
  const reply = await w.ok(step, 'agent', 'start', '--agent', '主编', '--text', '看改动');
  const id = /agent:([0-9a-f-]+)@localhost/.exec(reply)![1]!;
  await eventually(() => assert.ok(w.latest(id)?.prompts.at(-1)?.includes('看改动')));
  assert.deepEqual(w.services.waitsFor(step.id), ['看改动']);

  const closing = Promise.withResolvers<void>();
  w.held.closing = closing.promise;
  const erasing = w.services.sessions.erase(owner, { id, removeWorktrees: false });
  try {
    await eventually(() => assert.equal(w.latest(id)?.closed, true));
    assert.equal(w.services.sessions.store.sessions.has(id), true);
    assert.equal(step.prompts.filter(text => text.includes(' id=result:')).length, 0);
    assert.deepEqual(w.services.waitsFor(step.id), ['看改动']);
    const blocked = await w.handoff(step, 'done', '写了。');
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /还在等「看改动」的结论，不能交接/);
    assert.equal(step.closed, false);
  } finally {
    w.held.closing = undefined;
    closing.resolve();
    await erasing;
  }

  await eventually(() => assert.equal(step.prompts.filter(text => text.includes(' id=result:')).length, 1));
  assert.ok(step.prompts.some(text => text.includes('会话已删除，没做完。')));
  assert.equal(w.services.sessions.store.sessions.has(id), false);
  assert.deepEqual(w.services.waitsFor(step.id), []);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
});
