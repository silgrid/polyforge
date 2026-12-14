// Clone's refusal of a pre-existing target git-dir (a stale one from a previous session).

import { mkBare, setIdentity, testOpts } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { clone } from '../../src/gitops/index.ts';

// Clone must refuse a pre-existing target git-dir (a stale one from a
// previous session): no silent reuse, no merge, nothing touched.
test('TestCloneRefusesExistingGitDirTarget', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare } = testOpts(t, 'wi_stale_gd');
  mkBare(bare, false);
  fs.rmSync(o.capsuleDir, { recursive: true, force: true });
  for (const stale of [true, false]) {
    fs.mkdirSync(o.gitDir, { recursive: true, mode: 0o755 });
    const sentinel = path.join(o.gitDir, 'STALE');
    if (stale) fs.writeFileSync(sentinel, 'x', { mode: 0o644 });
    let err: unknown = null;
    try {
      await clone(null, o);
    } catch (e) {
      err = e;
    }
    if (!(err instanceof Error) || !err.message.includes('already exists')) {
      assert.fail(`want a loud refusal (non-empty=${stale}), got ${String(err)}`);
    }
    assert.ok(!fs.existsSync(o.capsuleDir), 'a refused clone must not create the worktree');
    if (stale) {
      assert.ok(fs.existsSync(sentinel), 'the existing target must be left untouched');
      fs.rmSync(sentinel);
    }
  }
});
