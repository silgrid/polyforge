// The adapter end to end over a fake harness process (polyforge#286 dev.29 D2b acceptance): spawnStep → the record
// tap → an owner message through the harness's channel → the hand-off on the call ledger → wait → teardown; the
// spawn journal line byte for byte as Go's json.Marshal of capsule.SpawnJournalEntry writes it; an exit without a
// hand-off read through the process's exit report.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { ExitedError, newStepSpawnAdapter } from '../../src/driver/prompt/index.ts';
import { DispositionStarted, type Delivery, type ExitInfo } from '../../../session/src/index.ts';
import { StderrIncompleteNote, StdoutIncompleteNote, messageMarker, type ExitReporter, type Handle, type Message, type Messenger, type Params, type Spawner } from '../../../session/src/spawn/index.ts';
import * as stepcall from '../../src/stepcall/index.ts';
import { appendLedgerHandoff, laneWorkflow, tempDir, writeExtLane } from './helpers.ts';

const bg = (): AbortSignal => new AbortController().signal;

/** A fake harness process: it takes later messages (Messenger) and reports its exit (ExitReporter). */
class FakeHarness implements Handle, Messenger, ExitReporter {
  readonly sent: Message[] = [];
  terminations: number[] = [];
  #done = false;
  exit: ExitInfo = { code: 0, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false };
  pid(): number {
    return 777;
  }
  startedAt(): string {
    return '2026-12-04T00:00:00Z';
  }
  alive(): boolean {
    return !this.#done;
  }
  done(): boolean {
    return this.#done;
  }
  async terminate(boundMs: number): Promise<void> {
    this.terminations.push(boundMs);
    this.#done = true;
  }
  die(): void {
    this.#done = true;
  }
  async sendMessage(_signal: AbortSignal, m: Message): Promise<Delivery> {
    this.sent.push(m);
    return { commandID: 'pf-msg-1-1', disposition: DispositionStarted };
  }
  exitInfo(): ExitInfo {
    return this.exit;
  }
}

class FakeHarnessSpawner implements Spawner {
  readonly params: Params[] = [];
  readonly procs: FakeHarness[] = [];
  async spawn(_signal: AbortSignal, p: Params): Promise<Handle> {
    const h = new FakeHarness();
    this.params.push(p);
    this.procs.push(h);
    // the runtime writes the identity line once the process runs
    await p.journal?.(h.pid(), h.startedAt());
    return h;
  }
}

async function env(t: { after(fn: () => Promise<void>): void }) {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {});
  const sp = new FakeHarnessSpawner();
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: sp,
    pollIntervalMs: 2,
    now: () => new Date('2026-12-04T01:02:03.456Z'),
  });
  return { ad, sp, capDir };
}

test('spawnStep → owner message → hand-off → wait → teardown over a fake harness', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await env(t);
  const owner: capsule.AskLine = { at: '2026-12-04T00:00:01Z', step: 'verification', spawn: 7, kind: 'message', text: 'keep the tests', by: 'owner' };
  const run = await ad.spawnStep(bg(), {
    stepID: 'verification',
    spawnN: 7,
    round: 3,
    harness: 'pi',
    params: new Map([['b', '2'], ['a', '1']]),
    ownerMessages: [owner],
  });
  const [p] = sp.params;
  const proc = sp.procs[0]!;
  // the journal line the runtime's callback wrote, byte for byte (Go: json.Marshal(capsule.SpawnJournalEntry))
  const transcript = join(capDir, 'session', 'session-ab12cd34#6.jsonl');
  assert.equal(p!.transcriptPath, transcript);
  assert.equal(
    await readFile(join(capDir, capsule.DirRuntimeState, capsule.SpawnJournalFile), 'utf8'),
    '{"at":"2026-12-04T01:02:03.456Z","work_item":"wi_sp","step_id":"verification","spawn_token":"ab12cd34#6","pid":777,' +
      '"started_at":"2026-12-04T00:00:00Z","session_handle":"ab12cd34","spawn_n":7,"resume":false,' +
      `"transcript":${JSON.stringify(transcript)},"harness":"pi","language":"en","params":{"a":"1","b":"2"},"round":3}\n`,
  );
  // the run's faces
  assert.deepEqual(run.meta().pid, 777);
  assert.deepEqual(run.carriedMessages(), [owner]);
  // the record tap feeds the delivery watch: the first turn start proves the carried messages were taken
  const watch = run.deliveryWatch()!;
  assert.equal(watch.turnStarted(), false);
  p!.onRecord!('{"type":"agent_start"}');
  assert.equal(watch.turnStarted(), true);
  // a later owner message rides the harness's own channel; its marker in a user message proves delivery
  const d = await run.sendMessage(bg(), { key: 'k1', text: 'and the e2e' });
  assert.deepEqual([d.commandID, proc.sent[0]?.key], ['pf-msg-1-1', 'k1']);
  p!.onRecord!(`{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":${JSON.stringify('and the e2e\n\n' + messageMarker('k1'))}}]}}`);
  assert.equal(watch.confirmed('k1', ''), 'user_message');
  // nothing on the ledger yet: the final look answers none and tears nothing down
  assert.equal(await run.finalLook(), null);
  assert.deepEqual(proc.terminations, []);
  // the hand-off lands: wait collects it and tears the process down within the teardown bound
  await appendLedgerHandoff(capDir, 'verification', 7, stepcall.StatusDone);
  const res = await run.wait(bg());
  assert.deepEqual([res.wiID, res.stepID, res.spawnN, (res.handoff as stepcall.Handoff).status], ['wi_sp', 'verification', 7, 'done']);
  assert.deepEqual(proc.terminations, [5_000]);
  // terminate is the handle's own
  await run.terminate(250);
  assert.deepEqual(proc.terminations, [5_000, 250]);
});

test('a process that exits without a hand-off rejects with its exit report', { timeout: 20_000 }, async (t) => {
  const { ad, sp } = await env(t);
  const run = await ad.spawnStep(bg(), { stepID: 'grill', spawnN: 2 });
  const proc = sp.procs[0]!;
  proc.exit = {
    code: 2,
    signal: '',
    stderrTail: 'one\n\nfatal: two\n  three  \nfour\n',
    stderrIncomplete: true,
    stdoutIncomplete: true,
  };
  proc.die();
  await assert.rejects(run.wait(bg()), (e: unknown) => {
    assert.ok(e instanceof ExitedError);
    assert.deepEqual([e.step, e.spawnN, e.exitCode, e.signal, e.lastError, e.turnError, e.turnOK], ['grill', 2, 2, '', 'fatal: two | three | four', false, false]);
    assert.equal(
      e.message,
      `driver: step grill spawn 2 exited without a result (code 2): fatal: two | three | four [${StderrIncompleteNote}] [${StdoutIncompleteNote}]`,
    );
    return true;
  });
  // a signal-killed process names its signal
  const run2 = await ad.spawnStep(bg(), { stepID: 'grill', spawnN: 3 });
  const p2 = sp.procs[1]!;
  p2.exit = { code: -1, signal: 'killed', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false };
  p2.die();
  await assert.rejects(run2.wait(bg()), { message: 'driver: step grill spawn 3 exited without a result (code -1, killed)' });
});

test('a harness process without a message channel refuses later messages', { timeout: 20_000 }, async (t) => {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {});
  const bare: Spawner = {
    async spawn(): Promise<Handle> {
      return { pid: () => 1, startedAt: () => '', alive: () => true, done: () => false, terminate: async () => {} };
    },
  };
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: bare,
  });
  const run = await ad.spawnStep(bg(), { stepID: 'grill', spawnN: 4 });
  await assert.rejects(run.sendMessage(bg(), { key: 'k', text: 'x' }), { message: 'driver: step grill spawn 4: the harness process takes no later message' });
});

test('a derivation failure names the step and the spawn', { timeout: 20_000 }, async (t) => {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {});
  const failing: Spawner = {
    async spawn(): Promise<Handle> {
      throw new Error('runtime: pi_subagents is on but the worker extension is missing');
    },
  };
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: failing,
  });
  await assert.rejects(ad.spawnStep(bg(), { stepID: 'grill', spawnN: 5 }), {
    message: 'driver: step grill spawn 5 derivation failed: runtime: pi_subagents is on but the worker extension is missing',
  });
  // an invalid pi_subagents value is refused before any derivation
  await assert.rejects(ad.spawnStep(bg(), { stepID: 'grill', spawnN: 6, params: new Map([['pi_subagents', 'maybe']]) }), {
    message: 'driver: pi_subagents "maybe" is invalid: want on or off',
  });
});
