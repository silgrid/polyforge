// Fix: the carrier push is shallow. The shallow roots are the WI line's
// upstream boundary (`rev-list --boundary <head> --not
// --exclude=origin/polyforge/* --remotes=origin`), never the WI's first own
// commit and never just the hub's old tip: the WI's own pushed feature branch
// is excluded, a merged upstream line contributes each merge parent's
// boundary, and so an upstream-only asset behind the hook cannot block a
// first push after a merge or the update that follows one. When the walk
// answers nothing the cut falls back to the hub tip, the recorded baseline or
// the head, and the carried history then includes the upstream commits
// between the cut and the head. The restored clone must stay NON-shallow and
// keep origin/<default> as an ancestor of the restored head — deliver's
// ancestry check, default-branch merges and review's merge-base diff depend
// on it.

import { bareRefSHA, mkBare, mkHub, mkTaskCapsule, mustRun, run, setIdentity, taskOpts, tempDir } from './helpers.ts';
import { w39MoveUpstream, w39Origin } from './w39-helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DirRepos } from '../../src/gitops/layout.ts';
import { commitPush, fetchTaskRef, type Opts } from '../../src/gitops/index.ts';
import { taskRefName } from '../../src/gitops/gitops.ts';


/** w39ShallowAssetBlob answers the blob of the upstream-only asset the origin's history holds (added, then deleted by the next upstream commit). */
function w39ShallowAssetBlob(origin: string, p: string): string {
  return mustRun('git', '-C', origin, 'rev-parse', 'HEAD^:' + p).trim();
}

/**
 * w39AssertRestoredAncestry is the resume oracle: the carrier restore reads
 * the head back into a full clone that is still non-shallow and keeps
 * origin/main as an ancestor of the restored head.
 */
function w39AssertRestoredAncestry(clone: string, restored: string): void {
  const got = mustRun('git', '-C', clone, 'rev-parse', '--is-shallow-repository').trim();
  assert.equal(got, 'false', `the restored clone is shallow (is-shallow-repository=${got}): resume loses its ancestry to origin`);
  const r = run('git', '-C', clone, 'merge-base', '--is-ancestor', 'origin/main', restored);
  if (!r.ok) assert.fail(`origin/main is not an ancestor of the restored head ${restored} (${r.out.trim()}): deliver and review cannot merge-base against it`);
}

/** w39ShallowRoots answers the hub's carrier shallow roots. */
function w39ShallowRoots(hub: string): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(hub, 'shallow'), 'utf8');
  } catch (err) {
    assert.fail(`read the hub shallow file: ${String(err)}`);
  }
  return raw.split(/\s+/).filter((s) => s !== '');
}

/** fetchTaskRefResult is Go's (sha, err) pair of FetchTaskRef. */
async function fetchTaskRefResult(o: Opts, dir: string, name: string): Promise<{ sha: string; err: Error | null }> {
  try {
    return { sha: await fetchTaskRef(null, o, dir, name), err: null };
  } catch (err) {
    return { sha: '', err: err as Error };
  }
}

// TestCarrierShallowKeepsOwnCommitsDropsUpstream publishes a task repo whose
// upstream history holds an asset that a later upstream commit deletes (the
// skypilot shape) and whose WI line has two commits. The carrier must name
// the WI head, carry both WI commits, root them at the upstream boundary (not
// at a WI commit), never hold the upstream-only asset blob, and round-trip
// into a non-shallow clone that still descends from origin/main.
test('TestCarrierShallowKeepsOwnCommitsDropsUpstream', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_shallow_own');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);

  const origin = path.join(base, 'origin', 'app');
  mustRun('git', 'init', '-q', '-b', 'main', origin);
  fs.writeFileSync(path.join(origin, 'asset.bin'), Buffer.alloc(1 << 20, 7), { mode: 0o644 });
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n', { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'upstream: add the asset');
  const assetBlob = mustRun('git', '-C', origin, 'rev-parse', 'HEAD:asset.bin').trim();
  mustRun('git', '-C', origin, 'rm', '-q', 'asset.bin');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'upstream: delete the asset');
  const upstreamHead = mustRun('git', '-C', origin, 'rev-parse', 'HEAD').trim();

  // The claim-time clone plus the WI's two own commits.
  const repoDir = path.join(o.capsuleDir, DirRepos, 'app');
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work1.txt'), 'one\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'WI: work one');
  fs.writeFileSync(path.join(repoDir, 'work2.txt'), 'two\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'WI: work two');
  const workHead = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();

  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`commitPush: ${err.message}`);
  }
  const carried = bareRefSHA(o.remoteURL, taskRefName('app'));
  assert.ok(carried.ok && carried.sha === workHead, `carrier = ${JSON.stringify(carried.sha)} (${carried.ok}), want the WI head ${workHead}`);
  // The boundary commit is the upstream head (the claim base), which sits on
  // the hub as a shallow root; both WI commits sit above it.
  const n = mustRun('git', '--git-dir', o.remoteURL, 'rev-list', '--count', workHead).trim();
  assert.equal(n, '3', `the carrier reaches ${n} commits, want the 2 WI commits + the boundary commit`);
  const roots = w39ShallowRoots(o.remoteURL);
  assert.ok(roots.length === 1 && roots[0] === upstreamHead, `carrier shallow roots = ${JSON.stringify(roots)}, want [the upstream boundary ${upstreamHead}]`);
  // The upstream-only asset blob is not in the carrier's history, even
  // though the boundary commit itself is.
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', assetBlob);
    if (r.ok) assert.fail(`the hub holds the upstream-only asset blob ${assetBlob}: the carrier still carries upstream history (${r.out.trim()})`);
  }

  const fresh = path.join(base, 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const restored = await fetchTaskRefResult(o, fresh, 'app');
  if (restored.err || restored.sha !== workHead) {
    assert.fail(`fetchTaskRef = ${JSON.stringify(restored.sha)}, ${restored.err?.message}; want the WI head ${workHead}`);
  }
  w39AssertRestoredAncestry(fresh, restored.sha);
});

// The first push of a WI line with no merge, at the sizes the field reported:
// a 21 MB upstream-only asset against a hub whose carrier blob cap is 16 MiB.
test('TestW39UpstreamOversizeAssetBlocksCarrierPush', { timeout: 300_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w39_oversize');
  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID, { maxBlob: 16 << 20, maxTaskBlob: 16 << 20 });
  const origin = path.join(base, 'origin', 'app');
  w39Origin(origin, 21 << 20, 0);

  await mkTaskCapsule(o);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'app');
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'agent work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', "the WI's own work");

  const { err } = await commitPush(null, o, 'boundary');
  if (err) assert.fail(`publish: ${err.message}`);
  const head = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
  await w39AssertCarrier(t, o, origin, w39ShallowAssetBlob(origin, 'streamlit_app.mp4'), head, 'first push');
});

// TestCarrierShallowMergesMovedUpstream pushes a WI line that merges a moved
// upstream twice: the first carrier push already contains such a merge, and
// the second is an update of that line after another upstream move. Both
// pushes face the production hook with a carrier cap below the upstream-only
// asset, so a cut that missed a merge parent would fail the push. Both must
// land without the asset and restore into a non-shallow clone.
test('TestCarrierShallowMergesMovedUpstream', { timeout: 300_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_shallow_merge');

  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID, { maxBlob: 1 << 20, maxTaskBlob: 1 << 20 });

  const origin = path.join(base, 'origin', 'app');
  w39Origin(origin, 2 << 20, 0);
  const assetBlob = w39ShallowAssetBlob(origin, 'streamlit_app.mp4');

  await mkTaskCapsule(o);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'app');
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work1.txt'), 'one\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'WI: work one');

  // Upstream moves after the claim, and the WI line merges it: the first
  // carrier push already has an upstream merge parent.
  w39MoveUpstream(origin, 0);
  mustRun('git', '-C', repoDir, 'fetch', '-q', 'origin');
  mustRun('git', '-C', repoDir, 'merge', '-q', '--no-edit', 'origin/main');
  const firstHead = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();

  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`first publish: ${err.message}`);
  }
  await w39AssertCarrier(t, o, origin, assetBlob, firstHead, 'first push after a merge');

  // A second upstream move, merged into the carried line: the update push
  // must cut at the new merge parent too.
  w39MoveUpstream(origin, 1);
  mustRun('git', '-C', repoDir, 'fetch', '-q', 'origin');
  mustRun('git', '-C', repoDir, 'merge', '-q', '--no-edit', 'origin/main');
  const secondHead = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();

  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`update publish: ${err.message}`);
  }
  await w39AssertCarrier(t, o, origin, assetBlob, secondHead, 'update after a merge');
});

// TestCarrierShallowDeliveredMergeLands is the deliver shape of code review:
// the carrier is at the WI's Wn, upstream moves, the WI merges it as M, and
// deliver pushes M to origin as the WI's feature branch
// (refs/remotes/origin/polyforge/<name> == HEAD, which deliver's
// deliveredHeadMismatch enforces). The upstream walk must still cut at the
// merge parent and the claim base, not treat the WI's own pushed line as
// upstream: pre-fix the walk was empty, the head itself became the shallow
// root, and the hub refused the update as non-fast-forward, so the carrier
// stayed at Wn and a re-claim lost every post-deliver commit. A further
// commit F on top of M must land too.
test('TestCarrierShallowDeliveredMergeLands', { timeout: 300_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_shallow_deliver');

  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID, { maxBlob: 1 << 20, maxTaskBlob: 1 << 20 });

  const origin = path.join(base, 'origin', 'app');
  w39Origin(origin, 2 << 20, 0);
  const assetBlob = w39ShallowAssetBlob(origin, 'streamlit_app.mp4');
  const claimBase = mustRun('git', '-C', origin, 'rev-parse', 'HEAD').trim();

  await mkTaskCapsule(o);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'app');
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work1.txt'), 'one\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'WI: work one');
  const wn = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();

  // The pre-deliver carrier: refs/pf-task/app is at the WI's Wn.
  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`carrier push before deliver: ${err.message}`);
  }
  {
    const carried = bareRefSHA(o.remoteURL, taskRefName('app'));
    assert.ok(carried.ok && carried.sha === wn, `carrier before deliver = ${JSON.stringify(carried.sha)} (${carried.ok}), want the WI head ${wn}`);
  }

  // Deliver: upstream moves, the WI merges it as M, and the feature branch is
  // pushed to origin (its remote-tracking ref becomes M).
  w39MoveUpstream(origin, 0);
  const upstreamNew = mustRun('git', '-C', origin, 'rev-parse', 'HEAD').trim();
  mustRun('git', '-C', repoDir, 'fetch', '-q', 'origin');
  mustRun('git', '-C', repoDir, 'merge', '-q', '--no-edit', 'origin/main');
  const m = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
  const branch = 'polyforge/' + path.basename(o.capsuleDir);
  mustRun('git', '-C', repoDir, 'update-ref', 'refs/remotes/origin/' + branch, m);

  // The carrier update after deliver must land M, with the merge parent and
  // the claim base as the cut, and M not rooted.
  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`carrier push after the delivered merge: ${err.message}`);
  }
  {
    const carried = bareRefSHA(o.remoteURL, taskRefName('app'));
    assert.ok(
      carried.ok && carried.sha === m,
      `carrier after the delivered merge = ${JSON.stringify(carried.sha)} (${carried.ok}), want the merge head ${m}: the WI's own pushed branch was treated as upstream, the head became the shallow root, and the update was refused (the carrier stays at ${wn})`,
    );
  }
  await w39AssertDeliveredCarrier(t, o, origin, assetBlob, m, claimBase, upstreamNew, 'after the delivered merge');

  // A further commit F on top of M (the branch already on origin at M) must
  // land too: every later carrier push of the WI must stay
  // fast-forwardable.
  fs.writeFileSync(path.join(repoDir, 'work2.txt'), 'two\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'WI: work two');
  const f = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`carrier push after F: ${err.message}`);
  }
  {
    const carried = bareRefSHA(o.remoteURL, taskRefName('app'));
    assert.ok(carried.ok && carried.sha === f, `carrier after F = ${JSON.stringify(carried.sha)} (${carried.ok}), want ${f}: the post-deliver commit is not durable`);
  }
  await w39AssertDeliveredCarrier(t, o, origin, assetBlob, f, claimBase, upstreamNew, 'after F');
});

/**
 * w39AssertDeliveredCarrier checks one carrier of the deliver shape: it names
 * head, its shallow roots are exactly the claim base and the new upstream
 * head (never a WI commit), the upstream-only asset blob is absent, and a
 * fresh origin clone restores head non-shallow with origin/main as an
 * ancestor.
 */
async function w39AssertDeliveredCarrier(
  t: TestContext,
  o: Opts,
  origin: string,
  assetBlob: string,
  head: string,
  claimBase: string,
  upstreamNew: string,
  phase: string,
): Promise<void> {
  const roots = w39ShallowRoots(o.remoteURL);
  const got = new Set(roots);
  for (const root of [claimBase, upstreamNew]) {
    assert.ok(got.has(root), `${phase}: shallow roots = ${JSON.stringify(roots)}, want ${root} among them: the cut missed the upstream boundary`);
  }
  assert.ok(!got.has(head), `${phase}: the head ${head} is a shallow root: the update is pushed parentless and refused non-fast-forward`);
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', assetBlob);
    if (r.ok) assert.fail(`${phase}: the hub holds the upstream-only asset blob ${assetBlob}: the upstream history was carried (${r.out.trim()})`);
  }
  const fresh = path.join(tempDir(t), 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const restored = await fetchTaskRefResult(o, fresh, 'app');
  if (restored.err || restored.sha !== head) {
    assert.fail(`${phase}: fetchTaskRef = ${JSON.stringify(restored.sha)}, ${restored.err?.message}; want ${head}`);
  }
  w39AssertRestoredAncestry(fresh, restored.sha);
}

/**
 * w39AssertCarrier checks one published carrier: it names head, its shallow
 * roots are upstream commits (no WI commit is a root), the upstream-only
 * asset blob is absent from the hub, and a fresh claim clone restores head
 * with origin/main as an ancestor and without becoming shallow.
 */
async function w39AssertCarrier(t: TestContext, o: Opts, origin: string, assetBlob: string, head: string, phase: string): Promise<void> {
  const carried = bareRefSHA(o.remoteURL, taskRefName('app'));
  assert.ok(carried.ok && carried.sha === head, `${phase}: carrier = ${JSON.stringify(carried.sha)} (${carried.ok}), want the WI head ${head}`);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'app');
  const wiCommits = mustRun('git', '-C', repoDir, 'rev-list', head, '--not', '--remotes=origin').split(/\s+/).filter((s) => s !== '');
  const roots = w39ShallowRoots(o.remoteURL);
  assert.ok(roots.length > 0, `${phase}: the carrier has no shallow root`);
  for (const root of roots) {
    for (const own of wiCommits) {
      assert.notEqual(root, own, `${phase}: shallow root ${root} is a WI commit; the cut must be at the upstream boundary`);
    }
  }
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', assetBlob);
    if (r.ok) assert.fail(`${phase}: the hub holds the upstream-only asset blob ${assetBlob}: the upstream history was carried (${r.out.trim()})`);
  }

  const fresh = path.join(tempDir(t), 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const restored = await fetchTaskRefResult(o, fresh, 'app');
  if (restored.err || restored.sha !== head) {
    assert.fail(`${phase}: fetchTaskRef = ${JSON.stringify(restored.sha)}, ${restored.err?.message}; want ${head}`);
  }
  w39AssertRestoredAncestry(fresh, restored.sha);
}
