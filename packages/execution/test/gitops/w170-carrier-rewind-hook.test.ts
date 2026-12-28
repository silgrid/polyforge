// Against the production pre-receive hook.

import { bareRefSHA, mkHub, mkTaskCapsule, mkTaskRepoWithWork, mustRun, setIdentity, taskOpts } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DirRepos } from '../../src/gitops/layout.ts';
import { CarrierAlerts, commitPush, type Opts } from '../../src/gitops/index.ts';
import { EventCarrierPushFailed, EventTaskRefDiverged, taskRefName } from '../../src/gitops/gitops.ts';


function w170RealHookHub(o: Opts, base: string): void {
  o.remoteURL = mkHub(path.join(base, 'hubdata'), o.workItemID);
}

// An amended work commit has the same content under a new SHA: the carrier moves to it and nothing is raised.
test('TestW170CarrierRewindLandsThroughRealAihubHook', { timeout: 300_000 }, async (t) => {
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

// Unrelated work on the origin commit is not a rewind: the stale carrier's paths are gone, so it is kept and the divergence
// raised once, not on every publish.
test('TestW170CarrierForeignRewriteRefusedAndAlertedOnce', { timeout: 300_000 }, async (t) => {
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
  let body: Record<string, unknown> = {};
  o.eventSink = (kind, b) => {
    events.push(kind);
    body = b;
  };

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
  assert.deepEqual([body.repo, body.ref], ['demo', taskRefName('demo')]);

  {
    const { err } = await commitPush(null, o, 'observe: foreign again');
    if (err) assert.fail(`second publish: ${err.message}`);
  }
  assert.equal(events.length, 2, `a persisting divergence re-raised ${JSON.stringify(events)}, want exactly the first pair`);
});
