import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import type { Adapter } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { wiredServices } from './wired.ts';

async function settleWithin(promise: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => ({ settled: true as const, rejected: false as const, error: undefined }),
        error => ({ settled: true as const, rejected: true as const, error }),
      ),
      new Promise<{ settled: false }>(resolve => {
        timer = setTimeout(() => resolve({ settled: false }), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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

  const queuedTurn = station.sessions.turn(owner, { id: target.id, text: 'queued turn' });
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
  assert.equal(queuedOutcome.rejected, true);
  assert.ok(
    queuedOutcome.error instanceof PfError
      && ((queuedOutcome.error.httpStatus === 409 && queuedOutcome.error.detail === '会话已归档。')
        || (queuedOutcome.error.httpStatus === 404 && queuedOutcome.error.detail === 'Session not found.')),
    `unexpected queued turn error: ${String(queuedOutcome.error)}`,
  );

  const inbox = () => station.mailbox.local({ kind: 'user' }).inbox();
  for (const deadline = Date.now() + 10_000; !(await inbox()).some(mail => mail.text === 'queued letter'); await new Promise(resolve => setTimeout(resolve, 10))) {
    assert.ok(Date.now() < deadline, 'queued letter must return to the owner inbox');
  }
});
