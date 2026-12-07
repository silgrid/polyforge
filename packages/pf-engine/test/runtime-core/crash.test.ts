// crash.test.ts — gate G3 for runtime.go's crash points (polyforge#286 dev.29 D1d): each of the six points, named
// and placed as in Go (runtime.go:892 claim.before-answer, :920 claim.after-answer, :1697 seal.committing, :1715
// seal.pushed, :1662 seal.ended, :1827 pause.persisted), kills a child station once with PF_CRASH_AT; the state
// it leaves on disk must be self-consistent — the one a restart (D1e) resumes from. The resumption itself is D1e's
// gate.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CRASHPOINTS, decode } from '@polyforge/pf-core/contract';
import { StatePaused, StateSealing, claimingFile, loadState, type jobRecord } from '@polyforge/pf-engine/runtime/state';

const child = fileURLToPath(new URL('./testdata/crashchild.ts', import.meta.url));

interface Run {
  signal: NodeJS.Signals | null;
  code: number | null;
  calls: string[];
  records: (jobRecord | null)[];
  journal: Map<string, string>;
  dataFiles: string[];
}

async function crashAt(point: string, scenario: string): Promise<Run> {
  const dir = await mkdtemp(join(tmpdir(), 'd1d-g3-'));
  try {
    const proc = spawn(process.execPath, ['--conditions=source', child, dir, scenario], {
      env: { ...process.env, PF_CRASH_AT: point },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      const t = setTimeout(() => proc.kill('SIGKILL'), 30_000);
      proc.on('exit', (c, s) => {
        clearTimeout(t);
        resolve([c, s]);
      });
    });
    if (signal !== 'SIGKILL') assert.fail(`child exited ${code}/${signal}, stderr:\n${stderr}`);
    const calls = (await readFile(join(dir, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const data = join(dir, 'data');
    // every runtime file left behind must parse: the writes are atomic
    const st = await loadState(join(data, 'runtime-state.json'));
    const journal = new Map<string, string>();
    const raw = await readFile(join(data, 'claiming.json'), 'utf8').catch(() => null);
    if (raw !== null) {
      const cf = decode(claimingFile, raw);
      for (const [wi, rec] of Object.entries((cf?.items ?? {}) as Record<string, { session_id: string } | null>)) {
        journal.set(wi, rec?.session_id ?? '');
      }
    }
    return { signal, code, calls, records: st.jobs ?? [], journal, dataFiles: await readdir(data) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function noTemp(run: Run): void {
  assert.deepEqual(run.dataFiles.filter((f) => f.endsWith('.tmp')), [], 'no half-written file');
}

test('G3: the six runtime.go crash points are the contract\'s, named as in Go', { timeout: 5_000 }, () => {
  for (const p of ['claim.before-answer', 'claim.after-answer', 'seal.committing', 'seal.pushed', 'seal.ended', 'pause.persisted']) {
    assert.ok((CRASHPOINTS as readonly { point: string }[]).some((c) => c.point === p), p);
  }
});

test('G3 claim.before-answer: the secret is journaled, nothing was claimed, no record', { timeout: 60_000 }, async () => {
  const run = await crashAt('claim.before-answer', 'claim');
  assert.deepEqual(run.calls, [], 'the hub never saw the claim');
  assert.match(run.journal.get('wi_crash') ?? '', /^[0-9a-f]{64}$/, 'the claim intention is durable before the call');
  assert.deepEqual(run.records, [], 'no claim record');
  noTemp(run);
});

test('G3 claim.after-answer: the hub holds the claim, the journal holds its secret, no record (CLAIMING is never persisted)', { timeout: 60_000 }, async () => {
  const run = await crashAt('claim.after-answer', 'claim');
  assert.equal(run.calls.length, 1);
  const [kind, wi, secret] = run.calls[0]!.split(' ');
  assert.equal(kind, 'claim');
  assert.equal(wi, 'wi_crash');
  assert.equal(run.journal.get('wi_crash'), secret, 'the replay key is the claimed session');
  assert.deepEqual(run.records, []);
  noTemp(run);
});

function sealingRecord(run: Run): jobRecord {
  assert.equal(run.records.length, 1);
  const rec = run.records[0]!;
  assert.equal(rec.work_item_id, 'wi_crash');
  assert.equal(rec.state, StateSealing);
  assert.equal(rec.stop_reason, 'wrapped');
  assert.equal(run.journal.size, 0, 'the settled claim left no journal entry');
  return rec;
}

test('G3 seal.committing: SEALING(wrapped) persisted, nothing committed, the session still open', { timeout: 60_000 }, async () => {
  const run = await crashAt('seal.committing', 'seal');
  const rec = sealingRecord(run);
  assert.equal(rec.sealed_push ?? false, false);
  assert.deepEqual(run.calls.filter((c) => !c.startsWith('claim ')), ['started']);
  noTemp(run);
});

test('G3 seal.pushed: the seal commit landed, the record is still SEALING(wrapped), no SessionEnd', { timeout: 60_000 }, async () => {
  const run = await crashAt('seal.pushed', 'seal');
  sealingRecord(run);
  assert.deepEqual(run.calls.filter((c) => !c.startsWith('claim ')), ['started', 'commit wi_crash seal: wrapped']);
  noTemp(run);
});

test('G3 seal.ended: the hub took the close, the record is still SEALING(wrapped) for the restart to finish locally', { timeout: 60_000 }, async () => {
  const run = await crashAt('seal.ended', 'seal');
  sealingRecord(run);
  assert.deepEqual(run.calls.filter((c) => !c.startsWith('claim ')), ['started', 'commit wi_crash seal: wrapped', 'end wi_crash wrapping', 'end wi_crash done']);
  noTemp(run);
});

test('G3 pause.persisted: PAUSED with clean_pause and stop_reason paused is durable before any teardown or hub call', { timeout: 60_000 }, async () => {
  const run = await crashAt('pause.persisted', 'pause');
  assert.equal(run.records.length, 1);
  const rec = run.records[0]!;
  assert.equal(rec.state, StatePaused);
  assert.equal(rec.clean_pause, true);
  assert.equal(rec.stop_reason, 'paused');
  assert.equal(rec.spawn_n, 1);
  assert.deepEqual(run.calls.filter((c) => !c.startsWith('claim ')), ['started']);
  noTemp(run);
});
