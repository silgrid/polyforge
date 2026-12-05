// Port of internal/polyforge/gitops/adoptstore_test.go (polyforge#286 dev.29 D3b).

import { mkBare, mustRun, setIdentity, tempDir, testOpts } from './helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pushStoreRefs } from '../../src/gitops/index.ts';

// shallowCarrierStore builds the shape an exported v0.2 hub repo has: a
// bare repo whose carrier ref was pushed shallow — the boundary commit
// is present, its parent is not, and the repo's shallow file names it.
// It answers the store and the carrier and WIP commits.
function shallowCarrierStore(t: TestContext): { store: string; carrier: string; wip: string } {
  const base = tempDir(t);
  const task = path.join(base, 'task');
  mustRun('git', 'init', '-q', '-b', 'main', task);
  mustRun('git', '-C', task, 'commit', '-q', '--allow-empty', '-m', 'upstream 1');
  mustRun('git', '-C', task, 'commit', '-q', '--allow-empty', '-m', 'upstream 2');
  const boundary = mustRun('git', '-C', task, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(task, 'work.txt'), 'task work\n', { mode: 0o644 });
  mustRun('git', '-C', task, 'add', 'work.txt');
  mustRun('git', '-C', task, 'commit', '-q', '-m', 'task work');
  const carrier = mustRun('git', '-C', task, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(task, 'wip.txt'), 'uncommitted\n', { mode: 0o644 });
  mustRun('git', '-C', task, 'add', 'wip.txt');
  mustRun('git', '-C', task, 'commit', '-q', '-m', 'wip snapshot');
  const wip = mustRun('git', '-C', task, 'rev-parse', 'HEAD').trim();

  // the shallow push the carrier lane makes, from a temporary repo that
  // borrows the task repo's objects
  const tmp = path.join(base, 'tmp.git');
  mustRun('git', 'init', '-q', '--bare', tmp);
  fs.writeFileSync(path.join(tmp, 'shallow'), boundary + '\n', { mode: 0o644 });
  fs.writeFileSync(path.join(tmp, 'objects', 'info', 'alternates'), path.join(task, '.git', 'objects') + '\n', { mode: 0o644 });
  const store = path.join(base, 'store.git');
  mkBare(store, false);
  // one ref per push, as the carrier and WIP lanes push
  mustRun('git', '--git-dir=' + tmp, 'push', '-q', store, carrier + ':refs/pf-task/demo');
  mustRun('git', '--git-dir=' + tmp, 'push', '-q', store, wip + ':refs/pf-wip/demo');
  assert.ok(fs.existsSync(path.join(store, 'shallow')), 'setup: the store must be shallow');
  return { store, carrier, wip };
}

async function rejects(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (e) {
    return e;
  }
}

// PushStoreRefs lands the adopt store's carrier refs — shallow ones
// included — in the work item's hub repo under the same names; a second
// push of the same refs is a no-op, and a ref the hub holds elsewhere is
// refused, never overwritten.
test('TestPushStoreRefsLandsShallowCarriersWithoutForce', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_store_refs');
  mkBare(barePath, false);
  const { store, carrier, wip } = shallowCarrierStore(t);

  const refs = ['refs/pf-task/demo', 'refs/pf-wip/demo'];
  let err = await rejects(pushStoreRefs(null, o, store, refs));
  if (err !== null) assert.fail(`PushStoreRefs: ${String(err)}`);
  for (const [ref, want] of [['refs/pf-task/demo', carrier], ['refs/pf-wip/demo', wip]] as const) {
    const got = mustRun('git', '--git-dir=' + barePath, 'rev-parse', ref).trim();
    assert.equal(got, want, `hub ${ref} = ${got}, want ${want}`);
  }
  // a crash before the store was removed: the next claim pushes again
  err = await rejects(pushStoreRefs(null, o, store, refs));
  if (err !== null) assert.fail(`the repeated push of the same refs must be a no-op: ${String(err)}`);
  // the hub's carrier moved on (a later publish): the store's older
  // value is refused, the hub keeps its own
  mustRun('git', '--git-dir=' + barePath, 'update-ref', 'refs/pf-task/demo', wip);
  err = await rejects(pushStoreRefs(null, o, store, refs.slice(0, 1)));
  assert.ok(err !== null, "a store ref behind the hub's must be refused (no force)");
  const got = mustRun('git', '--git-dir=' + barePath, 'rev-parse', 'refs/pf-task/demo').trim();
  assert.equal(got, wip, `the refused push moved the hub's carrier to ${got}`);
  err = await rejects(pushStoreRefs(null, o, store, []));
  if (err !== null) assert.fail(`no refs is nothing to push: ${String(err)}`);
});
