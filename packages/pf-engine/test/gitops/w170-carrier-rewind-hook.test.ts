// Port of internal/polyforge/gitops/w170_carrier_rewind_hook_test.go (polyforge#286 dev.29 D3b).
//
// Against the REAL aihub pre-receive hook. The repro test pins the carrier
// end state on a hub without hooks; this file pins that the production hook
// accepts the daemon's lease-guarded replace of a same-line rewind, while
// foreign content is still refused and the divergence alert is raised once
// per job instead of on every publish.

import { bareRefSHA, goOnPath, mkHub, mkTaskCapsule, mkTaskRepoWithWork, mustRun, setIdentity, taskOpts } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DirRepos } from '@polyforge/pf-core/capsule';
import { CarrierAlerts, commitPush, EventCarrierPushFailed, EventTaskRefDiverged, taskRefName, type Opts } from '../../src/gitops/index.ts';

const noGo = !goOnPath && 'go is not on PATH (the hub is aihub\'s own Manager, conformance/go/d3bgitxval)';

/**
 * w170RealHookHub provisions the WI's bare repo through aihub's own Manager,
 * so the fixture runs the shipped pre-receive hook.
 */
function w170RealHookHub(o: Opts, base: string): void {
  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID);
}

// The #159 shape, on the production hook: publish, amend the carried work
// commit (same content, new SHA), publish again. The carrier must move to
// the rewritten head and the successful reconcile must raise no event.
test('TestW170CarrierRewindLandsThroughRealAihubHook', { timeout: 300_000, skip: noGo }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w170_hook');
  w170RealHookHub(o, base);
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

  mustRun('git', '-C', repoDir, 'commit', '-q', '--amend', '-m', 'repo work (rewind rewrite)');
  const rewrittenHead = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
  assert.notEqual(rewrittenHead, publishedHead, 'fixture: the rewind must rewrite the commit SHA');

  o.carrierAlerts = new CarrierAlerts();
  const events: string[] = [];
  o.eventSink = (kind) => events.push(kind);

  {
    const { err } = await commitPush(null, o, 'observe: v2 after rewind');
    if (err) assert.fail(`commitPush after the rewind: ${err.message}`);
  }
  const got = bareRefSHA(o.remoteURL, taskRefName('demo'));
  assert.ok(
    got.ok && got.sha === rewrittenHead,
    `carrier after the rewind = ${JSON.stringify(got.sha)} (${got.ok}), want the rewritten head ${rewrittenHead} (events: ${JSON.stringify(events)})`,
  );
  assert.equal(events.length, 0, `a successful rewind reconcile raised ${JSON.stringify(events)}, want no events`);
});

// Foreign content is not a rewind: reset the task repo to the origin commit
// and commit unrelated work. The stale carrier's paths are gone, so the
// containment gate must keep it, raise carrier_push_failed +
// task_ref_diverged once, and stay quiet on the next publish.
test('TestW170CarrierForeignRewriteRefusedAndAlertedOnce', { timeout: 300_000, skip: noGo }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_w170_foreign');
  w170RealHookHub(o, base);
  await mkTaskCapsule(o);
  const repoDir = path.join(o.capsuleDir, DirRepos, 'demo');
  const publishedHead = mkTaskRepoWithWork(o.capsuleDir, 'demo', path.join(base, 'origin'));
  {
    const { err } = await commitPush(null, o, 'observe: v1');
    if (err) assert.fail(`first commitPush: ${err.message}`);
  }

  mustRun('git', '-C', repoDir, 'reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(repoDir, 'other.txt'), 'foreign work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'foreign work');

  o.carrierAlerts = new CarrierAlerts();
  const events: string[] = [];
  o.eventSink = (kind) => events.push(kind);

  {
    const { err } = await commitPush(null, o, 'observe: foreign');
    if (err) assert.fail(`a rejected carrier must not fail the chain publish: ${err.message}`);
  }
  assert.equal(
    bareRefSHA(o.remoteURL, taskRefName('demo')).sha,
    publishedHead,
    `foreign rewrite moved the carrier, want it kept at ${publishedHead}`,
  );
  assert.ok(
    events.length === 2 && events[0] === EventCarrierPushFailed && events[1] === EventTaskRefDiverged,
    `events = ${JSON.stringify(events)}, want [${EventCarrierPushFailed} ${EventTaskRefDiverged}]`,
  );

  {
    const { err } = await commitPush(null, o, 'observe: foreign again');
    if (err) assert.fail(`second publish: ${err.message}`);
  }
  assert.equal(events.length, 2, `a persisting divergence re-raised ${JSON.stringify(events)}, want exactly the first pair`);
});
