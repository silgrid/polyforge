// relay.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/relay_test.go): an owner message is
// recorded first, then delivered — into the live dispatch through its message channel, or by the next dispatch's
// prompt — and refusals write nothing. The live-dispatch scenarios drive the relay through a stand-in for the
// loop's wait arm (pop d.relay, relayTake); the whole-Run ones (TestRelayDelivers…, …Interjection…, …Resumes…,
// …Confirms…, …SendFailure…) wait for D2c's loop. TestOwnerMessageTextGuardsSlashAndCarriesTheMarker,
// TestDeliveryWatchProofs and TestOwnerMessagesPromptForms test D2b's functions and are D2b's ports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capsule } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import type { Delivery, Message } from '../../src/spawn/index.ts';
import type { DriverCore, RelayRequest } from '../../src/driver/state/index.ts';
import {
  EvDelivered,
  EvOwnerMessage,
  OwnerMessageError,
  RelayState,
  dispositionResume,
  isInvalidOwnerMessage,
  isParked,
  newRelayState,
  noteMessageResume,
  ownerMessage,
  relayTake,
  takeMessageResume,
  undeliveredMessages,
} from '../../src/driver/interact/index.ts';
import { askEnv, asks, needs, seedAutoAnswerCapsule, tempDir, waitUntil } from './helpers.ts';

/** A step run with the RelayRun face: records the messages it took; a watch whose proofs the test sets. */
class FakeRelayRun {
  readonly sent: Message[] = [];
  readonly seen = new Set<string>();
  turn = false;
  refuse: Error | null = null;
  carried: capsule.AskLine[] | null = null;
  readonly watch = {
    notify: null,
    turnStarted: () => this.turn,
    confirmed: (key: string) => (this.seen.has(key) ? 'user_message' : null),
  };
  wait(): Promise<driver.StepResult> {
    return new Promise(() => {});
  }
  async terminate(): Promise<void> {}
  async sendMessage(_signal: AbortSignal, m: Message): Promise<Delivery> {
    if (this.refuse) throw this.refuse;
    this.sent.push(m);
    return { commandID: 'cmd-' + String(this.sent.length), disposition: 'started' };
  }
  deliveryWatch(): never {
    return this.watch as never;
  }
  carriedMessages(): capsule.AskLine[] | null {
    return this.carried;
  }
}

/** The loop's relay arm (supervision.go's `case req := <-d.relay`), once. */
async function takeOne(d: DriverCore, rl: RelayState, awaiting = false): Promise<boolean> {
  const signal = AbortSignal.timeout(10_000);
  let req: RelayRequest | undefined;
  while ((req = d.relay.pop()) === undefined) {
    if (!(await d.relay.notified(signal))) throw new Error('no relay request');
  }
  return relayTake(d, signal, rl, req, awaiting, () => {});
}

async function parkedEnv(t: Parameters<typeof tempDir>[0]) {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', true);
  const e = await askEnv(t, dir, 1000);
  return { ...e, ask };
}

test('TestOwnerMessageRefusalsWriteNothing', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const { d } = await askEnv(t, dir, 1000);
  const signal = AbortSignal.timeout(10_000);
  for (const text of ['', '   ', 'x'.repeat(capsule.MaxOwnerMessageBytes + 1), 'hello']) {
    const err = await ownerMessage(d, signal, text, 'usr_root').then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err !== null, `accepted ${text.length} bytes with no step agent`);
    assert.equal(isInvalidOwnerMessage(err), text !== 'hello', `${text.length} bytes: ${String(err)}`);
    assert.ok(err instanceof OwnerMessageError && err.ack.at === '', 'nothing recorded: the zero ack');
  }
  assert.deepEqual(await asks(dir), [], 'a refusal wrote');

  // a step between dispatches: no step agent
  d.exec.workflow_status = 'running';
  d.exec.current_step = 'fix';
  d.exec.steps = { ...(d.exec.steps ?? {}), fix: { status: capsule.StepInProgress } };
  await assert.rejects(ownerMessage(d, signal, 'hello', 'usr_root'), /no step agent/);
  assert.deepEqual(await asks(dir), []);
  // a terminal workflow
  d.exec.steps = { ...(d.exec.steps ?? {}), fix: { status: capsule.StepInProgress, dispatch: 1 } };
  d.exec.workflow_status = 'completed';
  await assert.rejects(ownerMessage(d, signal, 'hello', 'usr_root'), /completed/);
  assert.deepEqual(await asks(dir), []);
  // a blocked workflow: ErrParked, nothing written (the station takes it through the park's wake)
  d.exec.workflow_status = 'blocked';
  await assert.rejects(ownerMessage(d, signal, 'hello', 'usr_root'), (e) => isParked(e) && /\(step "fix"\)/.test(String(e)));
  // a failed driver
  d.exec.workflow_status = 'running';
  d.failed = new Error('persist broke');
  await assert.rejects(ownerMessage(d, signal, 'hello', 'usr_root'), /the driver failed; no step agent to talk to: persist broke/);
  assert.deepEqual(await asks(dir), []);
});

test('an owner message with no live process is recorded, announced and wakes the plan (disposition resume)', { timeout: 20_000 }, async (t) => {
  const { d, log, dir, ask } = await parkedEnv(t);
  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), 'take A', 'alice');
  assert.deepEqual(
    [ack.status, ack.kind, ack.ask_at, ack.step, ack.spawn_n, ack.disposition, ack.delivered],
    ['accepted', capsule.AskKindReply, ask.at, 'fix', 1, dispositionResume, false],
  );
  const lines = await asks(dir);
  assert.deepEqual(
    lines.slice(-1).map((l) => [l.at, l.kind, l.ask_at, l.by, l.text]),
    [[ack.at, capsule.AskKindReply, ask.at, 'alice', 'take A']],
  );
  const ev = log.of(EvOwnerMessage);
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0]!.body, { at: ack.at, step: 'fix', spawn_n: 1, kind: 'reply', by: 'alice', text: 'take A', ask_at: ask.at });
  assert.equal(await d.wake.wait(AbortSignal.timeout(1000)), true, 'the plan pass was woken');
  assert.deepEqual(
    (await undeliveredMessages(d, 'fix'))?.map((l) => l.at),
    [ack.at],
    'the next dispatch carries it',
  );
});

test('a live dispatch takes the message: delivered once its marker is seen', { timeout: 20_000, skip: needs('D2b') }, async (t) => {
  const { d, log, dir } = await parkedEnv(t);
  const run = new FakeRelayRun();
  const rl = newRelayState(d, run as unknown as driver.StepRun, 'fix', 1);
  assert.deepEqual([d.liveStep, d.liveSpawn], ['fix', 1]);
  const pending = ownerMessage(d, AbortSignal.timeout(10_000), 'take A', 'alice');
  await waitUntil('the record line', async () => (await asks(dir)).some((l) => l.by === 'alice'));
  const at = (await asks(dir)).find((l) => l.by === 'alice')!.at!;
  run.seen.add(at); // the harness echoes the marker at once
  assert.equal(await takeOne(d, rl), true);
  const ack = await pending;
  assert.deepEqual([ack.disposition, ack.delivered], ['started', true]);
  assert.equal(run.sent.length, 1);
  assert.equal(run.sent[0]!.key, at, 'the delivery key is the line stamp');
  const delivered = (await asks(dir)).filter((l) => l.kind === capsule.AskKindDelivered);
  assert.deepEqual(
    delivered.map((l) => l.msg_at),
    [at],
  );
  assert.deepEqual(log.of(EvDelivered)[0]!.body, {
    at,
    msg_at: at,
    step: 'fix',
    spawn_n: 1,
    kind: 'reply',
    disposition: 'started',
    confirmed_by: 'user_message',
    command_id: 'cmd-1',
  });
});

test('a request the sender gave up on before the loop took it is dropped without an answer (Go: the send never happened)', { timeout: 20_000 }, async (t) => {
  const { d, dir } = await parkedEnv(t);
  const run = new FakeRelayRun();
  const rl = newRelayState(d, run as unknown as driver.StepRun, 'fix', 1);
  const ac = new AbortController();
  const pending = ownerMessage(d, ac.signal, 'take A', 'alice').then(
    () => null,
    (e: unknown) => e,
  );
  await waitUntil('the record line', async () => (await asks(dir)).some((l) => l.by === 'alice'));
  await new Promise((r) => setImmediate(r)); // the request is on the queue
  ac.abort();
  const err = await pending;
  assert.ok(err instanceof OwnerMessageError, String(err));
  assert.notEqual(err.ack.at, '', 'recorded: the ack carries the line');
  assert.equal(await takeOne(d, rl), true, 'the loop goes on');
  assert.equal(run.sent.length, 0, 'the abandoned request reached no process');
  assert.deepEqual(
    (await asks(dir)).filter((l) => l.kind === capsule.AskKindDelivered),
    [],
  );
  assert.equal((await undeliveredMessages(d, 'fix'))?.length, 1, 'the next dispatch carries it');
});

test('relayTake drops a request the dispatch already carries, or that a delivered line names', { timeout: 20_000 }, async (t) => {
  const { d, dir } = await parkedEnv(t);
  const run = new FakeRelayRun();
  const rl = newRelayState(d, run as unknown as driver.StepRun, 'fix', 1);
  const pending = ownerMessage(d, AbortSignal.timeout(10_000), 'take A', 'alice');
  await waitUntil('the record line', async () => (await asks(dir)).some((l) => l.by === 'alice'));
  const at = (await asks(dir)).find((l) => l.by === 'alice')!.at!;
  rl.carried = [{ at }];
  assert.equal(await takeOne(d, rl), true);
  const ack = await pending;
  assert.deepEqual([ack.disposition, ack.delivered], [dispositionResume, false]);
  assert.equal(run.sent.length, 0);
});

test('a live dispatch without a message channel: recorded, refused, the next dispatch carries it', { timeout: 20_000 }, async (t) => {
  const { d, dir } = await parkedEnv(t);
  const plain = { wait: () => new Promise<never>(() => {}), terminate: async () => {} };
  const rl = newRelayState(d, plain, 'fix', 1);
  assert.equal(rl.notify(), null);
  const pending = ownerMessage(d, AbortSignal.timeout(10_000), 'take A', 'alice').then(
    () => null,
    (e: unknown) => e,
  );
  await waitUntil('the record line', async () => (await asks(dir)).some((l) => l.by === 'alice'));
  assert.equal(await takeOne(d, rl), false, 'not taken: an awaiting dispatch ends its warm window');
  const err = await pending;
  assert.ok(err instanceof OwnerMessageError);
  assert.match(err.message, /^driver: the step process did not take the message \(it is recorded; the next dispatch carries it\): the step process takes no later message$/);
  assert.equal(err.ack.disposition, dispositionResume);
  assert.notEqual(err.ack.at, '');
});

test('takeMessageResume: the note, else the records (a blocked hand-off or an undelivered reply to the newest dispatch\'s ask)', { timeout: 20_000 }, async (t) => {
  const { d, dir, ask } = await parkedEnv(t);
  noteMessageResume(d, 'fix');
  assert.equal(await takeMessageResume(d, 'fix'), true, 'the note');
  assert.equal(await takeMessageResume(d, 'fix'), false, 'cleared; no journal: no derived fact');
  await capsule.appendAsk(dir, { at: '2026-11-23T00:05:00Z', step: 'fix', spawn: 1, kind: capsule.AskKindReply, ask_at: ask.at, text: 'A', by: 'alice' });
  // the spawn journal names dispatch 1 of fix: its conversation ended on the ask whose reply is undelivered
  const { appendFile, mkdir } = await import('node:fs/promises');
  const { join, dirname } = await import('node:path');
  const journal = join(dir, 'runtime-state', capsule.SpawnJournalFile);
  await mkdir(dirname(journal), { recursive: true });
  await appendFile(journal, JSON.stringify({ at: '2026-11-23T00:00:00Z', work_item: 'wi_run', step_id: 'fix', spawn_n: 1 }) + '\n');
  assert.equal(await takeMessageResume(d, 'fix'), true, 'derived from the records after a restart');
  assert.equal(await takeMessageResume(d, 'review'), false);
});
