// heartbeat: the Go liveness-loop tests reproduced against src/cells/heartbeat.ts. Go:
// internal/polyforge/daemon/heartbeat_test.go. Go drove the loop through a real daemon Run (newTestDaemon); the TS
// Cell face owns heartbeatLoop itself (E6's Run starts it), so the loop runs here on a test Cell over a scripted hub
// with a short cadence, and an AbortSignal stands in for Shutdown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cappedBackoff, heartbeatLoop, heartbeatSnapshot, liveWIIDs, nextHeartbeatDelay, noteHeartbeat, requestReRegister } from '../../src/cells/index.ts';
import { tempDir, testHubContext } from './harness.ts';
import { setHeartbeatEvery, waitFor } from './helpers-b.ts';

const T = { timeout: 20_000 };

test('heartbeat notifications use the hub name and the current outcome', t => {
  const { core } = testHubContext({ dataDir: tempDir(t), profile: 'demo' });
  const events: unknown[] = [];
  core.ports.publish = (...args) => events.push(args);
  noteHeartbeat(core, 'operator', null);
  noteHeartbeat(core, '', new Error('offline'));
  assert.deepEqual(events, [
    ['hub/demo', 'hub.heartbeat', { last: 'ok', operator: 'operator' }],
    ['hub/demo', 'hub.heartbeat', heartbeatSnapshot(core)],
  ]);
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('Go TestLiveWIIDs: claiming/running/recovering/sealing are live, sorted; paused and done are not; never null', T, () => {
  const jobs = [
    { workItem: 'wi-sealing', project: 'p', state: 'sealing' },
    { workItem: 'wi-paused', project: 'p', state: 'paused' },
    { workItem: 'wi-running', project: 'p', state: 'running' },
    { workItem: 'wi-done', project: 'p', state: 'done' },
    { workItem: 'wi-recovering', project: 'p', state: 'recovering' },
    { workItem: 'wi-claiming', project: 'p', state: 'claiming' },
  ];
  assert.deepEqual(liveWIIDs(jobs), ['wi-claiming', 'wi-recovering', 'wi-running', 'wi-sealing']);
  assert.deepEqual(liveWIIDs([{ workItem: 'wi-p', project: 'p', state: 'paused' }]), [], 'paused is not live');
  assert.deepEqual(liveWIIDs([]), [], 'an empty runtime');
});

test('Go TestNextHeartbeatDelay: doubles per failure, capped at 16× base', T, () => {
  const base = 60_000;
  for (const [streak, want] of [
    [1, 120_000],
    [2, 240_000],
    [3, 480_000],
    [4, 960_000],
    [5, 960_000],
    [50, 960_000],
  ] as const) {
    assert.equal(nextHeartbeatDelay(base, streak), want, `streak ${streak}`);
  }
});

/** A test Cell beating every 15 ms against the harness FakeHub; successes counted apart from attempts. */
function beatingHub(t: Parameters<typeof tempDir>[0]) {
  const tc = testHubContext({ dataDir: tempDir(t), machineID: 'm-test' });
  setHeartbeatEvery(tc.core, 15);
  let fail: Error | null = null;
  let ok = 0;
  tc.hub.heartbeatAnswer = async () => {
    if (fail !== null) throw fail;
    ok++;
    return { registered: false, machine_id: 'm-test', operator_id: 'usr_1' };
  };
  const ac = new AbortController();
  const loop = heartbeatLoop(tc.core, ac.signal);
  t.after(async () => {
    ac.abort();
    await loop;
  });
  return {
    ...tc,
    ac,
    loop,
    attempts: () => tc.hub.beats.length,
    successes: () => ok,
    setFail: (e: Error | null) => {
      fail = e;
    },
  };
}

test('Go TestHeartbeatLoopTicksPayloadAndStops: the loop beats at once and per cadence with the Cell\'s payload, and is dead after the stop', T, async (t) => {
  const c = beatingHub(t);
  await waitFor('first heartbeat ticks', 3_000, () => c.successes() >= 3);
  const p = c.hub.beats[0]!;
  assert.equal(p.machine_id, 'm-test');
  assert.equal(p.runtime_version, 'dev');
  assert.equal(p.mode, 'interactive', 'the mode is the runtime\'s (CellPorts.heartbeatMode; Go d.modes answered "manual")');
  assert.deepEqual(p.live_wi_ids, [], 'an idle Cell carries an empty live list, not null');
  assert.equal(heartbeatSnapshot(c.core).last, 'ok');
  assert.equal(heartbeatSnapshot(c.core).operator, 'usr_1');

  c.ac.abort();
  await c.loop; // the loop returns once stopped
  await sleep(80); // Go: grace for an in-flight tick, then the count must be frozen
  const frozen = c.attempts();
  await sleep(60);
  assert.equal(c.attempts(), frozen, 'heartbeat attempts after the stop');
});

test('Go TestHeartbeatDisabled: a cadence ≤ 0 never arms the loop — zero POSTs', T, async (t) => {
  for (const every of [0, -1]) {
    const tc = testHubContext({ dataDir: tempDir(t) });
    setHeartbeatEvery(tc.core, every);
    const ac = new AbortController();
    const loop = heartbeatLoop(tc.core, ac.signal);
    await sleep(150);
    assert.equal(tc.hub.beats.length, 0, `cadence ${every}: the disabled heartbeat attempted POSTs`);
    await loop; // returned at once, the signal never aborted
    ac.abort();
  }
});

test('Go TestHeartbeatFailureBackoffAndRecovery: a failing hub never kills the loop, attempts back off, the first success resets the cadence', T, async (t) => {
  const c = beatingHub(t);
  await waitFor('the immediate first heartbeat', 3_000, () => c.successes() >= 1);
  c.setFail(new Error('aihub down'));
  const base = c.successes();
  // the loop's own log line closes each beat (the hub's counters move before the beat's bookkeeping is done)
  const failed = () => c.rt.logs.filter((l) => l.startsWith('daemon: heartbeat failed'));
  await waitFor('failed heartbeat attempts accumulate', 3_000, () => failed().length >= 3);
  assert.equal(c.successes(), base, 'failures do not land in the success ledger');
  assert.deepEqual(failed().slice(0, 3), [
    'daemon: heartbeat failed (1 consecutive): aihub down; retry in 30ms',
    'daemon: heartbeat failed (2 consecutive): aihub down; retry in 60ms',
    'daemon: heartbeat failed (3 consecutive): aihub down; retry in 120ms',
  ]);
  assert.equal(heartbeatSnapshot(c.core).last, 'error: aihub down');
  assert.equal(c.core.hb.degraded, 'aihub down', 'a transport failure degrades the Cell');

  c.setFail(null);
  const recovered = () => c.rt.logs.find((l) => l.startsWith('daemon: heartbeat recovered')) ?? '';
  await waitFor('heartbeat recovers after the hub heals', 3_000, () => recovered() !== '');
  assert.ok(c.successes() > base, 'the success ledger moved');
  assert.match(recovered(), /^daemon: heartbeat recovered after \d+ failures$/);
  assert.equal(heartbeatSnapshot(c.core).last, 'ok');
  assert.equal(c.core.hb.degraded, '');
  // the cadence is back to base: two more successes come within a few cadences
  const after = c.successes();
  await waitFor('the base cadence again', 1_000, () => c.successes() >= after + 2);
});

test('Go TestCappedBackoffNonPowerOfTwoCap: the clamp is exact for a cap that is not a power of two', T, () => {
  [1, 2, 4, 8, 10, 10, 10].forEach((want, streak) => {
    assert.equal(cappedBackoff(1_000, streak, 10), want * 1_000, `cappedBackoff(1s, ${streak}, 10)`);
  });
});

test('a missing-machine refusal brings one heartbeat forward without waiting out the failure backoff', T, async (t) => {
  const tc = testHubContext({ dataDir: tempDir(t), machineID: 'm-test' });
  setHeartbeatEvery(tc.core, 1_000);
  let fail: Error | null = null;
  let ok = 0;
  let hold: PromiseWithResolvers<void> | undefined;
  tc.hub.heartbeatAnswer = async () => {
    if (fail !== null) {
      setHeartbeatEvery(tc.core, 5_000);
      throw fail;
    }
    if (hold) await hold.promise;
    ok++;
    return { registered: true, machine_id: 'm-test', operator_id: 'usr_1' };
  };
  const ac = new AbortController();
  const loop = heartbeatLoop(tc.core, ac.signal);
  t.after(async () => {
    ac.abort();
    await loop;
  });
  await waitFor('the first heartbeat', 3_000, () => ok >= 1);
  fail = new Error('aihub down');
  const failed = () => tc.rt.logs.filter((l) => l.startsWith('daemon: heartbeat failed'));
  await waitFor('a failed beat enters the backoff', 4_000, () => failed().length >= 1);
  const attempts = tc.hub.beats.length;
  fail = null;
  hold = Promise.withResolvers<void>();
  const askedAt = Date.now();
  requestReRegister(tc.core);
  await waitFor('the immediate beat starts', 2_000, () => tc.hub.beats.length === attempts + 1);
  assert.ok(Date.now() - askedAt < 2_000, 'the re-register beat did not wait out the 10 s backoff');
  requestReRegister(tc.core);
  requestReRegister(tc.core);
  await sleep(50);
  assert.equal(tc.hub.beats.length, attempts + 1, 'only one immediate beat while it is in flight');
  hold.resolve();
  hold = undefined;
  // The loop records the outcome after the hub's answer, so the record is what is waited for.
  await waitFor('the immediate beat succeeds', 1_000, () => heartbeatSnapshot(tc.core).last === 'ok');
  assert.equal(ok, 2);
  const after = tc.hub.beats.length;
  await sleep(80);
  assert.equal(tc.hub.beats.length, after, 'the next beat waits for the base cadence');
});

test('stopping while a live summary read is pending ends the loop at once', T, async (t) => {
  const tc = testHubContext({ dataDir: tempDir(t), machineID: 'm-test' });
  setHeartbeatEvery(tc.core, 2_000);
  tc.core.hb.telemetry = 1;
  let beats = 0;
  tc.hub.heartbeatAnswer = async () => {
    beats++;
    return { registered: true, machine_id: 'm-test', operator_id: 'usr_1', telemetry_version: 1 };
  };
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  tc.core.ports.liveJobs = async () => {
    reads++;
    if (reads > 1) await gate.promise;
    return [];
  };
  const ac = new AbortController();
  const loop = heartbeatLoop(tc.core, ac.signal);
  t.after(async () => {
    ac.abort();
    await loop;
  });
  await waitFor('the first heartbeat', 3_000, () => beats >= 1);
  await waitFor('the next live summary read hangs', 3_000, () => reads >= 2);
  const stoppedAt = Date.now();
  ac.abort();
  gate.resolve();
  await loop;
  assert.ok(Date.now() - stoppedAt < 500, 'the loop waited out the sleep after the signal aborted');
});
