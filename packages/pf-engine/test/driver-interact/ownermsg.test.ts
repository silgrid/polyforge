// ownermsg.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/ownermsg_test.go): the owner's
// messages of a step's round are the relay's own lines of that step, a reply naming no step or another step never
// counts, and a message outlives an intent retry (the same round).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capsule } from '@polyforge/pf-core';
import { transition, stamp, IntentRetry, type DriverCore } from '../../src/driver/state/index.ts';
import {
  EvOwnerMessage,
  dispositionResume,
  ownerMessage,
  ownerMessageAt,
  ownerMessagesOfRoundLocked,
} from '../../src/driver/interact/index.ts';
import {
  asks,
  deliverStepID,
  gateSpec,
  intentResult,
  mustInit,
  mustStart,
  readExec,
  secondRound,
  settleResult,
  spec,
  testEnv,
} from './helpers.ts';

/** Go: relayOwner — relays text through the driver's owner-message face with no live process; answers its stamp. */
async function relayOwner(d: DriverCore, step: string, spawn: number, kind: string, text: string): Promise<string> {
  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), text, 'alice');
  assert.equal(ack.kind, kind, 'relay ack kind');
  assert.equal(ack.step, step, 'relay ack step');
  assert.equal(ack.spawn_n, spawn, 'relay ack spawn');
  assert.equal(ack.disposition, dispositionResume, 'no live process: the next dispatch carries it');
  const lines = await asks(d.wi.capsuleDir);
  assert.ok(lines.length > 0);
  const l = lines[lines.length - 1]!;
  assert.deepEqual(
    [l.at, l.kind, l.step, Number(l.spawn ?? 0), l.text, l.by],
    [ack.at, kind, step, spawn, text, 'alice'],
    "the relay's line carries its own step and spawn",
  );
  return ack.at;
}

/** Go: appendLine — appends l stamped now; answers its stamp. */
async function appendLine(d: DriverCore, l: capsule.AskLine): Promise<string> {
  const at = stamp(d);
  await capsule.appendAsk(d.wi.capsuleDir, { ...l, at });
  return at;
}

/** Go: failDeliver — a second round of deliver whose lines(gateSpawn) are recorded, then deliver fails; answers whether the round had an owner message. */
async function failDeliver(d: DriverCore, n: number, lines: (gateSpawn: number) => Promise<void>): Promise<boolean> {
  await secondRound(d, deliverStepID, n);
  await lines(n + 1);
  const owned = (await ownerMessagesOfRoundLocked(d, deliverStepID)).length > 0;
  await transition(d, {
    kind: 'step_result',
    stepID: deliverStepID,
    spawnN: n + 1,
    result: {
      wiID: '',
      stepID: deliverStepID,
      spawnN: n + 1,
      outcome: 'gate_failed',
      output: null,
      blocker: null,
      intent: null,
      submittedAt: null,
      handoff: null,
      handoffCall: 0,
    },
  });
  return owned;
}

test('TestOwnerMessagesOfTheRoundAreTheRelaysLines', { timeout: 30_000 }, async (t) => {
  const { d, log } = await testEnv(t, [spec('build'), gateSpec(deliverStepID, 'build')]);
  d.workflow.maxRewinds = 5;
  await mustInit(d);

  // a relayed reply to the gate's own ask counts
  assert.ok(
    await failDeliver(d, 1, async (n) => {
      await appendLine(d, { step: deliverStepID, spawn: n, kind: capsule.AskKindAsk, text: 'merge or back to code?' });
      await relayOwner(d, deliverStepID, n, capsule.AskKindReply, 'back to code');
    }),
    'a relayed reply is an owner message of the round',
  );
  assert.equal(log.count(EvOwnerMessage), 1, `the relay emitted its owner_message event: ${log.kinds().join(',')}`);

  // a relayed live message (no ask open) counts
  let msgAt = '';
  assert.ok(
    await failDeliver(d, 3, async (n) => {
      msgAt = await relayOwner(d, deliverStepID, n, capsule.AskKindMessage, 'the fixture is wrong, go back');
    }),
    'a relayed message is an owner message of the round',
  );

  // a delivered receipt, another step's message and a reply naming another step never count
  assert.equal(
    await failDeliver(d, 5, async (n) => {
      await appendLine(d, { step: deliverStepID, spawn: n, kind: capsule.AskKindDelivered, msg_at: msgAt });
      await appendLine(d, { step: 'build', spawn: n - 1, kind: capsule.AskKindMessage, text: 'x', by: 'alice' });
      const askAt = await appendLine(d, { step: deliverStepID, spawn: n, kind: capsule.AskKindAsk, text: 'which?' });
      await appendLine(d, { step: 'build', spawn: n - 1, kind: capsule.AskKindReply, ask_at: askAt, text: 'y', by: 'alice' });
    }),
    false,
    "SYMPTOM: a receipt, another step's message or a reply naming another step counted as the round's owner message",
  );

  // a reply naming no step counts for none
  assert.equal(
    await failDeliver(d, 7, async (n) => {
      const askAt = await appendLine(d, { step: deliverStepID, spawn: n, kind: capsule.AskKindAsk, text: 'merge?' });
      await appendLine(d, { kind: capsule.AskKindReply, ask_at: askAt, text: 'back to code', by: 'alice' });
    }),
    false,
    "a reply naming no step counted as the round's owner message",
  );
});

test('TestPerOwnerNamesTheRelaysLine', { timeout: 30_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('build'), gateSpec('check', 'build'), spec('after')]);
  await mustInit(d);
  const n = await secondRound(d, 'check', 1);
  await appendLine(d, { step: 'check', spawn: n, kind: capsule.AskKindAsk, text: 'another round, or cancel?' });
  const replyAt = await relayOwner(d, 'check', n, capsule.AskKindReply, 'try the fixture once more');
  const foreign = await appendLine(d, { step: 'build', spawn: n - 1, kind: capsule.AskKindMessage, text: 'go', by: 'alice' });
  const receipt = await appendLine(d, { step: 'check', spawn: n, kind: capsule.AskKindDelivered, msg_at: replyAt });
  for (const [name, at] of [
    ["another step's message", foreign],
    ['a delivered receipt', receipt],
  ] as const) {
    assert.equal(await ownerMessageAt(d, 'check', at), null, `SYMPTOM: ${name} was taken as the owner's message to check`);
  }
  const msg = await ownerMessageAt(d, 'check', replyAt);
  assert.equal(msg?.text, 'try the fixture once more', "the relayed reply is the round's owner message");
});

test('TestOwnerMessageOutlivesAnIntentRetry', { timeout: 30_000 }, async (t) => {
  const { d, execPath } = await testEnv(t, [spec('build'), gateSpec(deliverStepID, 'build')]);
  d.workflow.maxRewinds = 3;
  await mustInit(d);
  const n = await secondRound(d, deliverStepID, 1);
  await appendLine(d, { step: deliverStepID, spawn: n, kind: capsule.AskKindAsk, text: 'merge as is?' });
  const replyAt = await relayOwner(d, deliverStepID, n, capsule.AskKindReply, 'no, take it again from a clean conversation');
  const round = (await readExec(execPath)).steps?.[deliverStepID]?.round;
  await settleResult(d, intentResult(deliverStepID, n, IntentRetry, replyAt, '', 'the owner wants a fresh take'));
  await mustStart(d, deliverStepID, n + 1);
  assert.equal((await readExec(execPath)).steps?.[deliverStepID]?.round, round, 'a retry stays in the round');
  assert.notEqual(await ownerMessageAt(d, deliverStepID, replyAt), null, 'SYMPTOM: the re-run dispatch cannot cite the round\'s reply');
});
