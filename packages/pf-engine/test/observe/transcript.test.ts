// transcript.test.ts — Go: internal/polyforge/observe/transcript_test.go (polyforge#286 dev.29 D3d): the F3
// commit-boundary transcript-sync regressions (real files on disk): the live harness transcript is copied onto the
// capsule's declared session path BEFORE the commit/push at every execution.json step boundary, a source that cannot
// be located is the once-per-attempt typed advisory (transcript_missing) and never blocks the push, and a resumed
// derivation that already writes into the capsule is not re-copied. The per-derivation transcript facts ride
// RTRecovered attachments — the production adoption path — so these tests exercise the monitor exactly as the daemon
// drives it.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copyReadonly } from '../../src/sessionjsonl/index.ts';
import { EvPublished, EvTranscriptMissing } from '../../src/observe/events.ts';
import { RTRecovered, type Monitor, type PushFunc } from '../../src/observe/monitor.ts';
import { FakeHandle, HOUR, MIN, SEC, T, eventsOf, expectNoOB, newTestMonitor, pushed, soon, tempDir, writeExec } from './fake.ts';

/** Go: liveFixture — one real live transcript (a harness-store-shaped .jsonl) plus the declared capsule session path. */
interface LiveFixture {
  capsuleDir: string;
  dst: string;
  src: string;
  body: string;
}

function newLiveFixture(capsuleDir: string, liveDir: string): LiveFixture {
  const f: LiveFixture = {
    capsuleDir,
    dst: join(capsuleDir, 'session', 'session-ra_wi_test.jsonl'),
    src: join(liveDir, '2026-09-30T01-02-03-000Z_sess.jsonl'),
    body: '{"type":"session","id":"s1"}\n{"type":"message_end"}\n',
  };
  mkdirSync(dirname(f.src), { recursive: true });
  writeFileSync(f.src, f.body);
  return f;
}

/** The test's own capsule dir with its runtime-state (Go: the per-test t.TempDir()/capsule). */
function testCapsule(t: TestContext): { dir: string; capsuleDir: string } {
  const dir = tempDir(t);
  const capsuleDir = join(dir, 'capsule');
  mkdirSync(join(capsuleDir, 'runtime-state'), { recursive: true });
  return { dir, capsuleDir };
}

/** Reads p ("" when it cannot be read; Go: raw, _ := os.ReadFile(p)). */
function read(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Go: stepStarted — announces one dispatch through the production path (the driver's step_started fact naming the
 * dispatch's own transcript) and waits until the monitor adopted it.
 */
async function stepStarted(m: Monitor, spawn: number, step: string, dst: string, resumed: boolean): Promise<void> {
  m.link.fact({
    kind: 'step_started',
    step,
    spawnN: spawn,
    model: 'm',
    harness: 'pi',
    transcriptPath: dst,
    resumed,
    startedAt: new Date(Date.now() - MIN),
    thresholds: {},
  });
  await soon(2 * SEC, 'dispatch adopted', async () => (await m.activity()).step === step);
}

/**
 * Go: pushOnceRecorded — a PushFunc that records whether the capsule's declared session path existed (with the live
 * bytes) AT PUSH TIME — the ordering pin: the copy must precede the commit.
 */
function pushOnceRecorded(f: LiveFixture, sawCopy: { v: boolean }): PushFunc {
  return async () => {
    if (read(f.dst) === f.body) sawCopy.v = true;
    return pushed('sha_sync');
  };
}

test('TestStepBoundarySyncsTranscriptBeforePush', T, async (t) => {
  const { dir, capsuleDir } = testCapsule(t);
  const f = newLiveFixture(capsuleDir, join(dir, 'pi-sessions'));

  const sawCopy = { v: false };
  const h = new FakeHandle('ra_wi_test');
  const { m, ob } = await newTestMonitor(t, h, (c) => {
    c.push = pushOnceRecorded(f, sawCopy);
    c.locateLive = async () => f.src;
  });
  await stepStarted(m, 1, 'code', f.dst, false);

  // one execution.json step-boundary write: the version bump schedules the async commit pipeline (sync → push →
  // published).
  writeExec(m, 1, 'code');

  // Wait on the published event, never on sawCopy: sawCopy is set INSIDE the push, while published is appended by
  // the monitor loop only after the push returned and onPushResult received its result. published happens-after the
  // one push, so sawCopy is final once it is visible.
  await soon(5 * SEC, 'the push must have published', async () => (await eventsOf(m, EvPublished)).length > 0);
  assert.ok(sawCopy.v, 'the step-boundary push ran before the transcript copy landed');
  // the capsule copy is byte-identical to the live source, and the source was never modified.
  assert.equal(read(f.dst), f.body, 'capsule session copy wrong');
  assert.equal(read(f.src), f.body, 'the live source must be untouched by the sync');
  await expectNoOB(ob, 100, 'no recovery may fire for a healthy transcript sync');
});

// Each step's transcript is synced to its OWN capsule file: a later step's live transcript never lands on an earlier
// step's path, and after a recovery nothing is synced until the successor's step_started names the dispatch's
// transcript.
test('TestEachStepSyncsToItsOwnTranscript', T, async (t) => {
  const { dir, capsuleDir } = testCapsule(t);
  const live = join(dir, 'pi-sessions');
  mkdirSync(live, { recursive: true });
  const src1 = join(live, 'one.jsonl');
  const src2 = join(live, 'two.jsonl');
  const dst1 = join(capsuleDir, 'session', 'session-ra_wi_test.jsonl');
  const dst2 = join(capsuleDir, 'session', 'session-ra_wi_test#1.jsonl');
  const write = (p: string, body: string): void => writeFileSync(p, body);
  write(src1, 'step one\n');
  write(src2, 'step two\n');

  const h = new FakeHandle('ra_wi_test');
  let pushes = 0;
  let current = src1; // the live file the "harness" currently writes
  const { m } = await newTestMonitor(t, h, (c) => {
    c.locateLive = async () => current;
    c.push = async () => {
      pushes++;
      return pushed('sha_steps');
    };
  });
  const pushedAfter = (what: string, n: number): Promise<void> => soon(5 * SEC, what, () => pushes >= n);

  await stepStarted(m, 1, 'one', dst1, false);
  writeExec(m, 1, 'one');
  await pushedAfter('step one push', 1);
  assert.equal(read(dst1), 'step one\n', 'step one transcript');

  current = src2;
  await stepStarted(m, 2, 'two', dst2, false);
  writeExec(m, 2, 'two');
  await pushedAfter('step two push', 2);
  assert.equal(read(dst2), 'step two\n', 'step two transcript');
  assert.equal(read(dst1), 'step one\n', "step one's transcript was overwritten by step two");

  // a recovery drops the dead dispatch: later commits sync nothing until the successor's own step_started.
  write(src2, 'step two, later\n');
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 2 }, handle: h });
  await soon(2 * SEC, 'recovery adopted', () => m.currentSpawn() === 2);
  writeExec(m, 3, 'two');
  await pushedAfter('post-recovery push', 3);
  assert.equal(read(dst2), 'step two\n', "a commit between a recovery and the next step_started synced onto the dead dispatch's file");
  assert.equal(read(dst1), 'step one\n', "step one's transcript changed across the recovery");
});

test('TestTranscriptMissingWarnsOnceAndPushProceeds', T, async (t) => {
  const { capsuleDir } = testCapsule(t);
  // no live file anywhere and no runtime-recorded path: the locator (wired like the daemon wires it, to a scratch
  // root holding nothing) answers "" — the typed advisory path.
  const h = new FakeHandle('ra_wi_test');
  let wasPushed = false;
  let located = 0;
  const { m } = await newTestMonitor(t, h, (c) => {
    c.locateLive = async () => {
      located++;
      return '';
    };
    c.push = async () => {
      wasPushed = true;
      return pushed('sha_nomiss');
    };
  });
  await stepStarted(m, 1, 'code', join(capsuleDir, 'session', 'session-ra_wi_test.jsonl'), false);

  // two step boundaries: the warning fires ONCE, both pushes proceed.
  writeExec(m, 1, 'code');
  await soon(5 * SEC, 'first push never ran', () => wasPushed);
  await soon(5 * SEC, 'the transcript_missing advisory never fired', async () => (await eventsOf(m, EvTranscriptMissing)).length === 1);
  wasPushed = false;
  writeExec(m, 2, 'review');
  await soon(5 * SEC, 'second push never ran', () => wasPushed);
  const n = (await eventsOf(m, EvTranscriptMissing)).length;
  assert.equal(n, 1, `transcript_missing fired ${n} times, want exactly once per attempt`);
  assert.notEqual(located, 0, 'the on-demand locator must have been consulted');
  assert.ok(!existsSync(join(capsuleDir, 'session', 'session-ra_wi_test.jsonl')), 'no source means no capsule copy — nothing to fabricate');
});

test('TestResumedDerivationWritingInCapsuleIsNotReCopied', T, async (t) => {
  const { dir, capsuleDir } = testCapsule(t);
  const f = newLiveFixture(capsuleDir, join(dir, 'pi-sessions'));
  // a RESUMED derivation continues the capsule copy itself: src === dst, and the copy already exists (it is the very
  // file the resume came from).
  mkdirSync(dirname(f.dst), { recursive: true });
  writeFileSync(f.dst, f.body);
  const h = new FakeHandle('ra_wi_test');
  let wasPushed = false;
  const { m } = await newTestMonitor(t, h, (c) => {
    c.push = async () => {
      wasPushed = true;
      return pushed('sha_resume');
    };
  });
  await stepStarted(m, 1, 'code', f.dst, true); // the resume source IS the capsule copy

  // stamp a distinct mtime; a needless self-copy would rewrite it.
  // TS: a whole-second instant — Node's utimes takes float seconds, so a sub-second stamp may not read back exactly.
  const before = new Date(Math.floor((Date.now() - HOUR) / SEC) * SEC);
  utimesSync(f.dst, before, before);
  writeExec(m, 1, 'code');
  await soon(5 * SEC, 'push never ran', () => wasPushed);
  const st = statSync(f.dst);
  assert.equal(st.mtimeMs, before.getTime(), 'a resumed derivation writing into the capsule must not be re-copied over itself');
});

// The sync face's source read goes through the ONE session-jsonl parser (wi_LMSxPTQTtz5x step sync_face_tail):
// copyReadonly reads the live harness transcript via the sessionjsonl package's whole-file tail extraction, so the
// session-jsonl storage format has exactly one parsing source in the repo. These regressions pin the two faces of
// that route: byte-identical copies (torn trailing line, blank and malformed lines preserved verbatim) and the typed
// failure posture (a source that cannot be read never leaves a destination behind).

// TestSyncTranscriptCopyByteIdentical pins the byte-identity regression.
test('TestSyncTranscriptCopyByteIdentical', T, async (t) => {
  const dir = tempDir(t);
  const src = join(dir, 'live.jsonl');
  const dst = join(dir, 'capsule', 'session', 'session-ra_wi_x.jsonl');
  const body =
    '{"type":"session","id":"s1"}\n' +
    '\n' + // blank line: preserved verbatim
    'not json at all\n' + // malformed line: preserved verbatim
    '{"type":"message_end"}\n' +
    '{"type":"spe'; // torn trailing line: preserved verbatim
  writeFileSync(src, body);
  await copyReadonly(src, dst);
  const got = readFileSync(dst, 'utf8');
  assert.equal(got, body, 'the synced transcript must be byte-identical to the source');
  // The copy is byte-verbatim (the shared parser faces were deleted with the audit's dead-code sweep; the
  // byte-identical assertion above is the pin). tmp+rename semantics: no temp residue next to the destination.
  for (const name of readdirSync(dirname(dst))) {
    assert.equal(name, 'session-ra_wi_x.jsonl', `unexpected residue next to the synced transcript: ${name}`);
  }
});

// TestSyncTranscriptCopyMissingSource keeps the typed failure posture.
test('TestSyncTranscriptCopyMissingSource', T, async (t) => {
  const dir = tempDir(t);
  const dst = join(dir, 'session', 'out.jsonl');
  await assert.rejects(copyReadonly(join(dir, 'absent.jsonl'), dst), 'copying a missing source must fail');
  assert.ok(!existsSync(dst), 'a failed copy must not leave a destination behind');
});

// The commit-boundary sync carries the step's subagent transcripts too — the monitor's subagent hook runs in the push
// task BEFORE the push, so they ride the commit of the boundary that synced the main transcript (the daemon binds the
// hook to the runtime's subagent-transcript sync).
test('TestStepBoundarySyncsSubagentsBeforePush', T, async (t) => {
  const { dir, capsuleDir } = testCapsule(t);
  const f = newLiveFixture(capsuleDir, join(dir, 'pi-sessions'));
  const marker = join(capsuleDir, 'session', 'session-ra_wi_test', 'subagents', 'agent-a.jsonl');
  let synced = false;
  let sawSubagents = false;
  let syncedFor: string | undefined;
  const h = new FakeHandle('ra_wi_test');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.locateLive = async () => f.src;
    c.syncSubagents = async (capDir) => {
      syncedFor = capDir;
      try {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, '{}\n');
      } catch {
        // Go: the marker write's error is ignored
      }
      synced = true;
    };
    c.push = async () => {
      if (existsSync(marker)) sawSubagents = true;
      return pushed('sha_sync');
    };
  });
  await stepStarted(m, 1, 'code', f.dst, false);
  writeExec(m, 1, 'code');
  await soon(5 * SEC, 'the push must have published', async () => (await eventsOf(m, EvPublished)).length > 0);
  assert.ok(synced && sawSubagents, `subagents synced=${synced}, present at push=${sawSubagents}: the subagent sync must precede the push`);
  assert.equal(syncedFor, m.wi.capsuleDir, "the subagent sync ran for the wrong capsule, want the WI's capsule");
});
