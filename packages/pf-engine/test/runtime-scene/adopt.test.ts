// Port of internal/polyforge/runtime/adopt_test.go (polyforge#286 dev.29 D1f): the staging of an exported capsule
// chain (stageAdopt) and the claim that grafts it into the new work item's empty chain (adoptStaged). The chain is
// Go's: d1f_vectors_test.go TestD1FExportChain ran the Go pause path and `git bundle create --all` of the hub repo
// (the shape a v0.2 export has), and recorded Go's own staging answer and the tree its graft published (frozen in
// conformance/tables/d1f-adopt-export.json) — the TS adoption must answer and publish the same. The Go tests drive Start (D1d); here the claim is claimScene (the clone,
// the graft, the materialize), and "ends blocked" is the claim's own refusal.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { marshal } from '@polyforge/pf-core/contract';
import { ExecutionJSON } from '@polyforge/pf-core/capsule';
import { ContractVersion } from '@polyforge/pf-core/workflow';
import {
  AdoptChainNotEmpty, AdoptInfo, AdoptLaneMismatch, AdoptLaneUnfit, AdoptNotInPreparation, adoptSeams, stageAdopt,
  sweepAdoptResidue,
} from '../../src/runtime/scene/index.ts';
import { claimScene, git, gitOK, hubRef, tempDir, workItem, writeLane } from './helpers.ts';
import { assertAdopted, claimJob, derived, newItem, refusal, rig, storePath } from './adoptrig.ts';

test('TestStageAdoptRegistersTheExportedChain', { timeout: 300_000 }, async (t) => {
  const g = await rig(t);
  const info = await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  assert.equal(marshal(AdoptInfo, info), JSON.stringify(g.ex.stage_info), 'the staging answer is Go\'s');
  const store = storePath(g);
  assert.equal(git(store, '--git-dir=' + store, 'rev-parse', 'refs/heads/main').trim(), g.ex.head);
  git(store, '--git-dir=' + store, 'fsck', '--connectivity-only');
  assert.deepEqual(fs.readdirSync(path.dirname(store)), [g.ex.new + '.git'], 'no staging residue');
});

test('TestStageAdoptRefusals', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  const lanes2 = tempDir(t);
  writeLane(lanes2, g.ex.lane, ['build', 'verify']);
  g.r.cfg.workflowsDir = lanes2;
  let [got, extra] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneUnfit);
  assert.deepEqual(extra.missing_steps, ['review']);
  assert.equal(extra.lane, g.ex.lane);
  g.r.cfg.workflowsDir = tempDir(t);
  [got] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneUnfit, 'an uninstalled lane');
  g.r.cfg.workflowsDir = g.ex.lanes;
  [got, extra] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex, 'other-lane'), g.ex.bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneMismatch);
  assert.equal(extra.bound_lane, 'other-lane');
  const junk = path.join(g.dir, 'junk.bundle');
  fs.writeFileSync(junk, 'not a bundle\n');
  for (const p of [junk, 'relative/chain.bundle', path.join(g.dir, 'absent.bundle')]) {
    [got] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), p));
    assert.equal(got, 'DAEMON-400 ', `bundle ${p}`);
  }
  assert.ok(!fs.existsSync(storePath(g)), 'a refused staging registers nothing');
  assert.deepEqual(fs.readdirSync(path.join(g.r.cfg.dataDir!, 'adopt')), [], 'a refused staging leaves nothing behind');
});

test('TestStageAdoptRefusesAnotherContractSnapshot', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  const bundle = derived(g, (wt) => {
    const p = path.join(wt, 'workflows', g.ex.lane, 'workflow.yaml');
    fs.chmodSync(p, 0o644);
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/^contract: \d+$/m, `contract: ${ContractVersion + 1}`));
  });
  const [got, extra] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneUnfit);
  assert.equal(extra.contract, ContractVersion + 1);
});

test('TestClaimAdoptsTheStagedChain', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assertAdopted(g, j);
  assert.equal(g.events.length, 1);
  assert.equal(g.events[0]!.source_work_item, g.ex.old);
  assert.equal(g.events[0]!.head, g.ex.head);
  assert.deepEqual(g.events[0]!.task_refs, [g.ex.repo]);
  // a second staging is refused: the work item is held here now
  g.r.jobs.set(g.ex.new, j);
  const [got] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptNotInPreparation);
});

test('TestClaimRefusesToAdoptOverHistory', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const other = path.join(g.dir, 'other');
  git(g.dir, 'init', '-q', '-b', 'main', other);
  git(other, 'commit', '-q', '--allow-empty', '-m', "someone else's step 1");
  git(other, 'push', '-q', g.hubRepo, 'main');
  const before = hubRef(g.hubRepo, 'refs/heads/main');
  const [got] = await refusal(claimScene(g.r, g.host, claimJob(g)));
  assert.equal(got, 'DAEMON-409 ' + AdoptChainNotEmpty);
  assert.equal(hubRef(g.hubRepo, 'refs/heads/main'), before, 'the refused adoption never moves the hub chain');
  assert.ok(fs.existsSync(storePath(g)), 'the store stays');
});

test('TestClaimFinishesAnAdoptionCutAfterThePublish', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const orig = adoptSeams.pushRefs;
  t.after(() => {
    adoptSeams.pushRefs = orig;
  });
  adoptSeams.pushRefs = async () => {
    adoptSeams.pushRefs = orig; // one failure, then the real push
    throw new Error('injected carrier push failure');
  };
  await assert.rejects(claimScene(g.r, g.host, claimJob(g)), /pushing the task-repo carriers/);
  assert.ok(gitOK(g.hubRepo, '--git-dir=' + g.hubRepo, 'cat-file', '-e', g.ex.head + '^{commit}'), 'the chain reached the hub first');
  assert.equal(hubRef(g.hubRepo, 'refs/pf-task/' + g.ex.repo), '', 'no carrier reached the hub');
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assertAdopted(g, j);
});

test('TestClaimReadoptsAfterAFailedPublish', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const orig = adoptSeams.publish;
  t.after(() => {
    adoptSeams.publish = orig;
  });
  adoptSeams.publish = async () => {
    adoptSeams.publish = orig;
    return { sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: new Error('injected publish failure') };
  };
  await assert.rejects(claimScene(g.r, g.host, claimJob(g)), /publishing the adopted chain/);
  assert.equal(hubRef(g.hubRepo, 'refs/heads/main'), '', 'nothing reached the hub');
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assertAdopted(g, j);
});

test('TestStageAdoptRereadsTheHubOnTheActor', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  g.hub.items.set(g.ex.new, workItem({ id: g.ex.new, project: 'proj', status: 'running' }));
  const [got] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptNotInPreparation);
  assert.ok(g.host.calls.includes('call ' + g.ex.new), 'the re-read runs on the actor');
  assert.ok(!fs.existsSync(storePath(g)), 'nothing staged');
});

test('TestStageAdoptReplacementNeverLeavesAPartialStore', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const store = storePath(g);
  const orig = adoptSeams.rename;
  t.after(() => {
    adoptSeams.rename = orig;
  });
  adoptSeams.rename = async (from, to) => {
    if (to === store && path.basename(from).startsWith('.staging-')) throw new Error('injected rename failure');
    return orig(from, to);
  };
  await assert.rejects(stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle), /injected rename failure/);
  adoptSeams.rename = orig;
  assert.equal(git(store, '--git-dir=' + store, 'rev-parse', 'refs/heads/main').trim(), g.ex.head, 'the old store is back whole');
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  await sweepAdoptResidue(g.r.cfg.dataDir!);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), [g.ex.new + '.git']);
});

test('TestClaimRetiresTheStoreByRename', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const orig = adoptSeams.remove;
  t.after(() => {
    adoptSeams.remove = orig;
  });
  adoptSeams.remove = async () => {
    throw new Error('injected removal failure');
  };
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assertAdopted(g, j);
  const ents = fs.readdirSync(path.join(g.r.cfg.dataDir!, 'adopt'));
  assert.equal(ents.length, 1);
  assert.ok(ents[0]!.startsWith('.'), `a dot-named leftover: ${ents.join(', ')}`);
  await sweepAdoptResidue(g.r.cfg.dataDir!);
  assert.deepEqual(fs.readdirSync(path.join(g.r.cfg.dataDir!, 'adopt')), []);
});

// Go: the graft's hub writes see no shared deadline (the lanes bound each call). TS: they run under the claim's
// own signal, which is the one claimScene passes (null here), never a timeout signal of the graft's own.
test('TestClaimGraftWritesCarryNoSharedDeadline', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
  const seen: (AbortSignal | null)[] = [];
  const { publish, pushRefs } = adoptSeams;
  t.after(() => {
    Object.assign(adoptSeams, { publish, pushRefs });
  });
  adoptSeams.publish = (signal, o, msg) => {
    seen.push(signal);
    return publish(signal, o, msg);
  };
  adoptSeams.pushRefs = (signal, o, store, refs) => {
    seen.push(signal);
    return pushRefs(signal, o, store, refs);
  };
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assertAdopted(g, j);
  assert.deepEqual(seen, [null, null]);
});

test('TestClaimRefusesAnotherLaneThanTheStagedChain', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  const lanes = tempDir(t);
  fs.cpSync(g.ex.lanes, lanes, { recursive: true });
  writeLane(lanes, 'other-lane', ['build', 'review']);
  g.r.cfg.workflowsDir = lanes;
  const bundle = derived(g, (wt) => {
    const p = path.join(wt, 'capsule.json');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(`"bundle_name": "${g.ex.lane}"`, '"bundle_name": "other-lane"'));
  });
  const info = await stageAdopt(g.r, g.host, null, newItem(g.ex), bundle);
  assert.equal(info.lane, 'other-lane');
  const [got, extra] = await refusal(claimScene(g.r, g.host, claimJob(g)));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneMismatch);
  assert.equal(extra.bound_lane, g.ex.lane);
  assert.equal(extra.lane, 'other-lane');
  assert.equal(hubRef(g.hubRepo, 'refs/heads/main'), '', 'nothing reaches the hub');
  assert.ok(fs.existsSync(storePath(g)), 'the store stays');
});

test('TestAdoptAChainWithoutAnExecutionRecord', { timeout: 120_000 }, async (t) => {
  const g = await rig(t);
  const bundle = derived(g, (wt) => fs.rmSync(path.join(wt, ExecutionJSON)));
  const info = await stageAdopt(g.r, g.host, null, newItem(g.ex), bundle);
  assert.equal(info.current_step, '');
  assert.equal(info.workflow_status, '');
  assert.deepEqual(info.steps_done, []);
  const j = claimJob(g);
  await claimScene(g.r, g.host, j);
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, ExecutionJSON)), 'no execution record the chain did not carry');
  assert.ok(gitOK(g.hubRepo, '--git-dir=' + g.hubRepo, 'merge-base', '--is-ancestor', info.head, hubRef(g.hubRepo, 'refs/heads/main')));
});
