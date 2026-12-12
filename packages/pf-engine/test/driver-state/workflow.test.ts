// The driver's view of a lane (polyforge#286 dev.29 D2a). Ports of internal/polyforge/driver/workflow_test.go,
// TestShippedLanesDeclareMaxRewinds (max_rewinds_test.go) and TestDevelopLaneDeclaresTheUncountedClass
// (uncounted_develop_test.go): the loader mapping, the refusal with every defect, the shipped bundles, and the
// refusal of an execution.json that records steps the bundle no longer has.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as workflow from '@polyforge/pf-core/workflow';
import { loadExecution, loadWorkflow } from '../../src/driver/state/index.ts';
import { writeLane } from './helpers.ts';

const T = { timeout: 30_000 };
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const shippedWorkflowsDir = join(repoRoot, 'workflows');

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'd2a-wf-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Go: shippedBundleDirs — every workflows/<lane> with a workflow.yaml. */
function shippedBundleDirs(): string[] {
  const out: string[] = [];
  for (const name of readdirSync(shippedWorkflowsDir)) {
    try {
      if (statSync(join(shippedWorkflowsDir, name, workflow.WorkflowFile)).isFile()) out.push(join(shippedWorkflowsDir, name));
    } catch {
      // not a lane
    }
  }
  assert.ok(out.length > 0, 'no shipped bundles found');
  return out.sort();
}

test('TestLoadWorkflowMapsTheLane', T, async () => {
  await withTmp(async (root) => {
    const dir = writeLane(root, 'probe', `max_rewinds: 3
steps:
  - id: build
    budget: { wall_minutes: 45 }
    hub: { verbs: [get, list], attrs: [integration] }
  - id: review
    gate: true
    on_fail: { target: build }
  - id: merge
    gate: true
    on_fail: { target: build }
    resources: { locks: [merge] }
    budget: { tool_minutes: 10 }
    wrap_attrs: [integration]
`);
    const wf = await loadWorkflow(dir);
    assert.equal(wf.maxRewinds, 3);
    assert.equal(wf.steps.length, 3);
    const b = wf.step('build')!;
    const r = wf.step('review')!;
    const m = wf.step('merge')!;
    assert.equal(b.wallMinutes, 45);
    assert.ok(!b.gate);
    assert.ok(!b.onFail);
    assert.equal(wf.hubAllowed('build')?.join(','), 'get,list,attrs');
    assert.equal(wf.hubAttrs('build')?.join(','), 'integration');
    assert.ok(r.gate);
    assert.equal(r.onFail?.target, 'build');
    assert.equal(wf.hubAllowed('review'), null);
    assert.equal(wf.hubAttrs('review'), null);
    assert.ok(m.gate);
    assert.equal(m.onFail?.target, 'build');
    assert.ok(workflow.resourcesHolds(m.resources ?? null, workflow.LockMerge));
    assert.equal(m.toolMinutes, 10);
    assert.equal(wf.wrapAttrs('merge')?.join(','), 'integration');
    assert.equal(wf.hubAllowed('merge')?.join(','), 'wrap-attrs');
  });
});

test('TestLoadWorkflowRefusesWithEveryDefect', T, async () => {
  await withTmp(async (capDir) => {
    const bundle = join(capDir, 'workflows', 'b');
    mkdirSync(bundle, { recursive: true });
    const md = `contract: ${workflow.ContractVersion}\nname: b\ndescription: refused\nsteps:\n  - { id: g, gate: true, context_policy: inherit }\n  - { id: h, handoff: true }\n`;
    await writeFile(join(bundle, workflow.WorkflowFile), md);
    let err: unknown = null;
    try {
      await loadWorkflow(bundle);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof workflow.LoadError, `LoadWorkflow = ${String(err)}`);
    assert.ok(err.errors.some(c => c.code === workflow.CodeUnknownKey));
    assert.ok(err.errors.some(c => c.code === workflow.CodeDefinitionMissing));
    assert.equal(err.errors.length, 4, 'the two removed keys and the two missing definitions');
    // Go's New surfaces the lane's load error: New loads <capsule>/workflows/<bundle> through LoadWorkflow (D2c);
    // the refusal text it surfaces is this one.
    assert.match(err.message, /context_policy/);
    assert.match(err.message, /handoff/);
    await assert.rejects(loadWorkflow(join(capDir, 'absent')), 'a missing workflow.yaml must be an error');
  });
});

test('TestShippedBundlesValidate', T, async () => {
  for (const dir of shippedBundleDirs()) {
    await loadWorkflow(dir).catch((e: Error) => assert.fail(`${dir}: ${e.message}`));
  }
});

test('TestNewRefusesExecutionWithRemovedSteps', T, async () => {
  await withTmp(async (capDir) => {
    const execJSON =
      '{"work_item_id":"wi_old","workflow_status":"blocked","current_step":"build","steps":{' +
      '"e2e-baseline":{"status":"done"},"build":{"status":"in_progress"},' +
      '"e2e-run":{"status":"pending"},"review":{"status":"pending"},"sync":{"status":"pending"},"verification":{"status":"pending"},' +
      '"publish":{"status":"pending"},"merge":{"status":"pending"}}}';
    const execPath = join(capDir, 'execution.json');
    await writeFile(execPath, execJSON);
    const wf = await loadWorkflow(join(shippedWorkflowsDir, 'develop'));
    let msg = '';
    try {
      await loadExecution(execPath, { id: 'wi_old', capsuleDir: capDir, bundleName: 'develop' }, wf);
    } catch (e) {
      msg = (e as Error).message;
    }
    assert.notEqual(msg, '', 'an execution.json naming removed steps must refuse the driver start');
    for (const want of ['"e2e-baseline", "e2e-run"', '"develop"', 'cancel it and re-file']) assert.ok(msg.includes(want), `refusal must name ${want}: ${msg}`);
  });
});

test('TestShippedLanesDeclareMaxRewinds', T, async () => {
  for (const [bundle, want] of [['micro', 2], ['develop', 2], ['epic', 2]] as const) {
    assert.equal((await loadWorkflow(join(shippedWorkflowsDir, bundle))).maxRewinds, want, bundle);
  }
});

test('TestDevelopLaneDeclaresTheUncountedClass', T, async () => {
  const c = (await loadWorkflow(join(shippedWorkflowsDir, 'develop'))).uncountedRewinds;
  assert.ok(c, 'develop declares no uncounted_rewinds class');
  assert.equal(c.reasonContains, 'branch moved since verification');
  assert.equal(Number(c.max), 2);
  assert.equal((await loadWorkflow(join(shippedWorkflowsDir, 'micro'))).uncountedRewinds, null);
});
