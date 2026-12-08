// The run notes' host-side words agree with conformance/tables/run-notes.json (the Go side reads the same table).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import { runnotes } from '../src/contract/index.ts';

const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'run-notes.json'), 'utf8'));

test('kinds, marks, default marks and aliases are the table', { timeout: 10_000 }, () => {
  assert.deepEqual([...runnotes.KINDS], table.kinds);
  assert.deepEqual([...runnotes.MARKS], table.marks);
  assert.deepEqual({ ...runnotes.DEFAULT_MARK }, table.default_mark);
  assert.deepEqual({ ...runnotes.KIND_ALIASES }, table.kind_aliases);
  assert.deepEqual({ ...runnotes.MARK_ALIASES }, table.mark_aliases);
  for (const m of Object.values(table.default_mark)) assert.ok(table.marks.includes(m));
});

test('kindOf and markOf read the English word, a dash for the underscore, or the Chinese name', { timeout: 10_000 }, () => {
  assert.equal(runnotes.kindOf('out-of-scope'), 'out_of_scope');
  assert.equal(runnotes.kindOf(' 自行决定 '), 'decision');
  assert.equal(runnotes.kindOf('decisions'), null);
  assert.equal(runnotes.markOf('follow-up'), 'follow_up');
  assert.equal(runnotes.markOf('尾巴'), 'follow_up');
  assert.equal(runnotes.markOf('agreed'), null);
  assert.equal(runnotes.markOf('pending'), null);
  assert.equal(runnotes.markOf('待确认'), null);
});
