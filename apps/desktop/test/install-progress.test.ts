// carries: apps/desktop/src/renderer/settings/install-progress.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installStageOf, installStepRows } from '../src/renderer/settings/install-progress.ts';

const ev = (step: string, name: string, extra = {}) => ({ step, ev: name, ...extra });

test('the stage walks ①–④: offline, preflight, the operation, and its completion', () => {
  assert.equal(installStageOf({ connected: false, events: [] }), 0);
  assert.equal(installStageOf({ connected: true, events: [] }), 1);
  assert.equal(installStageOf({ connected: true, events: [ev('preflight', 'start')] }), 1);
  assert.equal(installStageOf({ connected: true, events: [ev('claim', 'start')] }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('preflight', 'done'), ev('host-files', 'start')] }), 2);
  // undo-* and cancel stay in ③; a failure or a rollback stops there too.
  assert.equal(installStageOf({ connected: true, events: [ev('migrate', 'start'), ev('undo-stop', 'start')] }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('verify', 'start')], done: 'failed' }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('commit', 'done')], done: 'rolled-back' }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('commit', 'done')], done: 'committed' }), 3);
});

test('the step list keeps each step once, marks the ones before the last done and a failed one with its code', () => {
  assert.deepEqual(installStepRows([
    ev('claim', 'start', { t: '2026-12-16T01:00:00Z' }),
    ev('claim', 'done'),
    ev('preflight', 'start', { t: '2026-12-16T01:00:02Z' }),
    ev('preflight', 'fail', { code: 'hostop-openssl-missing' }),
    ev('host-files', 'start'),
  ]), [
    { step: 'claim', state: 'done', at: '2026-12-16T01:00:00Z' },
    { step: 'preflight', state: 'fail', code: 'hostop-openssl-missing', at: '2026-12-16T01:00:02Z' },
    { step: 'host-files', state: 'current' },
  ]);
  // A committed operation ticks every step; a skipped step reads as done, and terminal events stay out of the rows.
  assert.deepEqual(installStepRows([ev('verify', 'skip'), ev('commit', 'done')], 'committed'), [
    { step: 'verify', state: 'done' },
    { step: 'commit', state: 'done' },
  ]);
  assert.deepEqual(installStepRows([]), []);
});
