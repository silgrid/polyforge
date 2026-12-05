// sprintf (polyforge#286 dev.29 D3a): Go's fmt.Sprintf for the label format
// strings labelsOf answers — %s, %d (number or bigint) and %% — used by the
// driver's opening and event sections; the substituted text is never
// re-scanned for verbs, and a missing argument reads as Go writes it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LangEN, LangZhCN, labelsOf, sprintf } from '@polyforge/pf-engine/stepcall';

test('sprintf fills the label verbs as fmt.Sprintf does', { timeout: 10_000 }, () => {
  assert.equal(sprintf(labelsOf(LangZhCN).rewinds, 2, 3n), '回退次数：2/3');
  assert.equal(sprintf(labelsOf(LangEN).triggerText, 'build', 1, 'fail', 9007199254740993n), '`build` round 1 handed off `fail` (call ledger call 9007199254740993)');
  assert.equal(sprintf('%s and %%s', '%d'), '%d and %s');
  assert.equal(sprintf('%s/%d', 'x'), 'x/%!d(MISSING)');
  assert.throws(() => sprintf('%v', 1), /unsupported verb/);
});
