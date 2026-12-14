// Port of internal/polyforge/gitops/w170_carrier_rewind_repro_test.go (polyforge#286 dev.29 D3b).
//
// Repro. After a rewind re-executes the work and rewrites the task repo's
// commits, the carrier ref on the hub still names the superseded tip. The
// next publish must reconcile this work item's own carrier (move it to the
// worktree's current head), not fail non-fast-forward on every step and leave
// the resume copy on the abandoned history.

import { bareRefSHA, mkBare, mkTaskCapsule, mkTaskRepoWithWork, mustRun, setIdentity, taskOpts } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { DirRepos } from '../../src/gitops/layout.ts';
import { CarrierAlerts, commitPush } from '../../src/gitops/index.ts';
import { taskRefName } from '../../src/gitops/gitops.ts';

// The fixture is the shape: a task repo whose head was carried once, then a
// rewind rewrote that commit (same work content, new SHA), so the hub's
// carrier tip is no longer an ancestor of the head the worktree now
// publishes. The carrier must end at the rewritten head.
test('TestW170CarrierSelfHealsRewrittenTipAfterRewind', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w170');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'demo');
  const publishedHead = mkTaskRepoWithWork(o.capsuleDir, 'demo', path.join(base, 'origin'));

  {
    const { err } = await commitPush(null, o, 'observe: v1');
    if (err) assert.fail(`first commitPush: ${err.message}`);
  }
  {
    const got = bareRefSHA(o.remoteURL, taskRefName('demo'));
    assert.ok(got.ok && got.sha === publishedHead, `carrier before the rewind = ${JSON.stringify(got.sha)} (${got.ok}), want ${publishedHead}`);
  }

  // The rewind: the step re-executes and rewrites the work commit. The
  // content is preserved (only the commit message changes here), so the
  // hub's old tip and the new head carry the same work; only the history
  // shape differs — the old tip is no longer an ancestor of the new head.
  mustRun('git', '-C', repoDir, 'commit', '-q', '--amend', '-m', 'repo work (rewind rewrite)');
  const rewrittenHead = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
  assert.notEqual(rewrittenHead, publishedHead, 'fixture: the rewind must rewrite the commit SHA');

  o.carrierAlerts = new CarrierAlerts();
  const events: string[] = [];
  o.eventSink = (kind) => events.push(kind);

  // The next publish rides the chain push as usual; the carrier lane must
  // land the rewritten head on the hub's refs/pf-task/<repo>.
  {
    const { err } = await commitPush(null, o, 'observe: v2 after rewind');
    if (err) assert.fail(`commitPush after the rewind must not fail the chain publish: ${err.message}`);
  }
  const got = bareRefSHA(o.remoteURL, taskRefName('demo'));
  assert.ok(
    got.ok && got.sha === rewrittenHead,
    `carrier after the rewind = ${JSON.stringify(got.sha)} (${got.ok}), want the worktree head ${rewrittenHead} (events: ${JSON.stringify(events)})`,
  );
});
