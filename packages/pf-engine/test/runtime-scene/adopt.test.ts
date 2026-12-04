// Port of internal/polyforge/runtime/adopt_test.go (polyforge#286 dev.29 D1f): the staging of an exported capsule
// chain (stageAdopt) and the claim that grafts it into the new work item's empty chain (adoptStaged). The chain is
// Go's: d1f_vectors_test.go TestD1FExportChain runs the Go pause path and `git bundle create --all` of the hub repo
// (the shape a v0.2 export has), and records Go's own staging answer and the tree its graft published — the TS
// adoption must answer and publish the same. The Go tests drive Start (D1d); here the claim is claimScene (the clone,
// the graft, the materialize), and "ends blocked" is the claim's own refusal.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { asPfError } from '@polyforge/pf-core/errors';
import { marshal } from '@polyforge/pf-core/contract';
import { ExecutionJSON } from '@polyforge/pf-core/capsule';
import {
  AdoptChainNotEmpty, AdoptInfo, AdoptLaneMismatch, AdoptLaneUnfit, AdoptNotQueued, adoptSeams, stageAdopt,
  sweepAdoptResidue,
} from '../../src/runtime/scene/index.ts';
import type { RuntimeCore } from '../../src/runtime/state/index.ts';
import {
  FakeHub, claimScene, git, gitOK, hubRef, makeHubRepo, newJob, newRuntime, repoRoot, tempDir, testHost, workItem,
  writeLane, type TestHost,
} from './helpers.ts';

interface Export {
  bundle: string;
  head: string;
  task_head: string;
  wip: string;
  origin: string;
  lanes: string;
  lane: string;
  repo: string;
  old: string;
  new: string;
  stage_info: Record<string, unknown>;
  graft_tree: string;
  graft_execution: string;
}

let exported: Promise<Export> | null = null;

/** The Go-made export (once per run). */
function goExport(): Promise<Export> {
  exported ??= (async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'd1f-export-'));
    const r = spawnSync('go', ['test', '-count=1', '-run', '^TestD1FExportChain$', './internal/polyforge/runtime/'], {
      cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off', PF_D1F_EXPORT_OUT: out }, timeout: 280_000,
    });
    if (r.status !== 0) throw new Error(`go test TestD1FExportChain: ${r.stdout}${r.stderr}`);
    return JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8')) as Export;
  })();
  return exported;
}

interface Rig {
  dir: string;
  r: RuntimeCore;
  hub: FakeHub;
  host: TestHost;
  ex: Export;
  hubRepo: string;
  events: Record<string, unknown>[];
}

/** rig: a runtime over the export's lane set, the adopting ticket queued at the hub, its empty hub repo. */
async function rig(t: import('node:test').TestContext, workflowsDir?: string): Promise<Rig> {
  const ex = await goExport();
  const dir = tempDir(t);
  const events: Record<string, unknown>[] = [];
  const { r, hub } = newRuntime(dir, {
    workflowsDir: workflowsDir ?? ex.lanes,
    eventTap: (wi, kind, body) => {
      if (wi === ex.new && kind === 'capsule_adopted') events.push(body);
    },
  });
  hub.items.set(ex.new, workItem({ id: ex.new, project: 'proj', status: 'queued' }));
  const hubRepo = makeHubRepo(path.join(dir, 'remotes', ex.new + '.git'));
  return { dir, r, hub, host: testHost(r), ex, hubRepo, events };
}

function newItem(ex: Export, bundle = ''): ReturnType<typeof workItem> {
  return workItem({ id: ex.new, project: 'proj', status: 'queued', bundle_name: bundle === '' ? null : bundle });
}

function claimJob(g: Rig, bundle?: string) {
  return newJob(g.dir, g.ex.new, {
    bundleName: bundle ?? g.ex.lane,
    item: newItem(g.ex),
    repos: [{ name: g.ex.repo, url: g.ex.origin }],
    git: {
      workItemID: g.ex.new, capsuleDir: path.join(g.dir, 'capsules', g.ex.new), gitDir: path.join(g.dir, 'git', g.ex.new + '.git'),
      remoteURL: g.hubRepo, username: g.ex.new, secret: 'sess',
    },
  });
}

function storePath(g: Rig): string {
  return path.join(g.r.cfg.dataDir!, 'adopt', g.ex.new + '.git');
}

function reason(err: unknown): [string, Record<string, unknown>] {
  const pe = asPfError(err);
  assert.ok(pe, `want a typed refusal, got ${String(err)}`);
  const extra = pe.extra ? (JSON.parse(pe.extra.text) as Record<string, unknown>) : {};
  return [pe.code + ' ' + String(extra.reason ?? ''), extra];
}

async function refusal(p: Promise<unknown>): Promise<[string, Record<string, unknown>]> {
  try {
    await p;
  } catch (e) {
    return reason(e);
  }
  assert.fail('must refuse');
}

/** assertAdopted: adopt_test.go's assertAdopted, plus Go's graft tree and execution record byte for byte. */
function assertAdopted(g: Rig, j: ReturnType<typeof claimJob>): void {
  const { ex } = g;
  const head = git(j.capsuleDir, 'rev-parse', 'HEAD').trim();
  assert.ok(gitOK(j.capsuleDir, 'merge-base', '--is-ancestor', ex.head, head), 'the capsule head continues the adopted chain');
  const x = JSON.parse(fs.readFileSync(path.join(j.capsuleDir, ExecutionJSON), 'utf8'));
  assert.equal(x.work_item_id, ex.new);
  assert.equal(x.capsule_id, 'cap_' + ex.new);
  assert.equal(x.current_step, 'review');
  assert.equal(x.version, 7);
  assert.equal(x.steps.build.status, 'done');
  const main = hubRef(g.hubRepo, 'refs/heads/main');
  assert.ok(gitOK(g.hubRepo, '--git-dir=' + g.hubRepo, 'merge-base', '--is-ancestor', ex.head, main), 'the hub chain carries the adopted head');
  // the graft is the hub commit over the staged head: Go's tree, Go's execution record
  const graft = git(g.hubRepo, '--git-dir=' + g.hubRepo, 'rev-list', '--first-parent', '--parents', 'refs/heads/main')
    .split('\n').map((l) => l.trim().split(' ')).find((f) => f.length === 2 && f[1] === ex.head)?.[0];
  assert.ok(graft, 'a commit over the staged head');
  assert.equal(git(g.hubRepo, '--git-dir=' + g.hubRepo, 'rev-parse', graft + '^{tree}').trim(), ex.graft_tree, 'the graft tree is Go\'s');
  assert.equal(git(g.hubRepo, '--git-dir=' + g.hubRepo, 'show', graft + ':' + ExecutionJSON).trim(), ex.graft_execution);
  assert.equal(hubRef(g.hubRepo, 'refs/pf-task/' + ex.repo), ex.task_head);
  assert.equal(hubRef(g.hubRepo, 'refs/pf-wip/' + ex.repo), ex.wip);
  const repo = path.join(j.capsuleDir, 'repos', ex.repo);
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), ex.task_head, 'the task repo stands on the carried head');
  assert.match(git(repo, 'status', '--porcelain'), /\?\? wip\.txt/, 'the uncommitted work is back');
  assert.ok(!fs.existsSync(storePath(g)), 'the store is gone once the hub holds the chain');
}

/** derived: a chain whose main gains one commit edited by edit(worktree) — carriers left out. */
function derived(g: Rig, edit: (wt: string) => void): string {
  const wt = path.join(g.dir, 'derive');
  git(g.dir, 'clone', '-q', '-b', 'main', g.ex.bundle, wt);
  edit(wt);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'derived');
  const bundle = path.join(g.dir, 'derived.bundle');
  git(wt, 'bundle', 'create', '-q', bundle, 'main');
  return bundle;
}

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
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('contract: 1', 'contract: 2'));
  });
  const [got, extra] = await refusal(stageAdopt(g.r, g.host, null, newItem(g.ex), bundle));
  assert.equal(got, 'DAEMON-409 ' + AdoptLaneUnfit);
  assert.equal(extra.contract, 2);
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
  assert.equal(got, 'DAEMON-409 ' + AdoptNotQueued);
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
  assert.equal(got, 'DAEMON-409 ' + AdoptNotQueued);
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
  j.repos = [];
  await claimScene(g.r, g.host, j);
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, ExecutionJSON)), 'no execution record the chain did not carry');
  assert.ok(gitOK(g.hubRepo, '--git-dir=' + g.hubRepo, 'merge-base', '--is-ancestor', info.head, hubRef(g.hubRepo, 'refs/heads/main')));
});
