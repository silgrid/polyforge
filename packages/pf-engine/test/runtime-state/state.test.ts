// state.test.ts — runtime-state.json (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/state.go, runtime.go persist): TS reads what
// Go writes and writes it back byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marshal } from '@polyforge/pf-core/contract';
import { loadState, jobFromRecord, jobRecord, record, newRuntimeCore, persist } from '../../src/runtime/state/index.ts';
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
