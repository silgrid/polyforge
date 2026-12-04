// xval.test.ts — gate G4 for the Cell's runtime files (polyforge#286 dev.29
// D1a): runtime-state.json, claiming.json and manual-models.json, both
// directions, against the Go runtime's own writers and readers
// (conformance/go/d1astatexval):
//
//   - Go writes → TS reads → TS writes: the TS bytes equal Go's file;
//   - TS writes → Go reads: Go's List/ManualModels answers equal the TS
//     side's, and Go's own rewrite of the file is byte-identical to TS's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  StateClaiming, StateEndPending, StatePaused, StateRecovering, StateRunning, StateSealing,
  info, jobFromRecord, loadClaiming, loadManualModels, loadState, newRuntimeCore, noteClaiming, persist, readManualModelsFile,
  saveManualModels, writeClaiming, writeManualModelsFile,
  type JobCore, type RuntimeCore,
} from '../../src/runtime/state/index.ts';
import type { runtime as seams } from '@polyforge/pf-engine/seams';

type JobInfo = seams.JobInfo;
import { goRun, goSkip } from './goxval.ts';
import { seedRecords, seedText } from './fixtures.ts';
import { fakeHub } from './hub.ts';

const skip = goSkip || false;

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'd1a-xval-'));
}

function core(dataDir: string): RuntimeCore {
  return newRuntimeCore({ dataDir }, fakeHub());
}

/** The Go tool's jobView of a TS JobInfo. */
function view(i: JobInfo): Record<string, unknown> {
  return {
    work_item: i.workItem, project: i.project, slug: i.slug, session_fingerprint: i.sessionFingerprint, state: i.state,
    stop_reason: i.stopReason, capsule_dir: i.capsuleDir, git_work_item_id: i.git.workItemID, git_capsule_dir: i.git.capsuleDir,
    git_dir: i.git.gitDir, remote_url: i.git.remoteURL, username: i.git.username, secret: i.git.secret, session_id: i.sessionID,
    spawn_n: i.spawnN, transcript: i.transcript, bundle_name: i.bundleName, agent_pid: i.agentPID,
    agent_started_at: i.agentStartedAt, origin: i.origin, awaiting_owner: i.awaitingOwner, pause_settled: i.pauseSettled,
  };
}

const byWI = (a: Record<string, unknown>, b: Record<string, unknown>) => String(a['work_item']).localeCompare(String(b['work_item']));

/** A TS-built job: every field from scratch, nothing read from a file. */
function tsJob(wi: string, state: string, more: Partial<JobCore> = {}): JobCore {
  const j = jobFromRecord({ work_item_id: wi } as never);
  const sessionID = createHash('sha256').update('ts:' + wi).digest('hex');
  Object.assign(j, {
    project: 'proj', sessionID, sessionFingerprint: createHash('sha256').update(sessionID).digest('hex').slice(0, 16),
    state, capsuleDir: `/ws/capsules/${wi}`, transcript: `session/${wi}.jsonl`, bundleName: 'develop', spawnN: 1,
  });
  j.git = { ...j.git, capsuleDir: j.capsuleDir, gitDir: `/data/git/${wi}.git`, remoteURL: `http://hub/git/${wi}.git`, secret: sessionID };
  Object.assign(j, more);
  return j;
}

const STATES = ['running', 'paused', 'sealing', 'recovering', 'end_pending', 'paused_closing'];

for (const name of STATES) {
  test(`Go writes runtime-state.json (${name}) → TS reads and rewrites it byte for byte`, { timeout: 120_000, skip }, async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'runtime-state.json'), seedText([name]));
    assert.equal(goRun({ op: 'restart', data_dir: dir })['persist_err'], '');
    const goBytes = readFileSync(join(dir, 'runtime-state.json'), 'utf8');
    const st = await loadState(join(dir, 'runtime-state.json'));
    const r = core(tmp());
    for (const rec of st.jobs ?? []) {
      const j = jobFromRecord(rec!);
      r.jobs.set(j.wi, j);
    }
    await persist(r);
    assert.equal(readFileSync(r.statePath, 'utf8'), goBytes);
  });
}

test('Go writes runtime-state.json with every state at once → TS rewrites it byte for byte, Go order kept', { timeout: 120_000, skip }, async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'runtime-state.json'), seedText(STATES));
  const ans = goRun({ op: 'restart', data_dir: dir });
  const goBytes = readFileSync(join(dir, 'runtime-state.json'), 'utf8');
  const r = core(tmp());
  for (const rec of (await loadState(join(dir, 'runtime-state.json'))).jobs ?? []) {
    const j = jobFromRecord(rec!);
    r.jobs.set(j.wi, j);
  }
  await persist(r);
  assert.equal(readFileSync(r.statePath, 'utf8'), goBytes);
  // the restored jobs read the same through both read faces
  assert.deepEqual([...r.jobs.values()].map((j) => view(info(j))).sort(byWI), [...ans['jobs']].sort(byWI));
});

test('TS writes runtime-state.json (every persisted state) → Go reads the same jobs and rewrites the same bytes', { timeout: 120_000, skip }, async () => {
  const r = core(tmp());
  const jobs = [
    tsJob('wi_t_run', StateRunning, { slug: 'proj#1', agentPID: 31337, agentStartedAt: '4242', origin: { kind: 'auto' }, acceptedAtRelaunch: 5, lastRelaunchRecovery: true, recoverFails: 1 }),
    tsJob('wi_t_pause', StatePaused, { stopReason: 'paused', cleanPause: true, origin: { kind: 'chat', owner: 'o <x>&y' } }),
    tsJob('wi_t_seal', StateSealing, { stopReason: 'failed', sealedPush: true, spawnN: 12 }),
    tsJob('wi_t_rec', StateRecovering, { recoverFails: 2 }),
    tsJob('wi_t_end', StateEndPending, { endNote: 'note "with"   controls\t<>&', endHead: 'f'.repeat(40), endPushGaveUp: true }),
    // a CLAIMING placeholder is never persisted
    tsJob('wi_t_claim', StateClaiming),
  ];
  for (const j of jobs) r.jobs.set(j.wi, j);
  await persist(r);
  const tsBytes = readFileSync(r.statePath, 'utf8');
  const ans = goRun({ op: 'restart', data_dir: join(r.statePath, '..') });
  assert.equal(ans['persist_err'], '');
  const expected = jobs.filter((j) => j.state !== StateClaiming).map((j) => view(info(j))).sort(byWI);
  assert.deepEqual([...ans['jobs']].sort(byWI), expected);
  // Go's own rewrite (Persist after Restart) of what it read: TS's bytes, job order aside
  const goBytes = readFileSync(r.statePath, 'utf8');
  const goJobs = (await loadState(r.statePath)).jobs!.map((x) => JSON.stringify(x)).sort();
  const tsJobs = JSON.parse(tsBytes).jobs.map((x: unknown) => JSON.stringify(x)).sort();
  assert.deepEqual(goJobs, tsJobs);
  if (expected.length === 1) assert.equal(goBytes, tsBytes);
});

test('TS writes one job per state → Go rewrites each file byte for byte', { timeout: 120_000, skip }, async () => {
  const states: Array<[string, Partial<JobCore>]> = [
    [StateRunning, { agentPID: 1, agentStartedAt: '2' }],
    [StatePaused, { stopReason: 'blocked', cleanPause: true, endNote: 'n' }],
    [StateSealing, { stopReason: 'wrapped' }],
    [StateRecovering, {}],
    [StateEndPending, { endNote: 'x', endPushGaveUp: true }],
  ];
  for (const [state, more] of states) {
    const r = core(tmp());
    r.jobs.set('wi_one', tsJob('wi_one', state, more));
    await persist(r);
    const tsBytes = readFileSync(r.statePath, 'utf8');
    goRun({ op: 'restart', data_dir: join(r.statePath, '..') });
    assert.equal(readFileSync(r.statePath, 'utf8'), tsBytes, state);
  }
});

test('an unparsable runtime-state.json is refused by both sides; a missing one is an empty first boot', { timeout: 120_000, skip }, async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'runtime-state.json'), '{"version":1,"jobs":[');
  const ans = goRun({ op: 'restart', data_dir: dir });
  // the prefix is the runtime's; the JSON syntax error after it is
  // gojson's own wording (A0), not Go's — a log line, no frozen surface
  const prefix = 'runtime: state file unparsable: ';
  assert.ok(String(ans['restart_err']).startsWith(prefix), ans['restart_err']);
  await assert.rejects(loadState(join(dir, 'runtime-state.json')), (err: Error) => err.message.startsWith(prefix));
  const empty = tmp();
  assert.deepEqual(await loadState(join(empty, 'runtime-state.json')), { version: 1, jobs: null });
  assert.deepEqual(goRun({ op: 'restart', data_dir: tmp() })['jobs'], []);
});

test('claiming.json: Go journals a lost claim → TS reads it and rewrites it byte for byte', { timeout: 120_000, skip }, async () => {
  const base = tmp();
  const data = join(base, 'data');
  const ans = goRun({ op: 'claim', data_dir: data, wi: 'wi_lost', project: 'proj', workspace: join(base, 'ws'), models: ['pi:a', 'claude:<b>&c'], claim_answer: 'lost' });
  assert.match(ans['start_err'], /^DAEMON-503: wi_lost: claim answer lost/);
  const goBytes = readFileSync(join(data, 'claiming.json'), 'utf8');
  const r = core(data);
  const items = await loadClaiming(r);
  assert.deepEqual([...items.keys()], ['wi_lost']);
  const rec = items.get('wi_lost')!;
  assert.deepEqual(rec.models, ['pi:a', 'claude:<b>&c']);
  assert.match(rec.session_id, /^[0-9a-f]{64}$/);
  const r2 = core(tmp());
  await writeClaiming(r2, items);
  assert.equal(readFileSync(join(r2.cfg.dataDir!, 'claiming.json'), 'utf8'), goBytes);
});

test('claiming.json: TS journals → Go seeds the CLAIMING placeholders, clears the settled entry and rewrites the rest as TS writes it', { timeout: 120_000, skip }, async () => {
  const r = core(tmp());
  const settled = tsJob('wi_settled', StateRunning);
  r.jobs.set(settled.wi, settled);
  await persist(r);
  await noteClaiming(r, 'wi_settled', settled.sessionID, null);
  await noteClaiming(r, 'wi_pending', 'p'.repeat(64), ['pi:m1', 'claude:m2']);
  await noteClaiming(r, 'wi_nomodels', 'q'.repeat(64), []);
  const ans = goRun({ op: 'restart', data_dir: r.cfg.dataDir });
  const fp = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
  const claiming = [...ans['jobs']].filter((v) => v['state'] === StateClaiming).sort(byWI);
  assert.deepEqual(
    claiming.map((v) => [v['work_item'], v['session_id'], v['session_fingerprint']]),
    [['wi_nomodels', 'q'.repeat(64), fp('q'.repeat(64))], ['wi_pending', 'p'.repeat(64), fp('p'.repeat(64))]],
  );
  // Go dropped the settled entry and rewrote the journal: TS writes the same bytes for the same two entries
  const goBytes = readFileSync(join(r.cfg.dataDir!, 'claiming.json'), 'utf8');
  const left = await loadClaiming(r);
  assert.deepEqual([...left.keys()].sort(), ['wi_nomodels', 'wi_pending']);
  assert.deepEqual(left.get('wi_pending')!.models, ['pi:m1', 'claude:m2']);
  assert.equal(left.get('wi_nomodels')!.models, undefined);
  const r2 = core(tmp());
  await writeClaiming(r2, left);
  assert.equal(readFileSync(join(r2.cfg.dataDir!, 'claiming.json'), 'utf8'), goBytes);
});

test('claiming.json: an unparsable journal is quarantined, both sides alike', { timeout: 120_000, skip }, async () => {
  for (const text of ['{"version":2', '{"version":2}', 'null']) {
    const goDir = tmp();
    writeFileSync(join(goDir, 'claiming.json'), text);
    goRun({ op: 'restart', data_dir: goDir });
    const tsDir = tmp();
    writeFileSync(join(tsDir, 'claiming.json'), text);
    assert.equal((await loadClaiming(core(tsDir))).size, 0);
    for (const d of [goDir, tsDir]) {
      assert.equal(existsSync(join(d, 'claiming.json')), false, text);
      const { readdirSync } = await import('node:fs');
      assert.deepEqual(readdirSync(d).filter((n) => n.startsWith('claiming.json.corrupt.')).length, 1, text);
    }
  }
});

test('manual-models.json: Go records a submit list → TS reads it and rewrites it byte for byte', { timeout: 120_000, skip }, async () => {
  const base = tmp();
  const data = join(base, 'data');
  const ans = goRun({ op: 'claim', data_dir: data, wi: 'wi_mm', project: 'proj', workspace: join(base, 'ws'), models: ['pi:a', 'claude:b<c>&d'], claim_answer: 'ok' });
  assert.deepEqual(ans['ends'], ['blocked']);
  const goBytes = readFileSync(join(data, 'manual-models.json'), 'utf8');
  const r = core(data);
  assert.deepEqual(await loadManualModels(r, 'wi_mm'), ['pi:a', 'claude:b<c>&d']);
  // the claim that ended blocked left the journal empty, written by Go
  assert.equal((await loadClaiming(r)).size, 0);
  const r2 = core(tmp());
  await writeManualModelsFile(r2, await readManualModelsFile(r));
  assert.equal(readFileSync(join(r2.cfg.dataDir!, 'manual-models.json'), 'utf8'), goBytes);
});

test('manual-models.json: TS records lists → Go reads them', { timeout: 120_000, skip }, async () => {
  const r = core(tmp());
  await saveManualModels(r, 'wi_b', ['claude:x']);
  await saveManualModels(r, 'wi_a', ['pi:y', 'pi:<z>']);
  await saveManualModels(r, 'wi_empty', []);
  const ans = goRun({ op: 'restart', data_dir: r.cfg.dataDir, manual_for: ['wi_a', 'wi_b', 'wi_empty', 'wi_none'] });
  assert.deepEqual(ans['manual'], { wi_a: ['pi:y', 'pi:<z>'], wi_b: ['claude:x'], wi_empty: [], wi_none: null });
});

test('the fixtures cover every persisted state', { timeout: 10_000 }, () => {
  const states = new Set(Object.values(seedRecords).map((r) => r['state']));
  for (const s of [StateRunning, StatePaused, StateSealing, StateRecovering, StateEndPending]) assert.ok(states.has(s), s);
});
