// Port of internal/polyforge/gitops/w39_carrier_upstream_oversize_repro_test.go (polyforge#286 dev.29 D3b).
//
// Repro: the carrier ref (refs/pf-task/<name>) carries the task repo's WHOLE
// upstream history, so a large object that only the upstream history holds
// (skypilot's 21 MB streamlit_app.mp4, added and later deleted upstream)
// still has to be uploaded on the first carrier push. Against an aihub whose
// carrier blob cap is 16 MiB — the limit the WI reports from the field
// ("aihub: blob exceeds the 16777216-byte limit") — that push is refused, the
// repo is never carried, and a re-claim can only restore the origin's
// history: the WI's own commits are gone.
//
// The two tests are the failing oracle of the WI (the carrier must store only
// the WI's own commits, so an upstream-only asset cannot block it):
//
//   - TestW39UpstreamOversizeAssetBlocksCarrierPush reproduces the field
//     failure end to end through the real carrier lane and the production
//     aihub pre-receive hook.
//   - TestW39CarrierRefCarriesOnlyTheWorkItemsOwnCommits pins the mechanism
//     at this tree's own defaults (no size involved), in the owner-approved
//     safe-property form: no upstream-only blob and no commit below the WI
//     line's upstream boundary on the hub; boundary commits appear only as
//     shallow roots; and the restored clone is non-shallow with
//     origin/<default> as an ancestor of the restored head.
//
// Neither test asserts a cause or a fix shape; they assert only what the WI
// says must hold after the fix.

import { bareRefSHA, goOnPath, mkBare, mkHub, mkTaskCapsule, mustRun, run, setIdentity, taskOpts } from './helpers.ts';
import { w39Origin } from './w39-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DirRepos } from '@polyforge/pf-core/capsule';
import { commitPush, fetchTaskRef, taskRefName, type Opts } from '../../src/gitops/index.ts';

const noGo = !goOnPath && 'go is not on PATH (the hub is aihub\'s own Manager, conformance/go/d3bgitxval)';

/**
 * w39DeployedCarrierCap is the carrier blob cap of the aihub the WI reports
 * from the field (16 MiB: the event body is "aihub: blob exceeds the
 * 16777216-byte limit"). This tree's default carrier cap is larger
 * (capsule.MaxTaskBlobBytes, polyforge#158), so the test pins the deployed
 * value to reproduce the reported refusal with the shipped hook.
 */
const w39DeployedCarrierCap = 16 << 20;

/**
 * w39ClaimShape clones the origin into the capsule's repos/<name> (the
 * claim-time clone) and makes the WI's one own commit on top. Answers the
 * work head.
 */
function w39ClaimShape(o: Opts, origin: string, name: string): string {
  const repoDir = path.join(o.capsuleDir, DirRepos, name);
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'agent work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', "the WI's own work");
  return mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
}

/** fetchTaskRefResult is Go's (sha, err) pair of FetchTaskRef. */
async function fetchTaskRefResult(o: Opts, dir: string, name: string): Promise<{ sha: string; err: Error | null }> {
  try {
    return { sha: await fetchTaskRef(null, o, dir, name), err: null };
  } catch (err) {
    return { sha: '', err: err as Error };
  }
}

// The reported failure, end to end: publish a task repo whose upstream
// history holds a 21 MB asset (deleted upstream, absent from the WI's tree)
// against the deployed 16 MiB carrier cap. Expected: the carrier push lands
// the WI's head. Observed pre-fix: the hook refuses the whole push because
// the upstream-only asset is part of the history being carried, so
// refs/pf-task/skypilot never exists and nothing of the WI's work is durable.
test('TestW39UpstreamOversizeAssetBlocksCarrierPush', { timeout: 300_000, skip: noGo }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w39_oversize');

  // The production hook, baked by aihub's own Manager at the deployed cap.
  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID, { maxBlob: w39DeployedCarrierCap, maxTaskBlob: w39DeployedCarrierCap });

  const origin = path.join(base, 'origin', 'skypilot');
  w39Origin(origin, 21 << 20, 0);

  await mkTaskCapsule(o);
  const workHead = w39ClaimShape(o, origin, 'skypilot');

  const events: string[] = [];
  o.eventSink = (kind, body) => events.push(`${kind} ${JSON.stringify(body)}`);
  // The carrier failure never fails the chain publish (best-effort-loud):
  // reaching the assertions below is the point, the carrier is not.
  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`the carrier failure must not fail the chain publish: ${err.message}`);
  }

  const got = bareRefSHA(o.remoteURL, taskRefName('skypilot'));
  if (!got.ok) {
    assert.fail(
      `the carrier ref ${taskRefName('skypilot')} does not exist after the publish: the WI's own commit ${workHead} is not durable, a re-claim restores only the origin (carrier events: ${JSON.stringify(events)})`,
    );
  }
  assert.equal(got.sha, workHead, `the carrier names ${got.sha}, want the WI's own head ${workHead} (carrier events: ${JSON.stringify(events)})`);
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', workHead);
    if (!r.ok) assert.fail(`the hub does not hold the WI's own commit ${workHead} (${r.out})`);
  }

  // The re-claim half of the WI's acceptance: a fresh clone of the origin
  // (what a resume starts from) must read the WI's head back from the
  // carrier.
  const fresh = path.join(base, 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const carried = await fetchTaskRefResult(o, fresh, 'skypilot');
  if (carried.err) assert.fail(`fetchTaskRef after the failed carrier push: ${carried.err.message}`);
  assert.equal(
    carried.sha,
    workHead,
    `a re-claim reads the carried head ${JSON.stringify(carried.sha)}, want the WI's own head ${workHead}: resume restores only the origin and loses the WI's commits (carrier events: ${JSON.stringify(events)})`,
  );
});

// The mechanism, at this tree's own defaults and with no size games: the
// carrier ref must store only the WI's own commits, so the hub must hold no
// upstream-only blob and no commit below the WI line's upstream boundary.
// The boundary (claim-base) commit appears only as a shallow root, never as
// carried history.
test('TestW39CarrierRefCarriesOnlyTheWorkItemsOwnCommits', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w39_shallow');
  mkBare(o.remoteURL, false);

  const origin = path.join(base, 'origin', 'skypilot');
  const upstreamHead = w39Origin(origin, 4096, 3);
  // The root commit introduced the asset; the next commits deleted it and
  // moved upstream. Both the asset blob and everything below the claim base
  // must stay off the hub.
  const assetCommit = mustRun('git', '-C', origin, 'rev-list', '--max-parents=0', 'HEAD').trim();
  const assetBlob = mustRun('git', '-C', origin, 'rev-parse', assetCommit + ':streamlit_app.mp4').trim();
  const boundaryParent = mustRun('git', '-C', origin, 'rev-parse', upstreamHead + '^').trim();

  await mkTaskCapsule(o);
  const workHead = w39ClaimShape(o, origin, 'skypilot');

  {
    const { err } = await commitPush(null, o, 'boundary');
    if (err) assert.fail(`publish: ${err.message}`);
  }
  const carried = bareRefSHA(o.remoteURL, taskRefName('skypilot'));
  if (!carried.ok) assert.fail(`the carrier ref ${taskRefName('skypilot')} does not exist after the publish`);
  assert.equal(carried.sha, workHead, `the carrier names ${carried.sha}, want the WI's own head ${workHead}`);

  // Recast oracle (owner-approved): no upstream-only blob on the hub.
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', assetBlob);
    if (r.ok) assert.fail(`the hub holds the upstream-only asset blob ${assetBlob}: the carrier still carries the task repo's upstream history (${r.out.trim()})`);
  }
  // No commit below the WI line's upstream boundary on the hub.
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', boundaryParent);
    if (r.ok) {
      assert.fail(`the hub holds ${boundaryParent}, a commit below the upstream boundary ${upstreamHead}: the carrier still carries upstream history (${r.out.trim()})`);
    }
  }
  // The boundary commit itself is present, but only as the shallow root.
  {
    const r = run('git', '--git-dir', o.remoteURL, 'cat-file', '-e', upstreamHead);
    if (!r.ok) assert.fail(`the hub lacks the boundary commit ${upstreamHead} (${r.out.trim()})`);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(o.remoteURL, 'shallow'), 'utf8');
  } catch (err) {
    assert.fail(`read the hub shallow file: ${String(err)}`);
  }
  const roots = raw.split(/\s+/).filter((s) => s !== '');
  assert.ok(roots.length === 1 && roots[0] === upstreamHead, `carrier shallow roots = ${JSON.stringify(roots)}, want [the upstream boundary ${upstreamHead}]`);

  // The resume half: a fresh origin clone (what a re-claim starts from) reads
  // the WI head back, stays non-shallow and keeps origin/main as an ancestor
  // of the restored head.
  const fresh = path.join(base, 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const restored = await fetchTaskRefResult(o, fresh, 'skypilot');
  if (restored.err || restored.sha !== workHead) {
    assert.fail(`a re-claim reads the carried head ${JSON.stringify(restored.sha)}, ${restored.err?.message}; want the WI's own head ${workHead}`);
  }
  const shallow = mustRun('git', '-C', fresh, 'rev-parse', '--is-shallow-repository').trim();
  assert.equal(shallow, 'false', `the restored clone is shallow (is-shallow-repository=${shallow}): resume loses its ancestry to origin`);
  const r = run('git', '-C', fresh, 'merge-base', '--is-ancestor', 'origin/main', restored.sha);
  if (!r.ok) {
    assert.fail(`origin/main is not an ancestor of the restored head ${restored.sha} (${r.out.trim()}): deliver and review cannot merge-base against it`);
  }
});
