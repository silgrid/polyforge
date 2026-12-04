// xval.test.ts — gate G4 for the submit queue and the daemon-state file (polyforge#286 dev.29 E4): the TS port against
// the dev.28 Go daemon's own queue code, frozen. conformance/tables/e4-queue-xval-vectors.json holds what the Go side
// (conformance/go/e4xval: the daemon's jobQueue, persistQueue, loadPersistedQueue, replaySubmitQueue and state-file
// code behind an export overlay, TZ=Asia/Shanghai, so +08:00 stamps with nanoseconds) wrote and answered at the
// table's frozen_from commit; the tool is deleted with the Go pf (polyforge#286 dev.29 GS). Go-written files are read
// and rewritten by TS to Go's bytes; for the TS-written direction the table keeps the bytes TS wrote at freeze time
// and Go's reading of them: TS must still write those bytes (its own clock stamps aside) and read them as Go did.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JobQueue,
  ModeCtl,
  OriginAuto,
  daemonStateFile,
  loadDaemonState,
  loadPersistedQueue,
  originIdentity,
  persistDaemonState,
  persistQueue,
  queuePath,
  replaySubmitQueue,
  type ModesCell,
  type QEntry,
} from '@polyforge/pf-station/resources';

const T = { timeout: 120_000 };
const TABLE = fileURLToPath(new URL('../../../../conformance/tables/e4-queue-xval-vectors.json', import.meta.url));

type GoEntry = { work_item_id: string; priority?: string; enqueued_at: string; models?: string[]; submitted_at: string; origin: { kind: string; owner?: string } };
type GoResult = { op: string; err?: string; entries?: GoEntry[]; entry?: GoEntry; auto: boolean; outputs?: string[] };
interface Vectors {
  go_writes: {
    answers: GoResult[];
    file: string;
    replays: { auto: boolean; answers: GoResult[]; file: string; take_answers: GoResult[] }[];
  };
  ts_writes: { file: string; load_answers: GoResult[]; replay_answers: GoResult[]; replay_file: string };
  purge: { file: string; purge_answers: GoResult[]; purge_file: string };
  corrupt: { file: string; rewritten: string; corrupt_kept: string | null };
  state: { file: string; ts_file: string; loads: { file: string; answers: GoResult[] }[] };
  origin_identity: { input: string; go: string }[];
}
const V = JSON.parse(readFileSync(TABLE, 'utf8')) as Vectors;

const scratch = mkdtempSync(join(tmpdir(), 'e4-xval-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

/** A TS entry as Go's qEntry JSON names it (the backoff is not part of the shape). */
function goShape(e: QEntry): GoEntry {
  return {
    work_item_id: e.workItemID,
    ...(e.priority !== '' ? { priority: e.priority } : {}),
    enqueued_at: e.enqueuedAt,
    ...(e.models !== null && e.models.length > 0 ? { models: e.models } : {}),
    submitted_at: e.submittedAt,
    origin: { kind: e.origin.kind, ...(e.origin.owner ? { owner: e.origin.owner } : {}) },
  };
}

function dataDir(): string {
  return mkdtempSync(join(scratch, 'data-'));
}

/** A data dir holding a queue file of the given bytes. */
function withQueue(bytes: string): string {
  const d = dataDir();
  writeFileSync(queuePath(d), bytes);
  return d;
}

function cell(dir: string, auto: boolean): ModesCell {
  const q = new JobQueue(64, () => new Set());
  q.persist = (es) => persistQueue(dir, es);
  const modes = new ModeCtl();
  modes.setAuto(auto);
  return { dataDir: dir, modes, q, rt: { info: () => null }, obs: null, log: () => {} };
}

function takeAll(q: JobQueue): string[] {
  const out: string[] = [];
  for (let e = q.take(); e !== null; e = q.take()) out.push(e.workItemID);
  return out;
}

const takes = (rs: GoResult[]) => rs.filter((r) => r.op === 'take' && r.entry).map((r) => r.entry!.work_item_id);

test('G4 Go writes → TS reads: entries, take order, and the replay rewrite byte for byte (auto on and off)', T, async () => {
  const ans = V.go_writes.answers;
  assert.equal(ans[5]!.entry!.work_item_id, 'wi_auto2');
  const goView = ans[6]!.entries!;
  assert.match(goView[0]!.enqueued_at, /\.\d+\+08:00$/);
  const goDir = withQueue(V.go_writes.file);
  const tsView = await loadPersistedQueue({ dataDir: goDir });
  assert.deepEqual(tsView.map(goShape), goView);
  assert.deepEqual(V.go_writes.replays.map((r) => r.auto), [true, false]);
  for (const r of V.go_writes.replays) {
    const goReplay = r.answers.at(-1)!.entries ?? [];
    const c = cell(withQueue(V.go_writes.file), r.auto);
    await replaySubmitQueue(c);
    assert.equal(readFileSync(queuePath(c.dataDir), 'utf8'), r.file, `replay rewrite (auto ${r.auto})`);
    const order = takeAll(c.q);
    assert.deepEqual([...order].sort(), goReplay.map((e) => e.work_item_id).sort());
    // the take order Go's queue answered over the same file
    assert.deepEqual(order, takes(r.take_answers), `take order (auto ${r.auto})`);
  }
});

/** The TS clock's stamps (RFC 3339 in UTC, Go's trailing-zero trim) — the one part of a TS-written queue a rerun changes. */
const tsStamps = (s: string) => s.replace(/"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z"/g, '"<now>"');

test('G4 TS writes → Go reads: TS still writes the bytes Go read; Go\'s view, replay rewrite and take order hold', T, async () => {
  const dir = dataDir();
  const c = cell(dir, true);
  await c.q.enqueue({ workItemID: 'wi_t1', priority: 'low', origin: { kind: 'chat' } });
  await c.q.enqueue({ workItemID: 'wi_t2', models: ['x/y'], origin: { kind: 'chat', owner: 'usr_9' } });
  await c.q.enqueue({ workItemID: 'wi_t3', priority: 'urgent', origin: { kind: OriginAuto } });
  await c.q.enqueue({ workItemID: 'wi_t4', priority: 'high', origin: { kind: 'chat' }, enqueuedAt: '2026-12-04T19:00:00.123456789+08:00' });
  assert.equal(c.q.take()?.workItemID, 'wi_t3');
  await c.q.settle('wi_t3');
  assert.equal(c.q.take()?.workItemID, 'wi_t4'); // in flight: stays in the file
  const written = readFileSync(queuePath(dir), 'utf8');
  assert.notEqual(tsStamps(written), written, 'the TS clock stamped the new entries');
  assert.equal(tsStamps(written), tsStamps(V.ts_writes.file), 'the bytes TS writes are the bytes Go read');
  // Go's reading of the TS-written file, and TS's reading of the same bytes
  const goView = V.ts_writes.load_answers[0]!.entries!;
  assert.deepEqual(goView, (await loadPersistedQueue({ dataDir: withQueue(V.ts_writes.file) })).map(goShape));
  assert.deepEqual(goView.map((e) => e.work_item_id), ['wi_t1', 'wi_t2', 'wi_t4']);
  assert.equal(goView[2]!.enqueued_at, '2026-12-04T19:00:00.123456789+08:00');
  // Go's replay rewrote the TS file to the bytes TS's replay writes
  const tc = cell(withQueue(V.ts_writes.file), true);
  await replaySubmitQueue(tc);
  assert.equal(readFileSync(queuePath(tc.dataDir), 'utf8'), V.ts_writes.replay_file);
  assert.deepEqual(takeAll(tc.q), takes(V.ts_writes.replay_answers));
});

test('G4 the auto-off purge writes the bytes Go writes', T, async () => {
  const goPurged = V.purge.purge_answers[2]!.entries!.map((e) => e.work_item_id);
  const c = cell(withQueue(V.purge.file), true);
  await replaySubmitQueue(c);
  const dropped = await c.q.purgeOrigin(OriginAuto);
  assert.deepEqual(dropped.map((e) => e.workItemID), goPurged);
  assert.equal(readFileSync(queuePath(c.dataDir), 'utf8'), V.purge.purge_file);
});

test('G4 an unparsable queue file: both set it aside as .corrupt and rewrite the same empty queue', T, async () => {
  const b = withQueue(V.corrupt.file);
  await replaySubmitQueue(cell(b, false));
  assert.equal(V.corrupt.corrupt_kept, V.corrupt.file, 'Go set the unparsable file aside as .corrupt');
  assert.equal(readFileSync(queuePath(b) + '.corrupt', 'utf8'), V.corrupt.file);
  assert.ok(existsSync(queuePath(b) + '.corrupt'));
  assert.equal(readFileSync(queuePath(b), 'utf8'), V.corrupt.rewritten);
});

test('G4 daemon-state.json: the same bytes both ways, and each reads the other', T, async () => {
  const b = dataDir();
  const m = new ModeCtl();
  m.setAuto(true);
  await persistDaemonState({ dataDir: b, modes: m });
  const written = readFileSync(join(b, daemonStateFile), 'utf8');
  assert.equal(written, V.state.file, 'TS writes the bytes Go writes');
  assert.equal(written, V.state.ts_file, 'TS writes the bytes Go read back');
  const back = new ModeCtl();
  const a = dataDir();
  writeFileSync(join(a, daemonStateFile), V.state.file);
  await loadDaemonState({ dataDir: a, modes: back });
  assert.equal(back.auto(), true);
  const [ts, cap, broken] = V.state.loads;
  assert.equal(ts!.file, V.state.ts_file);
  assert.equal(ts!.answers[0]!.auto, true);
  // a file with a key the state never had (the cap) loads in both; a broken one refuses in both
  assert.equal(cap!.file, '{"version":1,"auto":true,"max_concurrent_jobs":3}');
  assert.deepEqual(cap!.answers[0], { op: 'load_state', auto: true });
  const capped = new ModeCtl();
  const c = dataDir();
  writeFileSync(join(c, daemonStateFile), cap!.file);
  await loadDaemonState({ dataDir: c, modes: capped });
  assert.equal(capped.auto(), true);
  assert.equal(broken!.file, '{"auto":"yes"}');
  assert.match(broken!.answers[0]!.err ?? '', /^daemon: daemon-state\.json unparsable: /);
  writeFileSync(join(b, daemonStateFile), broken!.file);
  await assert.rejects(loadDaemonState({ dataDir: b, modes: new ModeCtl() }), /^WrappedError: daemon: daemon-state\.json unparsable: /);
});

test('G4 originIdentity answers what Go\'s answers', T, () => {
  assert.equal(V.origin_identity.length, 22);
  assert.deepEqual(V.origin_identity.map((v) => originIdentity(v.input)), V.origin_identity.map((v) => v.go));
});
