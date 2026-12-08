// diff.test.ts — the file diff the host page shows (an edited lane against its installed or factory version).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffFiles, unifiedPatch } from '../../src/verbs/workflows/diff.ts';

const T = { timeout: 10_000 };

test('diffFiles: added, removed and modified files as unified hunks with three lines of context', T, () => {
  const before = new Map([['a.md', '1\n2\n3\n4\n5\n6\n7\n8\n'], ['gone.md', 'x\n']]);
  const after = new Map([['a.md', '1\n2\n3\n4\nfive\n6\n7\n8\n'], ['new.md', 'y\nz\n']]);
  assert.deepEqual(diffFiles(before, after), [
    { path: 'a.md', status: 'modified', patch: '@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8', added: 1, removed: 1 },
    { path: 'gone.md', status: 'removed', patch: '@@ -1,1 +0,0 @@\n-x', added: 0, removed: 1 },
    { path: 'new.md', status: 'added', patch: '@@ -0,0 +1,2 @@\n+y\n+z', added: 2, removed: 0 },
  ]);
  assert.deepEqual(diffFiles(new Map([['s', 'same\n']]), new Map([['s', 'same\n']])), []);
  assert.equal(unifiedPatch('a\n', 'a\n').patch, '');
});
