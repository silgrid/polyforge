// Port of the scene and materialize tests of internal/polyforge/runtime (polyforge#286 dev.29 D1f):
// scene_seal_test.go, reclaim_capsule_test.go, epic_children_test.go, materialize_test.go,
// materialize_set_test.go, materialize_shared_test.go, rendered_definitions_test.go and the scene half of
// w429_contract_reclaim_test.go and w433_user_lanes_test.go. Where Go drives Start (D1d) the claim here is
// claimScene / materialize over a job of the same wi; the target-branch record an epic's claim writes first (D1a's
// fixTargetBranch) is written by the test host.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChildrenJSON, EpicResumeJSON, TargetBranchJSON } from '../../src/capsule/index.ts';
import { asPfError } from '@polyforge/kernel';
import { ContractVersion, SourceInstalled, SourceWorkspace, contentHash, laneDirs, loadStrict, readDefinition, splitFrontmatter } from '@polyforge/pf-core/workflow';
import { commitPush } from '../../src/gitops/index.ts';
import {
  RelMaterializeMarker, epicChildrenProvider, materializationComplete, materialize, prepareCapsule, sealReadOnly,
  stageCheckedLane,
} from '../../src/runtime/scene/index.ts';
import { materializeBundle, stageLane, writeTo } from '../../src/runtime/scene/materialize.ts';
import type { JobCore } from '../../../pf-engine/src/runtime/state/index.ts';
import {
  FakeHub, claimScene, definition, git, makeHubRepo, newJob, newRuntime, repoRoot, tempDir, testHost,
  unseal, workItem, write, writeLane,
} from './helpers.ts';

// --- scene_seal_test.go ---

test('TestSealReadOnlyKeepsExecutableBits', { timeout: 30_000 }, async (t) => {
  const root = tempDir(t);
  const exe = path.join(root, 'bin', 'tool');
  write(exe, '#!/bin/sh\nexit 0\n', 0o755);
  const plain = path.join(root, 'data.txt');
  write(plain, 'data\n', 0o644);
  await sealReadOnly(root);
  for (const [p, want] of [[root, 0o555], [path.dirname(exe), 0o555], [exe, 0o555], [plain, 0o444]] as const) {
    assert.equal(fs.statSync(p).mode & 0o777, want, `sealed ${p}`);
  }
  assert.equal(spawnSync(exe).status, 0, 'a sealed executable still runs');
  unseal(root);
});

test('TestSealReadOnlyHardlinkedExecutableStaysRunnable', { timeout: 30_000 }, async (t) => {
  const root = tempDir(t);
  const tool = path.join(root, 'sealed', 'bin', 'tool');
  write(tool, '#!/bin/sh\nexit 0\n', 0o755);
  await sealReadOnly(path.join(root, 'sealed'));
  fs.mkdirSync(path.join(root, 'copied'));
  const linked = path.join(root, 'copied', 'tool');
  fs.linkSync(tool, linked);
  assert.equal(spawnSync(linked).status, 0, 'a hard link of a sealed executable still runs');
  unseal(root);
});

// --- reclaim_capsule_test.go ---

function reclaimJob(t: TestContext, wi: string): JobCore {
  const base = tempDir(t);
  const j = newJob(base, wi);
  j.git.secret = 'push-secret';
  return j;
}

test('TestPrepareCapsuleReclaimQuarantinesGitDirAndPushes', { timeout: 60_000 }, async (t) => {
  const { r } = newRuntime(tempDir(t));
  const j = reclaimJob(t, 'wi_reclaim_gd');
  const bare = makeHubRepo(path.join(path.dirname(j.capsuleDir), '..', 'hub.git'));
  j.git.remoteURL = bare;
  await prepareCapsule(r, null, j);
  write(path.join(j.capsuleDir, 'first.txt'), 'f\n');
  const first = await commitPush(null, j.git, 'publish');
  assert.ok(first.err === null && first.pushed, `first publish: ${String(first.err)}`);
  const remoteTip = git(bare, '--git-dir=' + bare, 'rev-parse', 'refs/heads/main').trim();
  git(j.capsuleDir, 'commit', '-q', '--allow-empty', '-m', 'local-only');
  const j2 = newJob(path.dirname(path.dirname(j.capsuleDir)), j.wi);
  Object.assign(j2.git, { ...j.git });
  j2.sessionFingerprint = 'fp-new';
  await prepareCapsule(r, null, j2);
  assert.equal(git(j2.capsuleDir, 'rev-parse', 'HEAD').trim(), remoteTip, 'never the stale git-dir reused');
  const sib = (p: string) => fs.readdirSync(path.dirname(p)).filter((n) => n.startsWith(path.basename(p) + '.quarantined.'));
  assert.equal(sib(j.git.gitDir).length, 1, 'the old git-dir is quarantined beside the original');
  assert.equal(sib(j.capsuleDir).length, 1, 'the old worktree is quarantined');
  write(path.join(j2.capsuleDir, 'next.txt'), 'n\n');
  const next = await commitPush(null, j2.git, 'after re-claim');
  assert.ok(next.err === null && next.pushed, `push after re-claim: ${String(next.err)}`);
});

test('TestPrepareCapsuleCloneFailurePublishedRefusesInit', { timeout: 60_000 }, async (t) => {
  const { r } = newRuntime(tempDir(t));
  const j = reclaimJob(t, 'wi_clone_fail');
  const bare = makeHubRepo(path.join(tempDir(t), 'hub.git'));
  j.git.remoteURL = bare;
  await prepareCapsule(r, null, j);
  write(path.join(j.capsuleDir, 'p.txt'), 'p\n');
  assert.equal((await commitPush(null, j.git, 'publish')).err, null);
  const objs = path.join(bare, 'objects');
  for (const e of fs.readdirSync(objs)) if (e !== 'info' && e !== 'pack') fs.rmSync(path.join(objs, e), { recursive: true });
  for (const p of fs.readdirSync(path.join(objs, 'pack'))) fs.rmSync(path.join(objs, 'pack', p));
  const j2 = reclaimJob(t, 'wi_clone_fail');
  j2.git.remoteURL = bare;
  const err = await prepareCapsule(r, null, j2).then(() => null, (e: unknown) => e);
  assert.equal(asPfError(err)?.code, 'DAEMON-516');
  assert.ok(!fs.existsSync(path.join(j2.capsuleDir, '.git')), 'no local init for a WI with published progress');
});

test('TestPrepareCapsuleCloneFailureRefusesInit', { timeout: 60_000 }, async (t) => {
  for (const [name, remote] of [['transport', 'http://127.0.0.1:1/wi.git'], ['absent', path.join(tempDir(t), 'absent.git')]] as const) {
    await t.test(name, { timeout: 30_000 }, async (st) => {
      const { r } = newRuntime(tempDir(st));
      const j = reclaimJob(st, 'wi_clone_' + name);
      j.git.remoteURL = remote;
      const err = await prepareCapsule(r, null, j).then(() => null, (e: unknown) => e);
      assert.equal(asPfError(err)?.code, 'DAEMON-516');
      assert.ok(!fs.existsSync(j.capsuleDir), 'no capsule is initialised on a failed clone');
    });
  }
});

test('TestPrepareCapsuleNoRemoteRefusesLoudly', { timeout: 30_000 }, async (t) => {
  const { r } = newRuntime(tempDir(t));
  const j = reclaimJob(t, 'wi_fresh');
  j.git.remoteURL = '';
  const pe = asPfError(await prepareCapsule(r, null, j).then(() => null, (e: unknown) => e));
  assert.equal(pe?.code, 'DAEMON-516');
  assert.match(pe!.detail, /no remote URL/);
  assert.match(pe!.detail, /refusing a local init/);
});

// --- epic_children_test.go ---

function epicRig(t: TestContext) {
  const dir = tempDir(t);
  const lanes = path.join(dir, 'lanes');
  writeLane(lanes, 'plain-lane', ['a', 'sync']);
  writeLane(lanes, 'epic-lane', ['a', 'sync'], 'epic: true\nchildren_branch: "epic/{seq}"\nresume_reset: sync\n');
  const hub = new FakeHub();
  const { r } = newRuntime(dir, { workflowsDir: lanes }, hub);
  const host = testHost(r);
  // D1a's fixTargetBranch: an epic's own record (checkout, no target), written by its first claim
  host.fixTargetBranch = async (j) => {
    const p = path.join(j.capsuleDir, TargetBranchJSON);
    if (j.bundleName === 'epic-lane' && !fs.existsSync(p)) write(p, JSON.stringify({ checkout: `epic/${j.item!.seq}` }) + '\n');
    return '';
  };
  const claim = async (wi: string, bundle: string, seq: number): Promise<JobCore> => {
    const j = newJob(dir, wi, { bundleName: bundle, item: workItem({ id: wi, project: 'proj', seq, slug: `polyforge#${seq}` }) });
    await materialize(r, host, null, j);
    return j;
  };
  return { dir, lanes, hub, r, host, claim };
}

const child = (id: string, seq: number, attrs: Record<string, unknown> | null = null) =>
  workItem({ id, project: 'proj', slug: `polyforge#${seq}`, seq, status: 'wrapped', attrs });

test('TestEpicClaimSnapshot', { timeout: 60_000 }, async (t) => {
  const g = epicRig(t);
  const landing = { state: 'landed_on_target', target: 'epic/3', repos: [{ repo: 'app', pr: 'https://example/pr/11' }] };
  g.hub.children.set('wi_epic3', [child('wi_c2', 2), child('wi_c1', 1, { integration: landing })]);
  const j = await g.claim('wi_epic3', 'epic-lane', 3);
  const read = () => fs.readFileSync(path.join(j.capsuleDir, ChildrenJSON), 'utf8');
  const raw1 = read();
  const snap = JSON.parse(raw1);
  assert.equal(snap.version, 1);
  assert.equal(snap.children.length, 2);
  assert.deepEqual([snap.children[0].id, snap.children[0].slug, snap.children[0].status], ['wi_c1', 'polyforge#1', 'wrapped']);
  assert.deepEqual(snap.children[0].landing, landing, 'the landing record is the hub\'s verbatim');
  assert.equal(snap.children[1].landing, null);
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, EpicResumeJSON)), 'the first claim orders no resume');
  await g.claim('wi_epic3', 'epic-lane', 3);
  assert.equal(read(), raw1, 'an unchanged re-claim keeps the snapshot byte for byte');
  g.hub.children.get('wi_epic3')!.push(child('wi_c3', 4));
  await g.claim('wi_epic3', 'epic-lane', 3);
  const snap2 = JSON.parse(read());
  assert.equal(snap2.version, 2);
  assert.equal(snap2.children.length, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(j.capsuleDir, EpicResumeJSON), 'utf8')), { reset_from: 'sync', snapshot_version: 2 });
  const plain = await g.claim('wi_plain', 'plain-lane', 9);
  assert.ok(!fs.existsSync(path.join(plain.capsuleDir, ChildrenJSON)), 'a non-epic claim writes no snapshot');
  // the driver's running re-check reads the children as they stand (AgentStartInput.epicChildren)
  const provider = await epicChildrenProvider(g.r, j);
  assert.ok(provider);
  assert.deepEqual((await provider())!.map((c) => c.id), ['wi_c1', 'wi_c2', 'wi_c3']);
  assert.equal(await epicChildrenProvider(g.r, plain), null);
});

test('TestEpicClaimSnapshotLaneReadFailureKeepsTheReset', { timeout: 60_000 }, async (t) => {
  const g = epicRig(t);
  g.hub.children.set('wi_epic5', [child('wi_c1', 1)]);
  const j = await g.claim('wi_epic5', 'epic-lane', 5);
  const read = () => fs.readFileSync(path.join(j.capsuleDir, ChildrenJSON), 'utf8');
  const raw1 = read();
  g.hub.children.get('wi_epic5')!.push(child('wi_c2', 2));
  g.r.cfg.workflowsDir = path.join(g.lanes, 'gone');
  await assert.rejects(g.claim('wi_epic5', 'epic-lane', 5), /epic-lane/);
  assert.equal(read(), raw1, 'the refused claim advanced nothing');
  g.r.cfg.workflowsDir = g.lanes;
  await g.claim('wi_epic5', 'epic-lane', 5);
  const snap = JSON.parse(read());
  assert.equal(snap.version, 2);
  assert.equal(snap.children.length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(j.capsuleDir, EpicResumeJSON), 'utf8')), { reset_from: 'sync', snapshot_version: 2 });
});

// --- materialize_test.go / materialize_set_test.go / materialize_shared_test.go ---

/** pristineBundle: materialize_test.go's demo lane (prose, a fragment var, a CRLF step definition). */
function pristineBundle(t: TestContext): string {
  const dir = tempDir(t);
  write(path.join(dir, 'demo-bundle', 'README.md'), '# demo-bundle\n');
  write(path.join(dir, 'demo-bundle', 'fragments', 'note.md'), 'a long note\n');
  write(path.join(dir, 'demo-bundle', 'workflow.yaml'),
    `contract: ${ContractVersion}\nname: demo-bundle\ndescription: test lane demo-bundle\nsteps:\n  - { id: step, vars_files: { note: fragments/note.md } }\n`);
  write(path.join(dir, 'demo-bundle', 'steps', 'step.md'), definition('step', 'note').replaceAll('\n', '\r\n'));
  return dir;
}

async function claimWith(t: TestContext, wfDir: string, wi: string): Promise<{ j: JobCore; r: ReturnType<typeof newRuntime>['r']; host: ReturnType<typeof testHost> }> {
  const dir = tempDir(t);
  const { r } = newRuntime(dir, { workflowsDir: wfDir });
  const host = testHost(r);
  const j = newJob(dir, wi, { bundleName: 'demo-bundle', item: workItem({ id: wi, project: 'proj' }) });
  j.git.remoteURL = makeHubRepo(path.join(dir, 'remotes', wi + '.git'));
  j.lane = await stageCheckedLane(r, host, wi, 'proj', 'demo-bundle');
  await claimScene(r, host, j);
  return { j, r, host };
}

const marker = (capDir: string) => JSON.parse(fs.readFileSync(path.join(capDir, RelMaterializeMarker), 'utf8'));

test('TestMaterializeNeverVerifiesContent', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  fs.appendFileSync(path.join(wf, 'demo-bundle', 'workflow.yaml'), '# tampered too\n');
  const { j } = await claimWith(t, wf, 'wi_dig2');
  assert.ok(fs.existsSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml')));
});

test('TestMaterializeSetCompleteShape', { timeout: 60_000 }, async (t) => {
  const { j } = await claimWith(t, pristineBundle(t), 'wi_f7a');
  const want = ['workflows/_rendered/step.md', 'workflows/demo-bundle/README.md', 'workflows/demo-bundle/fragments/note.md',
    'workflows/demo-bundle/steps/step.md', 'workflows/demo-bundle/workflow.yaml'];
  for (const rel of want) assert.ok(fs.existsSync(path.join(j.capsuleDir, rel)), `${rel} materialized`);
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, '.pi', 'agents')), 'no .pi/agents discovery copy');
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, 'agents')), 'no second agents/ copy');
  const m = marker(j.capsuleDir);
  assert.equal(m.bundle_name, 'demo-bundle');
  assert.equal(m.contract, ContractVersion);
  assert.equal(m.source, SourceInstalled);
  assert.equal(m.content_hash, contentHash(j.capsuleDir, m.targets));
  assert.deepEqual(m.targets, want);
  assert.ok(fs.readFileSync(path.join(j.capsuleDir, '.gitignore'), 'utf8').split('\n').includes('/sync/'));
});

test('TestMaterializeSetTornSnapshotRebuilt', { timeout: 60_000 }, async (t) => {
  const { j, r, host } = await claimWith(t, pristineBundle(t), 'wi_f7c');
  fs.rmSync(path.join(j.capsuleDir, RelMaterializeMarker));
  fs.rmSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml'));
  await materializeBundle(r, host, j);
  assert.ok(fs.existsSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml')), 'rebuilt');
  assert.equal(marker(j.capsuleDir).bundle_name, 'demo-bundle');
  assert.ok(await materializationComplete(r, j));
  fs.rmSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'steps', 'step.md'));
  assert.ok(!(await materializationComplete(r, j)), 'a missing target fails the gate');
  await materializeBundle(r, host, j);
  assert.ok(await materializationComplete(r, j));
});

test('TestMaterializeSetAdoptsPreG4Capsule', { timeout: 60_000 }, async (t) => {
  const { j, r, host } = await claimWith(t, pristineBundle(t), 'wi_f7d');
  write(path.join(j.capsuleDir, 'agents', 'step.md'), 'old copy\n');
  const mp = path.join(j.capsuleDir, RelMaterializeMarker);
  fs.rmSync(mp);
  write(mp, JSON.stringify({ bundle_name: 'demo-bundle', adapters: ['pi'], targets: ['agents/step.md', 'workflows/demo-bundle/workflow.yaml'], completed_at: '2026-10-01T00:00:00Z' }), 0o444);
  assert.ok(await materializationComplete(r, j), 'a pre-G4 marker with its targets on disk validates');
  fs.rmSync(mp);
  write(mp, JSON.stringify({ bundle_name: 'other-bundle', targets: ['agents/step.md'] }), 0o444);
  assert.ok(!(await materializationComplete(r, j)), 'a marker for another bundle fails the gate');
  await materializeBundle(r, host, j);
  assert.equal(marker(j.capsuleDir).bundle_name, 'demo-bundle');
  assert.ok(await materializationComplete(r, j));
});

test('TestMaterializeBundleWithoutStepsStillCopiesWorkflowTree', { timeout: 60_000 }, async (t) => {
  const dir = tempDir(t);
  write(path.join(dir, '_shared', 'steps', 'close.md'), definition('close'));
  write(path.join(dir, 'demo-bundle', 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo-bundle\ndescription: test lane demo-bundle\nsteps:\n  - { id: close }\n`);
  const { j, r } = await claimWith(t, dir, 'wi_f7nos');
  assert.ok(fs.existsSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml')));
  assert.deepEqual(marker(j.capsuleDir).targets, ['workflows/_rendered/close.md', 'workflows/_shared/steps/close.md', 'workflows/demo-bundle/workflow.yaml']);
  assert.ok(await materializationComplete(r, j));
});

test('TestMaterializeSetCarriesSharedSteps', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  write(path.join(wf, '_shared', 'steps', 'deliver.md'), 'deliver it\n');
  const { j } = await claimWith(t, wf, 'wi_shared');
  const rel = 'workflows/_shared/steps/deliver.md';
  assert.equal(fs.readFileSync(path.join(j.capsuleDir, rel), 'utf8'), 'deliver it\n');
  assert.ok(marker(j.capsuleDir).targets.includes(rel));
});

test('TestSharedDirIsNotABundle', { timeout: 30_000 }, async (t) => {
  const wf = pristineBundle(t);
  fs.mkdirSync(path.join(wf, '_shared', 'steps'), { recursive: true });
  const dir = tempDir(t);
  const { r } = newRuntime(dir, { workflowsDir: wf });
  const host = testHost(r);
  await assert.rejects(stageCheckedLane(r, host, 'wi_s', 'proj', '_shared'), /not a workflow bundle/);
  await assert.rejects(materializeBundle(r, host, newJob(dir, 'wi_s', { bundleName: '_shared' })), /not a workflow bundle/);
});

/** treeFiles: every regular file under trees (relative to root), keyed by slash path, less the skip subtree. */
function treeFiles(root: string, trees: string[], skip = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const tree of trees) {
    const walkDir = (d: string): void => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkDir(p);
        else if (e.isFile()) {
          const rel = path.relative(root, p);
          if (skip === '' || !rel.startsWith(skip + '/')) out.set(rel, createHash('sha256').update(fs.readFileSync(p)).digest('hex'));
        }
      }
    };
    walkDir(path.join(root, tree));
  }
  return out;
}

const sorted = (m: Map<string, string>) => [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

test('TestMaterializeLeavesOutSharedScriptsTests', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  for (const [rel, body] of Object.entries({
    '_shared/steps/deliver.md': 'deliver it\n', '_shared/scripts/run.py': "print('run')\n", '_shared/scripts/pfstep/__init__.py': '',
    '_shared/scripts/tests/test_x.py': 'import unittest\n', '_shared/scripts/tests/testdata/x.json': '{}\n',
    '_shared/tests/keep.md': 'kept\n', 'demo-bundle/scripts/tests/keep.py': 'kept = True\n',
  })) write(path.join(wf, rel), body);
  const { j } = await claimWith(t, wf, 'wi_notests');
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, 'workflows', '_shared', 'scripts', 'tests')));
  const want = new Map([...treeFiles(wf, ['demo-bundle', '_shared'], '_shared/scripts/tests')].map(([k, v]) => ['workflows/' + k, v]));
  assert.deepEqual(sorted(treeFiles(j.capsuleDir, ['workflows/demo-bundle', 'workflows/_shared'])), sorted(want));
  const onDisk = treeFiles(j.capsuleDir, ['workflows/demo-bundle', 'workflows/_shared', 'workflows/_rendered']);
  assert.deepEqual([...marker(j.capsuleDir).targets].sort(), [...onDisk.keys()].sort(), 'the marker vouches for exactly the files on disk');
});

test('TestStagedLaneFromTheReleaseTreeLeavesOutOnlyScriptsTests', { timeout: 60_000 }, async (t) => {
  const builtin = path.join(repoRoot, 'workflows');
  assert.ok(fs.existsSync(path.join(builtin, '_shared', 'scripts', 'tests')), 'the fixture this test needs');
  const { r } = newRuntime(tempDir(t), { workflowsDir: builtin });
  const st = await stageLane(testHost(r), 'proj', 'develop');
  const out = tempDir(t);
  await writeTo(st, out);
  assert.deepEqual(sorted(treeFiles(out, ['develop', '_shared'])), sorted(treeFiles(builtin, ['develop', '_shared'], '_shared/scripts/tests')));
});

// --- rendered_definitions_test.go ---

test('TestMaterializeWritesRenderedStepDefinitions', { timeout: 120_000 }, async (t) => {
  const builtin = path.join(repoRoot, 'workflows');
  const principles = fs.readFileSync(path.join(builtin, '_shared', 'principles.md'), 'utf8');
  const placeholder = /\{\{[a-z][a-z0-9_]*\}\}/g;
  let sawDevelopBuild = false;
  for (const src of laneDirs(builtin)) {
    const name = path.basename(src);
    await t.test(name, { timeout: 60_000 }, async (st) => {
      const dir = tempDir(st);
      const { r } = newRuntime(dir, { workflowsDir: builtin });
      const j = newJob(dir, 'wi_rendered', { bundleName: name });
      await materializeBundle(r, testHost(r), j);
      const laneDir = path.join(j.capsuleDir, 'workflows', name);
      const lane = loadStrict(laneDir);
      for (const s of lane.steps) {
        const raw = fs.readFileSync(path.join(j.capsuleDir, 'workflows', '_rendered', s.id + '.md'));
        assert.deepEqual(raw.toString('utf8').match(placeholder), null, `${s.id}: unexpanded placeholders`);
        const fm = splitFrontmatter(raw);
        assert.ok(fm.ok, `${s.id}: frontmatter`);
        const def = readDefinition(laneDir, s.id, s.vars, s.params);
        assert.equal(Buffer.from(fm.body ?? new Uint8Array()).toString('utf8').trim(), typeof def.body === 'string' ? def.body : Buffer.from(def.body).toString('utf8'));
        if (name === 'develop' && s.id === 'build') {
          sawDevelopBuild = true;
          assert.ok(raw.toString('utf8').includes(principles.trim()), 'principles.md carried in full');
        }
      }
    });
  }
  assert.ok(sawDevelopBuild, 'develop/build was checked');
});

// --- w429_contract_reclaim_test.go (the scene half; the driver's contract block is D2's) ---

test('TestW429ReclaimKeepsAnOldContractSnapshotBlocked', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  const dir = tempDir(t);
  const remote = makeHubRepo(path.join(dir, 'remotes', 'wi_w429old.git'));
  const work = tempDir(t);
  git(work, 'init', '-q', '-b', 'main');
  const front = fs.readFileSync(path.join(wf, 'demo-bundle', 'workflow.yaml'), 'utf8').replace(`contract: ${ContractVersion}\n`, 'contract: 4\n');
  const old = '---\n' + front + '---\n\n# demo-bundle\n';
  write(path.join(work, 'workflows', 'demo-bundle', 'workflow.md'), old);
  write(path.join(work, 'workflows', 'demo-bundle', 'steps', 'step.md'), fs.readFileSync(path.join(wf, 'demo-bundle', 'steps', 'step.md')));
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'an old-contract lane snapshot');
  git(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
  const { r } = newRuntime(dir, { workflowsDir: wf });
  const host = testHost(r);
  const j = newJob(dir, 'wi_w429old', { bundleName: 'demo-bundle', item: workItem({ id: 'wi_w429old', project: 'proj' }) });
  j.git.remoteURL = remote;
  j.lane = await stageCheckedLane(r, host, j.wi, 'proj', 'demo-bundle');
  await claimScene(r, host, j);
  assert.equal(fs.readFileSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.md'), 'utf8'), old, 'the chain\'s old snapshot is kept');
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml')), 'the station\'s lane is never laid over it');
  const m = marker(j.capsuleDir);
  assert.equal(m.contract, 4);
  assert.equal(m.bundle_name, 'demo-bundle');
  assert.ok(m.targets.length > 0);
});

// polyforge#286 dev.30 PARKKEY: a chain whose snapshot a newer pf wrote (a key this pf does not know, nothing else
// wrong) is kept like one of another contract version, so the start parks it kind contract and a resume parks it again.
test('a re-claim keeps a snapshot whose only defects are unknown keys', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  const dir = tempDir(t);
  const remote = makeHubRepo(path.join(dir, 'remotes', 'wi_newer.git'));
  const work = tempDir(t);
  git(work, 'init', '-q', '-b', 'main');
  fs.cpSync(path.join(wf, 'demo-bundle'), path.join(work, 'workflows', 'demo-bundle'), { recursive: true });
  const p = path.join(work, 'workflows', 'demo-bundle', 'workflow.yaml');
  const newer = fs.readFileSync(p, 'utf8').replace('{ id: step,', '{ id: step, newer_key: x,');
  assert.ok(newer.includes('newer_key: x'));
  fs.writeFileSync(p, newer);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', "a newer pf's lane snapshot");
  git(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
  const { r } = newRuntime(dir, { workflowsDir: wf });
  const host = testHost(r);
  const j = newJob(dir, 'wi_newer', { bundleName: 'demo-bundle', item: workItem({ id: 'wi_newer', project: 'proj' }) });
  j.git.remoteURL = remote;
  j.lane = await stageCheckedLane(r, host, j.wi, 'proj', 'demo-bundle');
  await claimScene(r, host, j);
  assert.equal(fs.readFileSync(path.join(j.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml'), 'utf8'), newer, "the chain's snapshot is kept");
  assert.equal(marker(j.capsuleDir).contract, ContractVersion);
});

test('TestW429ClaimMaterializesTheCheckedLane', { timeout: 60_000 }, async (t) => {
  const wf = pristineBundle(t);
  const dir = tempDir(t);
  const { r } = newRuntime(dir, { workflowsDir: wf });
  const host = testHost(r);
  const stage = await stageCheckedLane(r, host, 'wi_w429stage', 'proj', 'demo-bundle');
  assert.ok(stage);
  fs.rmSync(path.join(wf, 'demo-bundle'), { recursive: true });
  await assert.rejects(host.checkBundle('wi_x', 'proj', 'demo-bundle'), /WFC-123/);
  const j = newJob(dir, 'wi_w429stage', { bundleName: 'demo-bundle', lane: stage });
  await materializeBundle(r, host, j);
  assert.equal(marker(j.capsuleDir).contract, ContractVersion);
  const j2 = newJob(dir, 'wi_w429replay', { bundleName: 'demo-bundle' });
  await assert.rejects(materializeBundle(r, host, j2), /WFC-123/);
});

// --- w433_user_lanes_test.go (the scene half; the dispatch-time candidates are D1d's compose) ---

function w433Rig(t: TestContext) {
  const builtin = tempDir(t);
  write(path.join(builtin, '_shared', 'principles.md'), 'Built-in principles.\n');
  writeLane(builtin, 'other-lane', ['fix']);
  const wss: Record<string, string> = {};
  for (const p of ['pa', 'pb', 'pc']) {
    wss[p] = path.join(tempDir(t), 'ws-' + p);
    fs.mkdirSync(wss[p]!, { recursive: true });
  }
  const dir = tempDir(t);
  const { r } = newRuntime(dir, { workflowsDir: builtin });
  const host = testHost(r, wss);
  const userLane = (ws: string, id: string, cand: string): string => {
    const d = path.join(ws, '.polyforge', 'workflows', 'demo-bundle');
    write(path.join(d, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo-bundle\ndescription: test lane demo-bundle\nsteps:\n  - { id: ${id}, model_candidates: [${cand}] }\n`);
    write(path.join(d, 'steps', id + '.md'), definition(id) + '{{principles}}\n');
    return d;
  };
  const start = async (wi: string, project: string): Promise<JobCore> => {
    const j = newJob(dir, wi, { project, bundleName: 'demo-bundle', item: workItem({ id: wi, project }) });
    j.git.remoteURL = makeHubRepo(path.join(dir, 'remotes', wi + '.git'));
    j.lane = await stageCheckedLane(r, host, wi, project, 'demo-bundle');
    await claimScene(r, host, j);
    return j;
  };
  return { builtin, wss, r, host, userLane, start };
}

test('TestW433EachWorkspaceRunsItsOwnUserLane', { timeout: 60_000 }, async (t) => {
  const g = w433Rig(t);
  const dirA = g.userLane(g.wss.pa!, 'alpha', 'pi:prov/a');
  g.userLane(g.wss.pb!, 'beta', 'pi:prov/b');
  const a = await g.start('wi_w433a', 'pa');
  const b = await g.start('wi_w433b', 'pb');
  for (const [j, step, other] of [[a, 'alpha', 'beta'], [b, 'beta', 'alpha']] as const) {
    const lane = loadStrict(path.join(j.capsuleDir, 'workflows', 'demo-bundle'));
    assert.ok(lane.steps.some((s) => s.id === step) && !lane.steps.some((s) => s.id === other), `${j.wi} runs its own workspace's lane`);
    assert.ok(fs.existsSync(path.join(j.capsuleDir, 'workflows', '_shared', 'principles.md')), 'the built-in shared tree is snapshotted');
    const m = marker(j.capsuleDir);
    assert.equal(m.source, SourceWorkspace);
    assert.equal(m.content_hash, contentHash(j.capsuleDir, m.targets));
    assert.equal(m.contract, ContractVersion);
  }
  const before = marker(a.capsuleDir);
  const yaml = path.join(dirA, 'workflow.yaml');
  fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace('pi:prov/a', 'pi:prov/edited'));
  assert.ok(!fs.readFileSync(path.join(a.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml'), 'utf8').includes('pi:prov/edited'), 'the edit never reaches the snapshot');
  assert.equal(contentHash(a.capsuleDir, before.targets), before.content_hash);
  const a2 = await g.start('wi_w433a2', 'pa');
  assert.ok(fs.readFileSync(path.join(a2.capsuleDir, 'workflows', 'demo-bundle', 'workflow.yaml'), 'utf8').includes('pi:prov/edited'), 'the next claim snapshots the edited lane');
});

test('TestW433WorkspaceWithoutTheLaneRefusesTheClaim', { timeout: 60_000 }, async (t) => {
  const g = w433Rig(t);
  g.userLane(g.wss.pa!, 'alpha', 'pi:prov/a');
  const pe = asPfError(await g.start('wi_w433c', 'pc').then(() => null, (e: unknown) => e));
  assert.equal(pe?.code, 'DAEMON-414');
  assert.match(pe!.detail, /WFC-123 the work item's lane demo-bundle is not in this daemon's lane set/);
  assert.ok(pe!.detail.includes(path.join(g.wss.pc!, '.polyforge', 'workflows')), 'the refusal names the workspace\'s user lanes');
});

test('TestW433UserLaneNeverShadowsABuiltin', { timeout: 60_000 }, async (t) => {
  const g = w433Rig(t);
  writeLane(g.builtin, 'demo-bundle', ['builtin-step']);
  g.userLane(g.wss.pa!, 'alpha', 'pi:prov/a');
  const s = await g.start('wi_w433s', 'pa');
  const lane = loadStrict(path.join(s.capsuleDir, 'workflows', 'demo-bundle'));
  assert.ok(lane.steps.some((x) => x.id === 'builtin-step') && !lane.steps.some((x) => x.id === 'alpha'));
  assert.equal(marker(s.capsuleDir).source, SourceInstalled);
});


