// Gate G3 for the interaction lane (polyforge#286 dev.29 D2d, TS-SPLIT plan §4): each of the four crash-point
// families of handoff.go, autoanswer.go and relay.go kills a child driver once (PF_CRASH_AT, SIGKILL); the restart
// then makes every write exactly once and answers exactly once.
//
//   driver.writes:<step>             after the round's pending hub writes, before the step_result transition
//   driver.settled:<step>            after the transition, before the hand-off's event sections
//   driver.autoanswer.reply:<step>   after the automatic reply's append, before its auto_answered event
//   driver.owner_message:<step>      after the owner message's record line and event, before the delivery
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { EnvVar } from '@polyforge/pf-core/crashpoint';
import { append, read as readLedger } from '../../src/stepcall/index.ts';
import { EvAutoAnswered, EvDelivered, EvOwnerMessage } from '../../src/driver/interact/index.ts';
import { asks, autoReplies, mustInit, mustStart, needs, readExec, seedAutoAnswerCapsule, spec, tempDir, testEnv } from './helpers.ts';

const child = new URL('./crash-child.ts', import.meta.url).pathname;

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** Runs one child driver life; crashAt names the point it dies at (none: the restart). */
function life(mode: string, dir: string, crashAt?: string): Promise<Exit> {
  const env = { ...process.env };
  delete env[EnvVar];
  if (crashAt) env[EnvVar] = crashAt;
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--conditions=source', child, mode, dir], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    p.on('error', reject);
    p.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

async function events(dir: string): Promise<{ kind: string; body: Record<string, unknown> }[]> {
  try {
    return (await readFile(join(dir, 'events.jsonl'), 'utf8'))
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function hubWrites(dir: string): Promise<number> {
  try {
    return (await readFile(join(dir, 'hub-writes.jsonl'), 'utf8')).split('\n').filter((l) => l !== '').length;
  } catch {
    return 0;
  }
}

test('G3 driver.autoanswer.reply: the reply is appended once and its event emitted once across the kill', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', true);

  const killed = await life('autoanswer', dir, 'driver.autoanswer.reply:fix');
  assert.equal(killed.signal, 'SIGKILL', `the child died at the crash point (code ${killed.code}): ${killed.stderr}`);
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1, 'the reply is on the record');
  assert.equal((await events(dir)).filter((e) => e.kind === EvAutoAnswered).length, 0, 'the kill came before the event');

  const restart = await life('autoanswer', dir);
  assert.equal(restart.code, 0, restart.stderr);
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1, 'the restart appended no second reply');
  const answered = (await events(dir)).filter((e) => e.kind === EvAutoAnswered);
  assert.equal(answered.length, 1, 'the restart rebuilt the event once (the audit replay)');
  assert.deepEqual([answered[0]!.body.ask_at, answered[0]!.body.elapsed], [ask.at, '31m0s']);
});

test('G3 driver.owner_message: the message is recorded once and delivered once across the kill', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', true);

  const killed = await life('owner', dir, 'driver.owner_message:fix');
  assert.equal(killed.signal, 'SIGKILL', `the child died at the crash point (code ${killed.code}): ${killed.stderr}`);
  const replies = (await asks(dir)).filter((l) => l.kind === capsule.AskKindReply && l.by === 'alice');
  assert.equal(replies.length, 1, 'the record holds the reply');
  assert.equal(replies[0]!.ask_at, ask.at, 'a reply to the open ask');
  assert.equal((await events(dir)).filter((e) => e.kind === EvOwnerMessage).length, 1, 'the record, then its event, then the kill');

  for (let i = 0; i < 2; i++) {
    const restart = await life('owner-resume', dir);
    assert.equal(restart.code, 0, restart.stderr);
  }
  const lines = await asks(dir);
  assert.equal(lines.filter((l) => l.kind === capsule.AskKindReply && l.by === 'alice').length, 1, 'recorded exactly once');
  const delivered = lines.filter((l) => l.kind === capsule.AskKindDelivered);
  assert.equal(delivered.length, 1, 'delivered exactly once: the second restart finds nothing undelivered');
  assert.equal(delivered[0]!.msg_at, replies[0]!.at);
  assert.equal((await events(dir)).filter((e) => e.kind === EvDelivered).length, 1);
});

/** A capsule whose build step (round 1) is in progress under dispatch 1, with one pending hub write and its done hand-off. */
async function seedSettle(t: Parameters<typeof tempDir>[0]): Promise<string> {
  const dir = await tempDir(t);
  const { d } = await testEnv(t, [spec('build'), spec('review')], {}, { dir });
  await mustInit(d);
  await mustStart(d, 'build', 1);
  await append(dir, {
    kind: 'result',
    step: 'build',
    round: 1,
    spawn: 1,
    call: 1,
    verb: 'hub.file',
    outcome: 'ok',
    pending: [{ id: 'w1', verb: 'file', key: 'k1', project: 'p', lane: 'develop', goal: 'g', content: 'c' }],
  });
  await append(dir, { kind: 'result', step: 'build', round: 1, spawn: 1, call: 2, verb: 'handoff', outcome: 'ok', handoff: { status: 'done' } });
  return dir;
}

async function assertSettledOnce(dir: string): Promise<void> {
  assert.equal(await hubWrites(dir), 1, 'the pending hub write was made exactly once');
  const execs = (await readLedger(dir)).filter((l) => l.kind === 'exec' && l.op === 'w1');
  assert.deepEqual(
    execs.map((l) => l.outcome),
    ['done'],
    'one execution line for the write',
  );
  const ex = await readExec(join(dir, capsule.ExecutionJSON));
  assert.equal(ex.steps?.build?.status, 'done', 'build settled');
  assert.equal(ex.current_step, 'review');
  assert.equal((await events(dir)).filter((e) => e.kind === 'step_done').length, 1, 'the hand-off was settled exactly once');
}

for (const point of ['driver.writes', 'driver.settled'] as const) {
  test(`G3 ${point}: the round's hub writes and the hand-off's settle happen once across the kill`, { timeout: 60_000, skip: needs('D2c') }, async (t) => {
    const dir = await seedSettle(t);
    const killed = await life('settle', dir, `${point}:build`);
    assert.equal(killed.signal, 'SIGKILL', `the child died at the crash point (code ${killed.code}): ${killed.stderr}`);
    assert.equal(await hubWrites(dir), 1, 'the write was made before the kill');
    const ex = await readExec(join(dir, capsule.ExecutionJSON));
    assert.equal(ex.steps?.build?.status, point === 'driver.writes' ? 'in_progress' : 'done', 'the transition is the line between the two points');

    const restart = await life('settle', dir);
    assert.equal(restart.code, 0, restart.stderr);
    await assertSettledOnce(dir);
  });
}
