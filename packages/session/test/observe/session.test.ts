// session.test.ts — Go: internal/polyforge/observe/session_test.go (polyforge#286 dev.29 D3d): the v1.5 M4
// revalidation semantics — the periodic session-verify the monitor tick piggybacks.
//
//   - matches === false → OBSuperseded reaches the runtime queue, an event records the new holder's fingerprint, and
//     the monitor stops supervising (detection suppressed) while making NO hub transition;
//   - matches === true → nothing happens (still the holder);
//   - transport error → NO action (never act on a network error), one event, and the retry is bounded;
//   - a config without a verifier simply skips the whole mechanism.

import { existsSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { api, protocol } from '../../../contract/index.ts';
import type { Queue } from '../../src/supervise/index.ts';
import type { observe as seams } from '../../../pf-engine/src/seams/index.ts';
import { EvJobStopped, EvPublished, EvSessionSuperseded, EvSessionVerifyFailed } from '../../src/observe/events.ts';
import { OBSuperseded, RTRecovered, type Monitor } from '../../src/observe/monitor.ts';
import {
  FakeHandle,
  HOUR,
  SEC,
  T,
  eventsOf,
  expectNoOB,
  expectNoVerdict,
  newTestMonitor,
  pushed,
  rawWrite,
  sleep,
  soon,
  waitOB,
  writeExec,
  writePendingQuestion,
} from './fake.ts';

/** Go: fakeVerifier — the SessionVerifier test double. */
class FakeVerifier implements seams.SessionVerifier {
  calls = 0;
  readonly #ans: (wi: string, sid: string) => Promise<api.SessionVerifyResponse>;
  constructor(ans: (wi: string, sid: string) => Promise<api.SessionVerifyResponse>) {
    this.#ans = ans;
  }
  sessionVerify(wi: string, sid: string): Promise<api.SessionVerifyResponse> {
    this.calls++;
    return this.#ans(wi, sid);
  }
}

/** A SessionVerifyResponse with Go's zero values for the fields a test leaves out. */
function verifyResp(r: Partial<api.SessionVerifyResponse> & { work_item_id: string }): api.SessionVerifyResponse {
  return { matches: false, status: '', clean_pause: false, ...r };
}

/** The raw body bytes of an event (Go: string(e.Body)). */
function bodyText(e: protocol.EventEntry): string {
  return (e.body as { text?: string } | undefined)?.text ?? '';
}

/**
 * Go: newSessionTestMonitor — a monitor whose attachment carried a session id and whose cfg binds the given verifier
 * + shrunk cadence.
 */
async function newSessionTestMonitor(
  t: TestContext,
  sid: string,
  verifier: seams.SessionVerifier | null,
  cadence: number,
): Promise<{ m: Monitor; ob: Queue<protocol.OBMsg> }> {
  const h = new FakeHandle('att_s');
  const { m, ob } = await newTestMonitor(t, h, (c) => {
    c.revalidateMs = cadence;
    c.verify = verifier;
  });
  // The session id rides the RTStarted/RTRecovered message in production; re-attach through rtQ so the monitor loop
  // adopts it the way it adopts a real recovery.
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 1, session_id: sid }, handle: h });
  await soon(2 * SEC, 'session attach never adopted', () => m.sessionID === sid);
  return { m, ob };
}

// TestRevalidateMismatchSupersedes: matches=false → OBSuperseded is emitted (carrying the new holder's fingerprint as
// the m4 audit), the session_superseded VERDICT event lands exactly once, and the monitor stops supervising
// (detection suppressed) — superseded, not terminal: no OBCompleted and no hub transition (the fake verifier's call
// log is the only server contact).
test('TestRevalidateMismatchSupersedes', T, async (t) => {
  const verifier = new FakeVerifier(async (wi) =>
    verifyResp({ work_item_id: wi, matches: false, status: 'running', current_fingerprint: 'ab12cd34ef56aa00' }),
  );
  const { m, ob } = await newSessionTestMonitor(t, 'sess_secret_1', verifier, 20);

  const msg = await waitOB(ob, 'OBSuperseded');
  assert.equal(msg.kind, OBSuperseded, `OB message: ${JSON.stringify(msg)}`);
  assert.ok(msg.work_item === 'wi_test' && msg.spawn_n === 1, `OBSuperseded identity: ${JSON.stringify(msg)}`);
  assert.ok(
    (msg.detail ?? '') !== '' && (msg.detail ?? '').includes('ab12cd34ef56aa00'),
    `OBSuperseded detail must carry the current holder fingerprint: ${JSON.stringify(msg)}`,
  );

  // One emission and one verdict event (the PUBLIC fingerprint — never the secret): the OB queue never drops and the
  // runtime fences OBSuperseded on the session fingerprint, so nothing re-emits. The monitor stops: no further
  // verify, no verdict, no push.
  await expectNoOB(ob, 150, 'a re-emitted OBSuperseded');
  const evs = await eventsOf(m, EvSessionSuperseded);
  assert.equal(evs.length, 1, `session_superseded events: ${evs.length}, want exactly 1`);
  assert.ok(bodyText(evs[0]!).includes('ab12cd34ef56aa00'), `event must carry the current fingerprint: ${bodyText(evs[0]!)}`);
  assert.ok(!bodyText(evs[0]!).includes('sess_secret_1'), `event must NEVER carry the session secret: ${bodyText(evs[0]!)}`);
  assert.equal(verifier.calls, 1, `verify calls after supersession: ${verifier.calls}, want 1 (a superseded monitor stops)`);
  await soon(SEC, 'the monitor stopped', async () => (await eventsOf(m, EvJobStopped)).length === 1);
  m.link.fact({ kind: 'step_started', step: 's', spawnN: 1, harness: '', startedAt: new Date(), thresholds: { silenceMs: 10 } });
  await expectNoVerdict(m, 100, 'a superseded monitor judges nothing');
  rawWrite(m, 9, 's');
  m.link.fact({ kind: 'exec_committed', version: 9, step: 's' });
  await sleep(100);
  const n = (await eventsOf(m, EvPublished)).length;
  assert.equal(n, 0, `a superseded monitor pushed ${n} times into the capsule the runtime quarantines`);
});

// TestRevalidateMatchIsQuiet: matches=true → no OB message, no event, and the cadence keeps ticking (verify calls
// accumulate).
test('TestRevalidateMatchIsQuiet', T, async (t) => {
  const verifier = new FakeVerifier(async (wi) => verifyResp({ work_item_id: wi, matches: true, status: 'running' }));
  const { m, ob } = await newSessionTestMonitor(t, 'sess_secret_2', verifier, 20);

  await expectNoOB(ob, 150, 'any OB message on a matching verify');
  const n = (await eventsOf(m, EvSessionSuperseded)).length;
  assert.equal(n, 0, `no session_superseded event may land on a match: ${n}`);
  assert.notEqual(verifier.calls, 0, 'the revalidation never ran');
  // The live derivation keeps being observed: its commit boundaries are still published.
  await writePendingQuestion(m, 'q_m', 'ok?', 'code');
});

// TestRevalidateTransportErrorNeverActs: a verify that fails on the network is LOG-ONLY — no OB message, no
// supersession — and the monitor retries on a later tick (bounded by the error backoff, never the raw poll cadence).
test('TestRevalidateTransportErrorNeverActs', T, async (t) => {
  const verifier = new FakeVerifier(async () => {
    throw new Error('connection refused');
  });
  const { m, ob } = await newSessionTestMonitor(t, 'sess_secret_3', verifier, 30);

  await expectNoOB(ob, 150, 'any OB message on a transport error');
  const sup = (await eventsOf(m, EvSessionSuperseded)).length;
  assert.equal(sup, 0, `a transport error must never supersede: ${sup} events`);
  // The failure itself is visible (one event per attempt).
  assert.notEqual((await eventsOf(m, EvSessionVerifyFailed)).length, 0, 'the transport failure must be logged as session_verify_failed');
  // The retry fires (calls grow past 1 within the backoff bound — the shrunk cadence caps the error backoff at the
  // cadence).
  await soon(2 * SEC, 'the verify was never retried', () => verifier.calls >= 2);
  // The monitor still behaves normally: its commit boundaries are still published.
  await writePendingQuestion(m, 'q_t', 'ok?', 'code');
});

// TestRevalidateDisabledWithoutVerifier: no verifier bound (the default until the merge wires the shared aihub
// client) → the tick simply skips the whole mechanism, session id or not.
test('TestRevalidateDisabledWithoutVerifier', T, async (t) => {
  const { ob } = await newSessionTestMonitor(t, 'sess_secret_4', null, 20);
  await expectNoOB(ob, 150, 'any OB message without a verifier');
});

// TestRevalidateSkipsWithoutSessionID: a legacy attachment that carried no session id has nothing to verify — the
// verifier is never called.
test('TestRevalidateSkipsWithoutSessionID', T, async (t) => {
  const verifier = new FakeVerifier(async (wi) => verifyResp({ work_item_id: wi, matches: false }));
  // A monitor whose attachment carried no session_id (legacy message).
  const h = new FakeHandle('att_ns');
  const { ob } = await newTestMonitor(t, h, (c) => {
    c.revalidateMs = 20;
    c.verify = verifier;
  });
  await expectNoOB(ob, 150, 'OBSuperseded for a session-less attachment');
  assert.equal(verifier.calls, 0, `a session-less attachment must not be verified: ${verifier.calls} calls`);
});

// TestRefusedPushRevalidatesAtOnce: a boundary push the git face refuses for its credential re-runs the session
// check at the next tick instead of waiting out the revalidation interval, so a work item another session took over
// stops at once (OBSuperseded).
test('TestRefusedPushRevalidatesAtOnce', T, async (t) => {
  let ours = true;
  const verifier = new FakeVerifier(async (wi) =>
    verifyResp({ work_item_id: wi, matches: ours, status: 'running', current_fingerprint: 'ab12cd34ef56aa00' }),
  );
  const h = new FakeHandle('att_s');
  const { m, ob } = await newTestMonitor(t, h, (c) => {
    c.revalidateMs = HOUR;
    c.verify = verifier;
    c.push = async () => pushed('', false, new Error("git push: exit status 128: fatal: Authentication failed for 'https://hub/git/wi_test.git/'"));
  });
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 1, session_id: 'sess_secret_r' }, handle: h });
  await soon(2 * SEC, 'the first revalidation', () => verifier.calls === 1);
  ours = false; // taken over at the hub; the next check is an hour away
  await expectNoOB(ob, 100, 'an OB message before any push');
  writeExec(m, 3, 'code');
  const msg = await waitOB(ob, 'OBSuperseded after the refused push');
  assert.equal(msg.kind, OBSuperseded, `OB message: ${JSON.stringify(msg)}`);
});

// TS: the harness's own end. node:test runs t.after hooks in registration order, so the monitor's temp directory (made
// first) went while its loop still ran, and a late event append landing mid-removal failed the test with ENOTEMPTY
// (TestRefusedPushRevalidatesAtOnce, G8 2026-12-05). The directory goes only after the loop stopped and the log closed.
test('a test monitor stops and closes its log before its directory goes', T, async () => {
  const hooks: (() => void | Promise<void>)[] = [];
  const { m, log, dir } = await newTestMonitor({ after: (fn) => void hooks.push(fn) }, new FakeHandle('att_end'));
  const seen: string[] = [];
  const stop = m.requestStop.bind(m);
  m.requestStop = () => {
    seen.push(`stop, directory ${existsSync(dir)}`);
    stop();
  };
  const close = log.close.bind(log);
  log.close = () => {
    seen.push(`close, directory ${existsSync(dir)}`);
    close();
  };
  for (const hook of hooks) await hook(); // in node:test's order
  assert.deepEqual(seen, ['stop, directory true', 'close, directory true']);
  assert.equal(existsSync(dir), false, 'the directory outlived the test');
});
