// paramsview.test.ts — the params read face (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/
// w79_params_test.go — GET /jobs/{wi}/params: one row per declared step with every param the lane declares, each
// one's FINAL value and its layer (the per-ticket record, else the project's yaml, else the lane default); a queued
// work item composes from this Cell's lane set and the reserved step_params attrs key; the refusals.
// (TestW79OverrideViewQueued is the overrides route's, E2's — not this face.)
//
// Go reaches the claimed state through submitClaim and the overlay write route; here the end state is built directly
// — the capsule (lane snapshot, capsule.json, execution.json, the overlay record the write leaves), the running job,
// the project's .polyforge.yaml read through the RuntimeFacade's loadWorkspace. The route is driven through the
// station Router (fixtures' station).
//
// TRANSITIONAL (deleted with fixtures' testFns once E2's queuedLaneOf is merged): queuedLaneOf is still a stub, so
// the queued cases hand in laneSetQueuedLaneOf — a straight port of Go's queuedLaneOf + laneOf (paramsview.go:118,
// daemon.go:1560) over the test's lane set. The two queued refusals' texts are that port's; what the case proves is
// that the params face answers them as the route's DAEMON-409.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import { loadWorkspaceYAML, type WorkspaceConfig } from '@polyforge/pf-core/config';
import { ERROR_CODES, marshal, type api, type protocol } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { StatusRunning } from '@polyforge/pf-engine/driver/state';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import { StepParamsKey } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import type { WatchFns } from '../../src/watch/index.ts';
import { T, fakeCell, fakeHub, fakeRT, jobInfo, json, station, tempDir, testFns, workItem } from './fixtures.ts';

/** Go workflowtest.WriteLane: workflow.yaml (the contract header + front) and a minimal definition per step. */
function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, workflow.WorkflowFile), `contract: ${workflow.ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  for (const s of workflow.load(dir).lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', `${s.id}.md`), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  const { errors } = workflow.load(dir);
  if (errors.length > 0) throw new Error(`lane fixture ${name}: ${JSON.stringify(errors)}`);
  return dir;
}

/** Go w79Entry: one param's key entry in the shape the key's one writer produces. */
const w79Entry = (value: string) => ({ value, at: '2026-01-01T00:00:00Z' });

/** Go w79Lane: build and review declare params, merge declares none. */
const w79Lane = `max_rewinds: 3
steps:
  - id: build
    params:
      image: base-img
  - id: review
    gate: true
    on_fail: { target: build }
    params:
      image: base-img
      flag: ""
  - id: merge
    skippable: true
`;

/** fakeRT with Go rt.LoadWorkspace answering the mapped workspace's .polyforge.yaml. */
function withWorkspace(rt: runtime.RuntimeFacade, load: (project: string) => Promise<WorkspaceConfig | null>): runtime.RuntimeFacade {
  return new Proxy(rt, { get: (target, prop) => (prop === 'loadWorkspace' ? load : Reflect.get(target, prop)) });
}

/** Go (d *Daemon).queuedLaneOf over laneOf (see the file header): the lane set is workflowsDir's over ws's user lanes. */
function laneSetQueuedLaneOf(workflowsDir: string, ws: string): WatchFns['queuedLaneOf'] {
  return (_cell, wi, item, scene, why) => {
    if (scene.bundle === '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `${wi} names no bundle: ${why}, and the lane is the bundle it names`);
    const { lane } = workflow.LaneSet.forWorkspace(workflowsDir, ws).load(scene.bundle);
    if (lane === null) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `the lane ${scene.bundle} of ${item.project} does not load on this daemon — ${why} (the step declarations); it loads on a machine whose lane set has it`,
      );
    }
    return lane;
  };
}

/** Go w79Params: GET /jobs/{wi}/params, the decoded view or the refusal. */
async function w79Params(st: ReturnType<typeof station>, wi: string): Promise<{ view: protocol.ParamsView | null; err: { code: string; detail: string } | null }> {
  const res = await st.get(`/jobs/${wi}/params`);
  const body = json(res) as Record<string, unknown>;
  if (res.status === 200) return { view: body as unknown as protocol.ParamsView, err: null };
  assert.ok(typeof body['code'] === 'string' && body['code'] !== '', `params refusal ${res.status} undecodable as api.Error: ${JSON.stringify(body)}`);
  return { view: null, err: { code: body['code'] as string, detail: String(body['detail'] ?? '') } };
}

function w79Step(v: protocol.ParamsView, id: string): protocol.ParamsStepView {
  const s = (v.steps ?? []).find((x) => x.id === id);
  assert.ok(s, `the params view has no row ${id}: ${JSON.stringify(v.steps)}`);
  return s;
}

function w79Param(s: protocol.ParamsStepView, name: string): protocol.ParamFinalView {
  const p = (s.params ?? []).find((x) => x.name === name);
  assert.ok(p, `the row ${s.id} has no param ${name}: ${JSON.stringify(s.params)}`);
  return p;
}

/** A Cell's lane set (Go Config.WorkflowsDir) holding w79-lane, the project's mapped workspace beside it. */
async function queuedSetup(t: { after(fn: () => unknown): void }, items: api.WorkItem[]) {
  const wf = await tempDir(t);
  writeLane(wf, 'w79-lane', w79Lane);
  const ws = await tempDir(t);
  const cell = fakeCell({
    hub: fakeHub(items),
    workflowsDir: wf,
    plan: () => ({ workspaceFor: () => ws }),
  });
  return station(cell, { fns: testFns({ queuedLaneOf: laneSetQueuedLaneOf(wf, ws) }) });
}

test('TestW79ParamsViewClaimed', T, async (t) => {
  // Go newOverrideFixture (a live claim, bundle pinned) with w79Lane as its lane snapshot
  const wi = 'wi_w79a';
  const bundle = 'develop';
  const ws = await tempDir(t);
  const capDir = join(ws, 'capsules', pathName('', wi));
  writeLane(join(capDir, capsule.DirWorkflows), bundle, w79Lane);
  writeFileSync(join(capDir, capsule.CapsuleJSON), marshal(capsule.Identity, { work_item_id: wi, project: 'proj', bundle_name: bundle }));
  mkdirSync(join(capDir, capsule.DirRuntimeState), { recursive: true });
  writeFileSync(
    join(capDir, capsule.ExecutionJSON),
    marshal(capsule.Execution, {
      work_item_id: wi,
      workflow_status: StatusRunning,
      current_step: 'build',
      steps: {
        build: { status: capsule.StepInProgress, round: 1, candidate: 'pi:ovtest/m-build' },
        review: { status: capsule.StepPending },
        merge: { status: capsule.StepPending },
      },
    }),
  );
  // the project layer: review.image = reg/proj:9
  writeFileSync(join(ws, '.polyforge.yaml'), 'steps:\n  proj:\n    review:\n      params:\n        image: reg/proj:9\n', { mode: 0o600 });
  // the per-ticket layer: review.flag = on (the overlay record Go's running write leaves in the capsule)
  await capsule.writeStepOverrides(capDir, { steps: { review: { params: { flag: { value: 'on', by: 'usr_1', at: '2026-12-04T10:00:00Z' } } } } });
  const rt = withWorkspace(fakeRT([jobInfo({ workItem: wi, capsuleDir: capDir, bundleName: bundle })]), async (p) => (p === 'proj' ? loadWorkspaceYAML(ws) : null));
  const st = station(fakeCell({ rt, plan: () => ({ workspaceFor: () => ws }) }));

  const { view: v, err } = await w79Params(st, wi);
  assert.equal(err, null, `the params view: ${JSON.stringify(err)}`);
  assert.ok(v && v.posture === 'running' && v.work_item === wi, `the view's header: ${JSON.stringify(v)}`);
  assert.deepEqual(
    (v.steps ?? []).map((s) => s.id),
    ['build', 'review', 'merge'],
    'the rows are the lane\'s steps in order',
  );
  const b = w79Step(v, 'build');
  let p = w79Param(b, 'image');
  assert.ok(p.value === 'base-img' && p.source === `bundle ${bundle} step build params.image`, `build.image composes from the lane default: ${JSON.stringify(p)}`);
  assert.equal(b.status, capsule.StepInProgress, 'build carries its recorded status');
  const r = w79Step(v, 'review');
  p = w79Param(r, 'image');
  assert.ok(p.value === 'reg/proj:9' && p.source === 'steps.proj.review.params.image', `review.image composes from the project's yaml: ${JSON.stringify(p)}`);
  p = w79Param(r, 'flag');
  assert.ok(p.value === 'on' && p.source === 'step override', `review.flag composes from the overlay: ${JSON.stringify(p)}`);
  assert.equal(w79Step(v, 'merge').params?.length ?? 0, 0, 'merge declares no params, its row carries none');
});

test('TestW79ParamsViewQueued', T, async (t) => {
  const st = await queuedSetup(t, [
    workItem({
      id: 'wi_w79q',
      status: 'ready',
      project: 'proj',
      bundle_name: 'w79-lane',
      attrs: { [StepParamsKey]: { review: { image: w79Entry('reg/ticket:3') } } },
    }),
  ]);
  const { view: v, err } = await w79Params(st, 'wi_w79q');
  assert.equal(err, null, `a queued work item's params view: ${JSON.stringify(err)}`);
  assert.ok(v && v.posture === 'preparation', `the posture of a queued work item: ${JSON.stringify(v)}`);
  assert.equal(v.steps?.length, 3, `the rows are the lane's steps: ${JSON.stringify(v.steps)}`);
  const b = w79Step(v, 'build');
  let p = w79Param(b, 'image');
  assert.ok(p.value === 'base-img' && p.source === 'bundle w79-lane step build params.image', `build.image is the lane default: ${JSON.stringify(p)}`);
  // status is omitempty: absent on the wire, which Go's decode reads as ""
  assert.equal(b.status ?? '', '', "a queued work item's step has no recorded status");
  assert.ok(!Object.hasOwn(b, 'status'), `a queued work item's step has no recorded status: ${JSON.stringify(b)}`);
  const r = w79Step(v, 'review');
  p = w79Param(r, 'image');
  assert.ok(p.value === 'reg/ticket:3' && p.source === 'step override', `review.image composes from the attrs key (the per-ticket layer): ${JSON.stringify(p)}`);
  p = w79Param(r, 'flag');
  assert.ok(p.value === '' && p.source === 'bundle w79-lane step review params.flag', `review.flag is the lane default: ${JSON.stringify(p)}`);
});

test('TestW79ParamsViewRefusals', T, async (t) => {
  const items: api.WorkItem[] = [];
  const st = await queuedSetup(t, items);
  let { err } = await w79Params(st, 'wi_nope');
  assert.equal(err?.code, ERROR_CODES.ErrDaemonNotFound, `an unknown work item: ${JSON.stringify(err)}`);
  items.push(workItem({ id: 'wi_w79t', status: 'done', project: 'proj' }));
  ({ err } = await w79Params(st, 'wi_w79t'));
  assert.equal(err?.code, ERROR_CODES.ErrDaemonNotFound, `a terminal work item this Cell holds no scene of: ${JSON.stringify(err)}`);
  items.push(workItem({ id: 'wi_w79nb', status: 'ready', project: 'proj' }));
  ({ err } = await w79Params(st, 'wi_w79nb'));
  assert.ok(err?.code === ERROR_CODES.ErrDaemonConflict && err.detail.includes('bundle'), `a queued work item with no bundle: ${JSON.stringify(err)}`);
  items.push(workItem({ id: 'wi_w79gone', status: 'ready', project: 'proj', bundle_name: 'no-such-lane' }));
  ({ err } = await w79Params(st, 'wi_w79gone'));
  assert.equal(err?.code, ERROR_CODES.ErrDaemonConflict, `a queued work item whose lane does not load: ${JSON.stringify(err)}`);
});
