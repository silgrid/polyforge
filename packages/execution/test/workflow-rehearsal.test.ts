// The rehearsal contract: the loader's verdicts (each RHS-* code with its path) and the repository's own declaration.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadRehearsal, RehearsalRel } from '../src/workflow/rehearsal.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');

const good = {
  contract: 1,
  run: { command: ['sh', 'rehearse.sh'], timeout_minutes: 120 },
  rerun: { command: ['sh', 'rehearse.sh', '--rerun'] },
  release_paths: ['tools/release/**', 'Makefile'],
  requires: ['release-env'],
  environment: { probe: ['sh', 'probe.sh'] },
  daily_after: '18:00',
};

test('a good declaration loads with every key read', { timeout: 10_000 }, () => {
  const { rehearsal, errors } = loadRehearsal(JSON.stringify(good));
  assert.deepEqual(errors, []);
  assert.deepEqual(rehearsal, {
    run: ['sh', 'rehearse.sh'], timeoutMinutes: 120, rerun: ['sh', 'rehearse.sh', '--rerun'],
    releasePaths: ['tools/release/**', 'Makefile'], requires: ['release-env'], probe: ['sh', 'probe.sh'], dailyAfter: '18:00',
  });
  const min = loadRehearsal(JSON.stringify({ contract: 1, run: { command: ['x'] }, rerun: { command: ['x'] } })).rehearsal!;
  assert.equal(min.timeoutMinutes, 170, 'the default fits a step tool window');
  assert.equal(min.dailyAfter, '00:00');
});

test('every defect is reported at once with its code and path', { timeout: 10_000 }, () => {
  const codes = (doc: unknown): string[] => loadRehearsal(typeof doc === 'string' ? doc : JSON.stringify(doc)).errors.map((e) => `${e.code} ${e.path}`);
  assert.deepEqual(codes('{'), ['RHS-110 ']);
  assert.deepEqual(codes([]), ['RHS-110 ']);
  assert.deepEqual(codes({ run: { command: ['x'] }, rerun: { command: ['x'] } }), ['RHS-100 contract']);
  assert.deepEqual(codes({ ...good, contract: 2 }), ['RHS-101 contract']);
  assert.deepEqual(codes({ ...good, extra: 1, run: { command: [], timeout_minutes: 181 } }).sort(),
    ['RHS-111 extra', 'RHS-112 run.command', 'RHS-112 run.timeout_minutes']);
  assert.deepEqual(codes({ contract: 1 }).sort(), ['RHS-113 rerun', 'RHS-113 run']);
  assert.deepEqual(codes({ ...good, release_paths: ['/abs'], requires: ['A', 'A'], daily_after: '24:00' }).sort(),
    ['RHS-112 daily_after', 'RHS-112 release_paths', 'RHS-112 requires']);
  assert.deepEqual(codes({ ...good, environment: { probe: 'x', other: 1 } }).sort(), ['RHS-111 environment.other', 'RHS-112 environment.probe']);
});

test('this repository\'s own declaration loads', { timeout: 10_000 }, () => {
  const { rehearsal, errors } = loadRehearsal(readFileSync(join(repo, RehearsalRel), 'utf8'));
  assert.deepEqual(errors, []);
  assert.ok(rehearsal!.releasePaths.length > 0);
});
