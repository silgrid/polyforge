// capsulefiles.test.ts — the capsule's runtime-state files a claim writes
// (polyforge#286 dev.29 D1a): the Go tests of recall.go, memorypolicy.go,
// stepmodes.go (w36), skipsteps.go (w521) and targetbranch.go (w80, epic),
// ported by name. The Go tests drive materialize (D1f), which calls these
// writers; the ports call the writer on a capsule dir carrying the lane
// snapshot materialize would have copied.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LiveState } from '../../../settings/src/index.ts';
import { Plan, loadWorkspaceYAML, type WorkspaceConfig } from '../../../workspace/src/index.ts';
import { LaneSet, type Lane } from '@polyforge/pf-core/workflow';
import { defaultMemoryPolicy } from '../../../memory/src/index.ts';
import { recallQuery, recallTopK as recallTopKOf, writeMemoryPolicy, writeRecalledMemories } from '../../../memory/index.ts';
import { asPfError } from '@polyforge/kernel';
import type { api } from '../../../contract/index.ts';
import { fixTargetBranch, writeSkippedSteps, writeStepModes, type LaneReads } from '../../../workspace/index.ts';
import { StateRunning, jobFromRecord, newRuntimeCore, type JobCore, type RecalledMemory, type RuntimeCore } from '../../src/runtime/state/index.ts';
import { fakeHub } from './hub.ts';
import { tmp } from './tmp.ts';
import { writeLane, writeLaneUnchecked } from './lane.ts';

const T = { timeout: 30_000 };


function job(wi: string, capsuleDir: string, bundle = '', item: api.WorkItem | null = null): JobCore {
  const j = jobFromRecord({ work_item_id: wi } as never);
  Object.assign(j, { project: 'proj', state: StateRunning, capsuleDir, bundleName: bundle, item });
  return j;
}

// ---------------------------------------------------------------------------
// recall.go

function recallItem(id: string, type: string, excerpt: string): RecalledMemory {
  return { id, type, title: 't-' + id, excerpt };
}

async function startWithRecall(wi: string, seam: ((q: string, p: string, k: number) => Promise<RecalledMemory[]>) | null): Promise<string> {
  const item = { id: wi, project_id: 'prj_rc', project: 'proj', goal: 'fix the flaky retry ladder', content: 'background about the flaky provider retry ladder', labels: null } as unknown as api.WorkItem;
  const r = newRuntimeCore({ dataDir: tmp(), memoryRecall: seam, recallTopK: 10 }, fakeHub({ [wi]: item }));
  const cap = tmp();
  // the claim's job carries the claim answer's snapshot; a missing one is read back from the hub
  await writeRecalledMemories(r, job(wi, cap, '', wi === 'wi_rc2' ? null : item));
  return join(cap, 'runtime-state', 'recalled-memories.json');
}

test('TestRecalledMemoriesSnapshotShape', T, async () => {
  let got: [string, string, number] = ['', '', 0];
  const path = await startWithRecall('wi_rc1', async (q, p, k) => {
    got = [q, p, k];
    return [recallItem('mem_1', 'experience.debug', 'first lesson text'), recallItem('mem_2', 'rule.process', 'second lesson text')];
  });
  const snap = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(snap.work_item_id, 'wi_rc1');
  assert.deepEqual(got, ['fix the flaky retry ladder', 'prj_rc', 10]);
  assert.equal(snap.query, got[0]);
  assert.equal(snap.top_k, 10);
  assert.deepEqual(snap.items[0], { id: 'mem_1', type: 'experience.debug', title: 't-mem_1', excerpt: 'first lesson text' });
  assert.equal(snap.items.length, 2);
  assert.equal(snap.notice, undefined);
  assert.ok(snap.created_at);
  assert.equal(statSync(path).mode & 0o777, 0o644);
});

test('TestRecalledMemoriesDegradations', T, async () => {
  let snap = JSON.parse(readFileSync(await startWithRecall('wi_rc2', async () => {
    throw new Error('aihub unreachable');
  }), 'utf8'));
  assert.deepEqual(snap.items, []);
  assert.equal(snap.notice, 'memory search failed: aihub unreachable');
  snap = JSON.parse(readFileSync(await startWithRecall('wi_rc3', async () => []), 'utf8'));
  assert.deepEqual(snap.items, []);
  assert.equal(snap.notice, 'no memories matched the claim query');
});

test('TestRecalledMemoriesNilSeamWritesNothing', T, async () => {
  assert.equal(existsSync(await startWithRecall('wi_rc4', null)), false);
});

test('the recall top-K: configured, defaulted to 10, bounded at 50', T, () => {
  const k = (recallTopK: number) => recallTopKOf(newRuntimeCore({ recallTopK }, fakeHub()));
  assert.deepEqual([k(0), k(-3), k(7), k(50), k(99)], [10, 10, 7, 50, 50]);
});

test('TestRecallQuery', T, () => {
  assert.equal(recallQuery('  fix the retry ladder ', null), 'fix the retry ladder');
  assert.equal(recallQuery('修复重试阶梯', ['runtime', 'claim']), '修复重试阶梯 runtime claim');
  assert.equal(recallQuery('', null), '');
});

// ---------------------------------------------------------------------------
// memorypolicy.go

function policyRuntime(ws: string, entries: Map<string, { record: string[] | null; skip: string[] | null }> | null): RuntimeCore {
  const plan = Plan.build([{ workspace: ws, projects: ['proj'] }]);
  const live = new LiveState(plan, '', 0n, 0n);
  if (entries) live.setMemoryPolicy(new Map([[ws, entries]]));
  return newRuntimeCore({ dataDir: tmp(), live }, fakeHub());
}

test('TestClaimWritesMemoryPolicy', T, async () => {
  const ws = tmp();
  const cap1 = tmp();
  await writeMemoryPolicy(policyRuntime(ws, null), job('wi_mp1', cap1));
  const read = (cap: string) => JSON.parse(readFileSync(join(cap, 'runtime-state', 'memory-policy.json'), 'utf8'));
  assert.deepEqual(read(cap1), defaultMemoryPolicy());
  const r = policyRuntime(ws, new Map([['default', { record: ['a'], skip: ['b'] }], ['proj', { record: ['c'], skip: null }]]));
  const cap2 = tmp();
  await writeMemoryPolicy(r, job('wi_mp2', cap2));
  const doc = read(cap2);
  assert.deepEqual(doc, { record: ['a', 'c'], skip: ['b'] });
  r.cfg.live!.setMemoryPolicy(null);
  assert.deepEqual(read(cap2), doc);
});

// ---------------------------------------------------------------------------
// stepmodes.go (w36), skipsteps.go (w521)

/** A capsule whose workflows/ carries lane bundle (what materialize copies), and the yaml loader over ws. */
function claimScene(ws: string, bundle: string, front: string): { cap: string; load: (p: string) => Promise<WorkspaceConfig | null> } {
  const cap = tmp();
  writeLane(join(cap, 'workflows'), bundle, front);
  return { cap, load: async () => loadWorkspaceYAML(ws) };
}

function writeYaml(ws: string, text: string): void {
  writeFileSync(join(ws, '.polyforge.yaml'), text);
}

const modesOf = (cap: string) => JSON.parse(readFileSync(join(cap, 'runtime-state', 'step-modes.json'), 'utf8'));

test('TestW36StepModesFrozenAtFirstClaim', T, async () => {
  const ws = tmp();
  const lane = 'steps:\n  - { id: a }\n  - { id: b, human_mergeable: true }\n';
  writeYaml(ws, 'steps:\n  proj:\n    b: { by: human }\n');
  const on = claimScene(ws, 'demo-human', lane);
  await writeStepModes(job('wi_w36on', on.cap, 'demo-human'), on.load);
  assert.deepEqual(modesOf(on.cap), { b: 'human' });
  assert.equal(readFileSync(join(on.cap, 'runtime-state', 'step-modes.json'), 'utf8'), '{"b":"human"}\n');
  writeYaml(ws, 'steps:\n  proj:\n    default: { models: [pi:a/one] }\n');
  await writeStepModes(job('wi_w36on', on.cap, 'demo-human'), on.load);
  assert.deepEqual(modesOf(on.cap), { b: 'human' });

  const off = claimScene(ws, 'demo-human', lane);
  await writeStepModes(job('wi_w36off', off.cap, 'demo-human'), off.load);
  assert.deepEqual(modesOf(off.cap), {});
  writeYaml(ws, 'steps:\n  proj:\n    b: { by: human }\n');
  await writeStepModes(job('wi_w36off', off.cap, 'demo-human'), off.load);
  assert.deepEqual(modesOf(off.cap), {});

  writeYaml(ws, 'steps:\n  proj:\n    a: { by: human }\n');
  const refused = claimScene(ws, 'demo-human', lane);
  await assert.rejects(writeStepModes(job('wi_w36refused', refused.cap, 'demo-human'), refused.load), (e: Error) => e.message.includes('steps.proj.a.by') && e.message.includes('human_mergeable'));
  writeYaml(ws, 'steps:\n  proj:\n    b: { by: human }\n');
  const bare = claimScene(ws, 'demo-bare', 'steps:\n  - { id: a }\n  - { id: b }\n');
  await assert.rejects(writeStepModes(job('wi_w36bare', bare.cap, 'demo-bare'), bare.load), (e: Error) => e.message.includes('steps.proj.b.by') && e.message.includes('demo-bare'));

  writeYaml(ws, 'steps:\n  proj:\n    merge: { by: human }\n');
  const pool = claimScene(ws, 'demo-pool', 'steps:\n  - { id: collect }\n  - { id: close }\n');
  await writeStepModes(job('wi_w36pool', pool.cap, 'demo-pool'), pool.load);
  assert.deepEqual(modesOf(pool.cap), { merge: 'human' });
});

test('TestW521SkipFrozenAtFirstClaim', T, async () => {
  const ws = tmp();
  const lane = 'steps:\n  - { id: a }\n  - { id: b, skippable: true }\n  - { id: c }\n';
  const skipped = (cap: string) => readFileSync(join(cap, 'runtime-state', 'skipped-steps.json'), 'utf8');
  writeYaml(ws, 'steps:\n  proj:\n    a: { skip: true }\n    b: { skip: true }\n');
  const on = claimScene(ws, 'demo-skip', lane);
  await writeSkippedSteps(job('wi_w521on', on.cap, 'demo-skip'), on.load);
  assert.equal(skipped(on.cap), '["b"]\n');
  writeYaml(ws, 'steps:\n  proj:\n    b: { skip: false }\n');
  await writeSkippedSteps(job('wi_w521on', on.cap, 'demo-skip'), on.load);
  assert.equal(skipped(on.cap), '["b"]\n');
  const off = claimScene(ws, 'demo-skip', lane);
  await writeSkippedSteps(job('wi_w521off', off.cap, 'demo-skip'), off.load);
  assert.equal(skipped(off.cap), '[]\n');
  writeYaml(ws, 'steps:\n  proj:\n    b: { skip: true }\n');
  await writeSkippedSteps(job('wi_w521off', off.cap, 'demo-skip'), off.load);
  assert.equal(skipped(off.cap), '[]\n');
});

// ---------------------------------------------------------------------------
// targetbranch.go (w80, epic)

/** runtime.go's readLane / laneSet(project).Load over a builtin lane dir (no user lanes). */
function laneReads(lanesDir: string): LaneReads {
  const set = () => LaneSet.forWorkspace(lanesDir, '');
  return {
    async readLane(_project, bundle) {
      const { lane, error } = set().load(bundle);
      if (error) throw new Error(`workflow bundle ${bundle} refused: ${error.message}`, { cause: error });
      return lane as Lane | null;
    },
    async laneSetLoad(_project, bundle) {
      const { lane, error } = set().load(bundle);
      return { lane, error };
    },
  };
}

function w80Lanes(lanes: string, epicFront: string): void {
  writeLane(lanes, 'child-lane', 'steps:\n  - { id: a }\n');
  writeLane(lanes, 'epic-lane', epicFront + 'steps:\n  - { id: a }\n');
}

const recordOf = (cap: string) => JSON.parse(readFileSync(join(cap, 'runtime-state', 'target-branch.json'), 'utf8'));

function hubWith(items: Record<string, Partial<api.WorkItem>>): ReturnType<typeof fakeHub> {
  return fakeHub(items as Record<string, api.WorkItem>);
}

test('TestW80TargetBranchFixedAtFirstClaim', T, async () => {
  const lanes = tmp();
  w80Lanes(lanes, 'children_branch: "epic/{seq}"\n');
  const parent = 'wi_w80epic';
  const hub = hubWith({ [parent]: { id: parent, slug: 'polyforge#1', seq: 1, project: 'proj', bundle_name: 'epic-lane' } });
  const r = newRuntimeCore({ dataDir: tmp() }, hub);
  const cap = tmp();
  const item = { id: 'wi_w80child', project: 'proj', parent_id: parent, slug: 'polyforge#2' } as api.WorkItem;
  assert.equal(await fixTargetBranch(r, job('wi_w80child', cap, 'child-lane', item), laneReads(lanes)), 'epic/1');
  assert.deepEqual(recordOf(cap), { target: 'epic/1', parent: 'polyforge#1' });
  assert.equal(readFileSync(join(cap, 'runtime-state', 'target-branch.json'), 'utf8'), '{"target":"epic/1","parent":"polyforge#1"}\n');
  // the lane moves and the parent no longer reads: the fixed value stands
  const moved = tmp();
  w80Lanes(moved, 'children_branch: "moved/{seq}"\n');
  const r2 = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  assert.equal(await fixTargetBranch(r2, job('wi_w80child', cap, 'child-lane', item), laneReads(moved)), 'epic/1');
  assert.deepEqual(recordOf(cap), { target: 'epic/1', parent: 'polyforge#1' });
});

test('TestW80TargetBranchNoDeclarationUnchanged', T, async () => {
  const lanes = tmp();
  w80Lanes(lanes, '');
  const parent = 'wi_w80epic2';
  const r = newRuntimeCore({ dataDir: tmp() }, hubWith({ [parent]: { id: parent, slug: '', seq: 1, project: 'proj', bundle_name: 'epic-lane' } }));
  const plain = tmp();
  assert.equal(await fixTargetBranch(r, job('wi_w80plain', plain, 'child-lane', { id: 'wi_w80plain', project: 'proj', parent_id: null } as api.WorkItem), laneReads(lanes)), '');
  assert.equal(existsSync(join(plain, 'runtime-state', 'target-branch.json')), false);
  const orphan = tmp();
  assert.equal(await fixTargetBranch(r, job('wi_w80child2', orphan, 'child-lane', { id: 'wi_w80child2', project: 'proj', parent_id: parent } as api.WorkItem), laneReads(lanes)), '');
  assert.equal(existsSync(join(orphan, 'runtime-state', 'target-branch.json')), false);
});

test('TestW80TargetBranchRefusesUnreadableParent', T, async () => {
  const parent = 'wi_w80epic11';
  const child = 'wi_w80child11';
  const cases: Array<[string, (lanes: string) => Record<string, Partial<api.WorkItem>>, string]> = [
    ['the hub cannot read the parent', () => ({}), `the parent ${parent} cannot be read`],
    ["the parent's lane is not in the lane set", () => ({ [parent]: { id: parent, slug: 'polyforge#11', seq: 11, project: 'proj', bundle_name: 'no-such-lane' } }), "is not in this daemon's lane set"],
    [
      "the parent's lane does not load",
      (lanes) => {
        writeLaneUnchecked(lanes, 'epic-lane', 'children_branch: "epic/{seq}"\nbad_key: true\nsteps:\n  - { id: a }\n');
        return { [parent]: { id: parent, slug: 'polyforge#11', seq: 11, project: 'proj', bundle_name: 'epic-lane' } };
      },
      'does not load',
    ],
  ];
  for (const [name, set, want] of cases) {
    const lanes = tmp();
    w80Lanes(lanes, 'children_branch: "epic/{seq}"\n');
    const r = newRuntimeCore({ dataDir: tmp() }, hubWith(set(lanes)));
    const cap = tmp();
    await assert.rejects(fixTargetBranch(r, job(child, cap, 'child-lane', { id: child, project: 'proj', parent_id: parent } as api.WorkItem), laneReads(lanes)), (err: unknown) => {
      const pe = asPfError(err);
      assert.equal(pe?.code, 'DAEMON-507', name);
      assert.ok(pe!.detail.includes(want), `${name}: ${pe!.detail}`);
      return true;
    });
  }
});

test('TestW80TargetBranchRegistryParentUnchanged', T, async () => {
  const parent = 'wi_w80reg';
  for (const bundle of [null, '']) {
    const lanes = tmp();
    w80Lanes(lanes, 'children_branch: "epic/{seq}"\n');
    const r = newRuntimeCore({ dataDir: tmp() }, hubWith({ [parent]: { id: parent, slug: 'polyforge#9', seq: 9, project: 'proj', bundle_name: bundle } }));
    const cap = tmp();
    assert.equal(await fixTargetBranch(r, job('wi_w114child', cap, 'child-lane', { id: 'wi_w114child', project: 'proj', parent_id: parent } as api.WorkItem), laneReads(lanes)), '');
    assert.equal(existsSync(join(cap, 'runtime-state', 'target-branch.json')), false);
  }
});

function epicLanes(lanes: string, front: string): void {
  writeLane(lanes, 'plain-lane', 'steps:\n  - { id: a }\n  - { id: sync }\n');
  writeLane(lanes, 'epic-lane', front + 'steps:\n  - { id: a }\n  - { id: sync }\n');
}

test('TestEpicClaimCheckoutRecord', T, async () => {
  const lanes = tmp();
  epicLanes(lanes, 'epic: true\nchildren_branch: "epic/{seq}"\nresume_reset: sync\n');
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const item = { id: 'wi_epic7', project: 'proj', slug: 'polyforge#7', seq: 7, bundle_name: 'epic-lane', parent_id: null } as api.WorkItem;
  const cap = tmp();
  assert.equal(await fixTargetBranch(r, job('wi_epic7', cap, 'epic-lane', item), laneReads(lanes)), 'epic/7');
  const rec = recordOf(cap);
  assert.equal(rec.checkout, 'epic/7');
  assert.ok(!Object.hasOwn(rec, 'target'));
  const moved = tmp();
  epicLanes(moved, 'epic: true\nchildren_branch: "moved/{seq}"\nresume_reset: sync\n');
  assert.equal(await fixTargetBranch(r, job('wi_epic7', cap, 'epic-lane', item), laneReads(moved)), 'epic/7');
  assert.equal(recordOf(cap).checkout, 'epic/7');
});

test('TestEpicClaimNoEpicKeyUnchanged', T, async () => {
  const lanes = tmp();
  epicLanes(lanes, 'children_branch: "epic/{seq}"\n');
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const cap = tmp();
  const item = { id: 'wi_epic8', project: 'proj', slug: 'polyforge#8', seq: 8, bundle_name: 'epic-lane', parent_id: null } as api.WorkItem;
  assert.equal(await fixTargetBranch(r, job('wi_epic8', cap, 'epic-lane', item), laneReads(lanes)), '');
  assert.equal(existsSync(join(cap, 'runtime-state', 'target-branch.json')), false);
});

test('TestEpicClaimLaneUnreadableRefused', T, async () => {
  const lanes = tmp();
  writeLane(lanes, 'plain-lane', 'steps:\n  - { id: a }\n');
  writeLaneUnchecked(lanes, 'epic-lane', 'epic: true\nsteps:\n  - { id: a }\n');
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  const item = { id: 'wi_epic9', project: 'proj', slug: 'polyforge#9', seq: 9, bundle_name: 'epic-lane', parent_id: null } as api.WorkItem;
  await assert.rejects(fixTargetBranch(r, job('wi_epic9', tmp(), 'epic-lane', item), laneReads(lanes)), (e: Error) => e.message.includes('epic-lane'));
});

test('a target-branch.json that does not parse refuses the claim (DAEMON-507)', T, async () => {
  const cap = tmp();
  mkdirSync(join(cap, 'runtime-state'), { recursive: true });
  writeFileSync(join(cap, 'runtime-state', 'target-branch.json'), '{"target":');
  const r = newRuntimeCore({ dataDir: tmp() }, fakeHub());
  await assert.rejects(fixTargetBranch(r, job('wi_tb', cap, 'x', null), laneReads(tmp())), (err: unknown) => {
    const pe = asPfError(err);
    return pe?.code === 'DAEMON-507' && pe.detail.startsWith("work item wi_tb: the sub-ticket's target branch could not be fixed: runtime-state/target-branch.json does not parse: ");
  });
});
