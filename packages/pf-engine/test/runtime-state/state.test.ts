// state.test.ts — runtime-state.json (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/state.go, runtime.go persist): TS reads what
// Go writes and writes it back byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, marshal } from '@polyforge/pf-core/contract';
import {
  StateClaiming, StateDone, StateEndPending, StatePaused, StateRecovering, StateRunning, StateSealing,
  jobFromRecord, jobRecord, loadState, newRuntimeCore, persist, persistLog, persistSeams, record, transition,
  type JobCore,
} from '../../src/runtime/state/index.ts';
import { goRun, goSkip } from './goxval.ts';
import { seedText } from './fixtures.ts';
import { fakeHub } from './hub.ts';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'd1a-state-'));
}

test('a Go-written runtime-state.json with a paused record is read and written back byte for byte', { timeout: 120_000, skip: goSkip || false }, async () => {
  const goDir = tmp();
  writeFileSync(join(goDir, 'runtime-state.json'), seedText(['paused']));
  const ans = goRun({ op: 'restart', data_dir: goDir });
  assert.equal(ans['persist_err'], '');
  const goBytes = readFileSync(join(goDir, 'runtime-state.json'));

  const st = await loadState(join(goDir, 'runtime-state.json'));
  assert.equal(st.jobs?.length, 1);
  const j = jobFromRecord(st.jobs![0]!);
  assert.equal(j.state, 'paused');
  assert.equal(j.cleanPause, true);
  assert.equal(j.origin?.owner, 'Ann <ann&co>');
  assert.equal(marshal(jobRecord, record(j)), marshal(jobRecord, st.jobs![0]!));

  const tsDir = tmp();
  const r = newRuntimeCore({ dataDir: tsDir }, fakeHub());
  r.jobs.set(j.wi, j);
  await persist(r);
  const tsBytes = readFileSync(join(tsDir, 'runtime-state.json'));
  assert.equal(tsBytes.toString('utf8'), goBytes.toString('utf8'));
  assert.equal(statSync(join(tsDir, 'runtime-state.json')).mode & 0o777, 0o600);
});

// ---------------------------------------------------------------------------
// The Go tests of state.go / persist, ported by name.

const S = { timeout: 30_000 };

function bare(wi: string, state: string): JobCore {
  const j = jobFromRecord({ work_item_id: wi, state } as never);
  return j;
}

test('TestStateMachineLegalEdges', S, () => {
  const walk = (path: string[]) => {
    const j = bare('wi_sm1', path[0]!);
    for (const to of path.slice(1)) transition(j, to);
    return j.state;
  };
  assert.equal(walk([StateRunning, StateSealing, StateDone]), StateDone);
  assert.equal(walk([StateRunning, StateRecovering, StateRunning]), StateRunning);
  assert.equal(walk([StateRunning, StateRecovering, StateDone]), StateDone);
  assert.equal(walk([StateRunning, StatePaused, StateRunning, StatePaused, StateDone]), StateDone);
  // the edges the Go table carries beyond these walks
  assert.equal(walk([StateRunning, StateRecovering, StateSealing]), StateSealing);
  assert.equal(walk([StateRunning, StateRecovering, StateEndPending, StateDone]), StateDone);
  assert.equal(walk([StateClaiming, StateRunning]), StateRunning);
});

test('TestStateMachineIllegalEdges', S, () => {
  const cases: Array<[string, string]> = [
    [StateRunning, StateRunning], [StateRunning, StateDone], [StateSealing, StateRunning], [StateSealing, StateSealing],
    [StateSealing, StateRecovering], [StateSealing, StatePaused], [StateRecovering, StateRecovering], [StatePaused, StateSealing],
    [StatePaused, StateRecovering], [StatePaused, StatePaused], [StateDone, StateRunning], [StateDone, StateSealing],
    [StateDone, StateRecovering], [StateDone, StatePaused], [StateDone, StateDone],
  ];
  for (const [from, to] of cases) {
    const j = bare('wi_sm2', from);
    assert.throws(() => transition(j, to), { message: `runtime: wi_sm2: illegal transition ${from} → ${to}` });
    assert.equal(j.state, from);
  }
});

test('TestPersistedFlagsAbsentInOldRecordsLoadFalse', S, () => {
  const rec = decode(jobRecord, '{"work_item_id":"wi_old","session_id":"s","state":"end_pending"}')!;
  const j = jobFromRecord(rec);
  assert.equal(j.endPushGaveUp, false);
  j.endPushGaveUp = true;
  assert.equal(jobFromRecord(record(j)).endPushGaveUp, true);
});

test('TestPersistOlderSnapshotNeverLandsLast', S, async () => {
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  let release!: () => void;
  const released = new Promise<void>((res) => (release = res));
  let snapped!: () => void;
  const isSnapped = new Promise<void>((res) => (snapped = res));
  persistSeams.snapped = async (gen) => {
    if (gen === 1) {
      snapped();
      await released;
    }
  };
  try {
    r.jobs.set('wi_po_a', bare('wi_po_a', StateRunning));
    const older = persist(r);
    await isSnapped;
    r.jobs.set('wi_po_b', bare('wi_po_b', StateRunning));
    await persist(r);
    release();
    await older;
    const ids = (await loadState(r.statePath)).jobs!.map((x) => x!.work_item_id).sort();
    assert.deepEqual(ids, ['wi_po_a', 'wi_po_b']);
  } finally {
    persistSeams.snapped = null;
  }
});

test('TestPersistConcurrentCallersEndOnNewestSnapshot', S, async () => {
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const orig = persistSeams.writeState;
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % 3);
  persistSeams.writeState = async (path, data, perm) => {
    await new Promise((res) => setTimeout(res, rnd()));
    return orig(path, data, perm);
  };
  try {
    const n = 40;
    await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const wi = `wi_po_${String(i).padStart(2, '0')}`;
        await new Promise((res) => setTimeout(res, rnd()));
        r.jobs.set(wi, bare(wi, StateRunning));
        await persist(r);
        const st = await loadState(r.statePath);
        assert.ok(st.jobs!.some((x) => x!.work_item_id === wi), `persist of ${wi} returned before a snapshot carrying it landed`);
      }),
    );
    assert.equal((await loadState(r.statePath)).jobs!.length, n);
  } finally {
    persistSeams.writeState = orig;
  }
});

test('persist writes runtime-state.json 0600 and never writes a CLAIMING placeholder; the secret stays in it', S, async () => {
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const run = bare('wi_s', StateRunning);
  run.sessionID = 'f'.repeat(64);
  r.jobs.set('wi_s', run);
  r.jobs.set('wi_c', bare('wi_c', StateClaiming));
  await persist(r);
  const text = readFileSync(r.statePath, 'utf8');
  assert.equal(statSync(r.statePath).mode & 0o777, 0o600);
  assert.ok(text.includes('"session_id": "' + 'f'.repeat(64) + '"'));
  assert.ok(!text.includes('wi_c'));
  assert.ok(text.endsWith('}') && !text.endsWith('\n'));
});

test('a failed write is the outcome every caller of that snapshot sees; persistLog reports it on stderr only', S, async () => {
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const orig = persistSeams.writeState;
  persistSeams.writeState = async () => {
    throw new Error('disk full');
  };
  try {
    r.jobs.set('wi_f', bare('wi_f', StateRunning));
    await assert.rejects(persist(r), /disk full/);
    assert.equal(await persistLog(r, 'wi_f'), false);
  } finally {
    persistSeams.writeState = orig;
  }
  assert.equal(await persistLog(r, 'wi_f'), true);
});

test('the session secret reaches runtime-state.json (0600) only: no event body, no stderr line, no capsule file', S, async () => {
  const secret = 'c0ffee'.repeat(10) + 'beef';
  const events: string[] = [];
  const dataDir = tmp();
  const r = newRuntimeCore({ dataDir, eventTap: (wi, kind, body) => events.push(JSON.stringify([wi, kind, body])) }, fakeHub());
  const cap = tmp();
  const j = jobFromRecord({ work_item_id: 'wi_sec', session_id: secret, state: StateRunning, capsule_dir: cap } as never);
  r.jobs.set(j.wi, j);
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (stderr.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await persist(r);
    const { applyStepOverrideTurn, writeMemoryPolicy } = await import('../../src/runtime/state/index.ts');
    await applyStepOverrideTurn(r, j.wi, { step: 'fix', operator: 'o', models: ['pi:m'] }, null, async () => ({ sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: new Error('refused') }));
    await writeMemoryPolicy(r, j);
    const orig = persistSeams.writeState;
    persistSeams.writeState = async () => {
      throw new Error('disk full');
    };
    try {
      await persistLog(r, j.wi);
    } finally {
      persistSeams.writeState = orig;
    }
  } finally {
    process.stderr.write = write;
  }
  assert.ok(readFileSync(r.statePath, 'utf8').includes(secret));
  assert.equal(statSync(r.statePath).mode & 0o777, 0o600);
  assert.ok(events.length > 0 && stderr.length > 0);
  for (const line of [...events, ...stderr]) assert.ok(!line.includes(secret), line);
  const { readdirSync } = await import('node:fs');
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
  for (const f of files(cap)) assert.ok(!readFileSync(f, 'utf8').includes(secret), f);
  for (const f of files(dataDir)) if (f !== r.statePath) assert.ok(!readFileSync(f, 'utf8').includes(secret), f);
});
