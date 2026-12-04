// g4.test.ts — gate G4 for the recovery lane (polyforge#286 dev.29 D1e): the station-start reconciliation across
// implementations. A TS station process is stopped dead (kill -9 or a crash point) in each persisted posture —
// running, recovering, sealing, paused, end_pending, a claim under way — and dev.28's Go runtime
// (conformance/go/d1astatexval, built GOWORK=off) reads what it left (TS writes → Go reads: Go's List answers the
// same records) and rewrites runtime-state.json with its own writer; for the claim under way the journal entry is
// Go's own (its claim answer lost). The next TS station then resumes from the Go-written files and carries every
// work item to its end exactly once (Go writes → TS continues).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadState, type jobRecord } from '@polyforge/pf-engine/runtime/state';
import { readHub, writeHub } from './testdata/filehub.ts';
import { alive, assertExactlyOnce, journalOf, records, setup, station, teardown, type Scene } from './stationrig.ts';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const goSkip = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0 ? false : 'go is not on PATH';

let bin = '';
function goTool(): string {
  if (bin !== '') return bin;
  const dir = mkdtempSync(join(tmpdir(), 'd1e-g4-bin-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'd1astatexval');
  const r = spawnSync('go', ['build', '-o', out, './conformance/go/d1astatexval'], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: 'off' },
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (r.status !== 0) throw new Error(`go build d1astatexval failed (${r.status}): ${r.stderr}`);
  bin = out;
  return bin;
}

function goRun(req: Record<string, unknown>): Record<string, any> {
  // the tool reads only its request: no HOME config, no socket (a scene-local HOME)
  const home = mkdtempSync(join(tmpdir(), 'd1e-g4-home-'));
  const r = spawnSync(goTool(), [], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env['PATH'] ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
  });
  rmSync(home, { recursive: true, force: true });
  if (r.status !== 0) throw new Error(`d1astatexval ${String(req['op'])} failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, any>;
}

const statePath = (sc: Scene): string => join(sc.dir, 'data', 'runtime-state.json');

/**
 * TS writes → Go reads: Go's Restart+List over the station's data dir answers the records the TS station left
 * (work item, state, session, spawn, capsule), and Go's Persist rewrites runtime-state.json — from here on the
 * file is Go's.
 */
async function goReadsAndRewrites(sc: Scene, edit?: (rec: jobRecord) => void): Promise<jobRecord[]> {
  if (edit) {
    const raw = JSON.parse(readFileSync(statePath(sc), 'utf8')) as { version: number; jobs: jobRecord[] };
    for (const rec of raw.jobs) edit(rec);
    writeFileSync(statePath(sc), JSON.stringify(raw));
  }
  const ts = ((await loadState(statePath(sc))).jobs ?? []).filter((x): x is jobRecord => x !== null);
  const before = readFileSync(statePath(sc), 'utf8');
  const out = goRun({ op: 'restart', data_dir: join(sc.dir, 'data') });
  assert.equal(out['persist_err'], '', 'Go rewrote runtime-state.json');
  const goJobs = (out['jobs'] as Array<Record<string, unknown>>).filter((v) => v['state'] !== 'claiming');
  assert.deepEqual(
    goJobs.map((v) => [v['work_item'], v['state'], v['session_id'], v['spawn_n'], v['capsule_dir'], v['stop_reason']]).sort(),
    ts.map((x) => [x.work_item_id, x.state, x.session_id, x.spawn_n, x.capsule_dir, x.stop_reason ?? '']).sort(),
    'Go reads the TS-written records as TS wrote them',
  );
  if (edit === undefined) assert.equal(readFileSync(statePath(sc), 'utf8'), before, 'Go\'s rewrite is byte-identical');
  return ((await loadState(statePath(sc))).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

/** A station killed while wi's first agent works (a RUNNING record). */
async function killedRunning(sc: Scene, wi: string): Promise<void> {
  const r = await station(sc, 'start', [wi], {
    hold: join(sc.dir, 'hold-never'),
    // the dispatch live under a durable RUNNING record (not inside the claim window: g3's K1 claim-window test)
    killWhen: async () =>
      (await records(sc)).some((x) => x.work_item_id === wi && x.state === 'running') &&
      (await journalOf(sc, wi)).some((e) => e.step === 's1' && alive(e.pid)),
  });
  assert.equal(r.signal, 'SIGKILL');
}

test('G4 running: a Go-rewritten RUNNING record resumes under TS to the end', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4run';
  const sc = await setup([wi]);
  try {
    await killedRunning(sc, wi);
    const recs = await goReadsAndRewrites(sc);
    assert.equal(recs[0]?.state, 'running');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G4 recovering: a Go-written RECOVERING record resumes under TS to the end', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4rec';
  const sc = await setup([wi]);
  try {
    await killedRunning(sc, wi);
    const recs = await goReadsAndRewrites(sc, (rec) => {
      rec.state = 'recovering'; // the posture a recovery cut by the crash persists
      rec.recover_fails = 1;
    });
    assert.equal(recs[0]?.state, 'recovering');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G4 sealing: a Go-rewritten SEALING record finishes its wrap under TS once', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4seal';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'seal.pushed' })).signal, 'SIGKILL');
    const recs = await goReadsAndRewrites(sc);
    assert.equal(recs[0]?.state, 'sealing');
    assert.equal(recs[0]?.stop_reason, 'wrapped');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G4 paused: a Go-rewritten PAUSED record stays paused, then attaches and runs to the end under TS', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4pause';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'pause', [wi])).code, 0);
    const recs = await goReadsAndRewrites(sc);
    assert.equal(recs[0]?.state, 'paused');
    assert.equal(recs[0]?.clean_pause, true);
    assert.equal((await station(sc, 'restart', [])).code, 0, 'the operator pause stands');
    assert.equal(((await loadState(statePath(sc))).jobs ?? [])[0]?.state, 'paused');
    const hub = readHub(sc.dir);
    hub.items[wi]!.cleanPause = false; // the operator's pf resume
    writeHub(sc.dir, hub);
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G4 end_pending: a Go-written END_PENDING record lands its blocked close under TS once', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4ep';
  const sc = await setup([wi], { [wi]: 'block' });
  try {
    // the blocked verdict pushed, then killed before its SessionEnd: what a station whose blocked close went
    // unacknowledged persists (finishBlocked → end_pending with the verdict's note)
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'bounded.closing' })).signal, 'SIGKILL');
    const recs = await goReadsAndRewrites(sc, (rec) => {
      rec.state = 'end_pending';
      rec.end_note = 'workflow blocked: the owner holds the next move (resume / cancel)';
    });
    assert.equal(recs[0]?.state, 'end_pending');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc, { [wi]: 'blocked' });
  } finally {
    await teardown(sc);
  }
});

test('G4 claiming: Go\'s own journal entry of a claim whose answer was lost replays under TS with Go\'s secret', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4claim';
  const sc = await setup([wi]);
  try {
    // Go: Start → noteClaiming (its minted secret) → the claim's answer lost (scripted transport loss)
    const out = goRun({ op: 'claim', data_dir: join(sc.dir, 'data'), wi, project: 'proj', workspace: join(sc.dir, 'ws'), claim_answer: 'lost' });
    assert.match(String(out['start_err']), /DAEMON-503/);
    const journal = JSON.parse(readFileSync(join(sc.dir, 'data', 'claiming.json'), 'utf8')) as { items: Record<string, { session_id: string }> };
    const secret = journal.items[wi]?.session_id ?? '';
    assert.match(secret, /^[0-9a-f]{64}$/);
    // the claim had landed at the hub with its answer lost
    const hub = readHub(sc.dir);
    hub.items[wi] = { held: secret, status: 'running', cleanPause: false, machine: 'm-xval', sealedHead: '' };
    writeHub(sc.dir, hub);
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.deepEqual(readHub(sc.dir).claims, [`${wi} ${secret}`], 'the TS replay re-sent Go\'s claim under Go\'s secret');
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G4 claiming (TS writes → Go reads): the journal a TS crash left reads in Go as the same claim', { timeout: 300_000, skip: goSkip }, async () => {
  const wi = 'wi_g4tsclaim';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'claim.after-answer' })).signal, 'SIGKILL');
    const journal = JSON.parse(readFileSync(join(sc.dir, 'data', 'claiming.json'), 'utf8')) as { items: Record<string, { session_id: string }> };
    const secret = journal.items[wi]?.session_id ?? '';
    const out = goRun({ op: 'restart', data_dir: join(sc.dir, 'data') });
    const view = (out['jobs'] as Array<Record<string, unknown>>).find((v) => v['work_item'] === wi);
    assert.equal(view?.['state'], 'claiming', 'Go seeds the claim under way from the TS journal');
    assert.equal(view?.['session_id'], secret);
    assert.equal((await station(sc, 'restart', [])).code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});
