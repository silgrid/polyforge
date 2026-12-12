// go-recover-harness.test.ts — harness_claim_test.go's dispatch-time composition tests (recover.go composeFor;
// polyforge#175/#176), ported by name (polyforge#286 dev.29 D1e) — the ones runtime-core (D1d) deferred to the
// recovery lane. Partial in one respect, shared by all three: Go's claim materializes the demo bundle from
// cfg.WorkflowsDir into the capsule; the rig's materialize is a fake, so each test writes the capsule's lane snapshot
// (w079Lane) after the claim. liveCands (workspace_compose_test.go:145) is composeFor over the job, as Go's.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DirWorkflows } from '../../../execution/src/capsule/index.ts';
import { marshal } from '../../../contract/index.ts';
import { FinishWrapped, start, stop, type Runtime } from '@polyforge/pf-engine/runtime/core';
import { composeFor } from '@polyforge/pf-engine/runtime/recover';
import { jobOf, jobRecord, record, type JobCore } from '@polyforge/pf-engine/runtime/state';
import { loadManualModels, saveManualModels } from '../../../workspace/index.ts';
import { w079Lane, writeLane } from './lanerig.ts';
import { newTestRuntime } from './helpers.ts';

const w079ValidYaml = 'steps:\n  proj:\n    default: { models: [pi:a/one] }\n';

async function writeWorkspaceYaml(ws: string, content: string): Promise<void> {
  await writeFile(join(ws, '.polyforge.yaml'), content, { mode: 0o600 });
}

/** The claim's materialized lane snapshot (the rig's materialize is a fake). */
function snapshotLane(j: JobCore): void {
  writeLane(join(j.capsuleDir, DirWorkflows), j.bundleName, w079Lane);
}

/** liveCands (workspace_compose_test.go:145): the lists the job's next dispatch composes. */
async function liveCands(r: Runtime, j: JobCore): Promise<Map<string, string[]>> {
  const got = await composeFor(r, j.wi, j.capsuleDir, j.project, j.bundleName, await loadManualModels(r, j.wi))();
  assert.ok(got !== null, 'dispatch-time composition: no lists');
  return got;
}

test('TestClaimMixedHarnessChainRidesTheJob', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: [claude:claude-opus-5-5, pi:prov/flash] }\n');
    await start(rig.r, null, 'wi_h175comp', {});
    const j = jobOf(rig.r, 'wi_h175comp');
    assert.ok(j, 'the claim must run to a live agent');
    snapshotLane(j);
    const got = await liveCands(rig.r, j);
    assert.deepEqual(got.get('fix'), ['claude:claude-opus-5-5', 'pi:prov/flash'], 'step candidates (fix)');
    assert.deepEqual(got.get('grill'), ['pi:prov/weak-a', 'pi:prov/weak-b'], 'step candidates (grill)');
    // nothing of the composition is persisted: no snapshot, no step_harness
    const blob = marshal(jobRecord, record(j));
    assert.ok(!blob.includes('step_harness') && !blob.includes('step_candidates'), `a record carries a retired or snapshot candidate key: ${blob}`);
    await stop(rig.r, null, 'wi_h175comp', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestClaimEffortChainRidesTheJob', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: ["claude:claude-opus-5-5 : high", pi:ollama/llama3:8b, pi:ollama/llama3:8b:low] }\n');
    await start(rig.r, null, 'wi_h176comp', {});
    const j = jobOf(rig.r, 'wi_h176comp');
    assert.ok(j, 'the claim must run to a live agent');
    snapshotLane(j);
    const got = (await liveCands(rig.r, j)).get('fix');
    assert.deepEqual(got, ['claude:claude-opus-5-5:high', 'pi:ollama/llama3:8b', 'pi:ollama/llama3:8b:low'], 'fix candidates');
    await stop(rig.r, null, 'wi_h176comp', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestPre175ShapesReachTheDriverVerbatim', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeWorkspaceYaml(rig.ws, w079ValidYaml);
    await saveManualModels(rig.r, 'wi_bare', ['m/one']);
    await start(rig.r, null, 'wi_bare', {});
    const j = jobOf(rig.r, 'wi_bare');
    assert.ok(j, 'no job');
    snapshotLane(j);
    const lists = await liveCands(rig.r, j);
    assert.ok(lists.size > 0, 'no step composed');
    for (const [step, list] of lists) {
      assert.deepEqual(list, ['m/one'], `step ${step}: the pre-#175 manual list was not passed verbatim`);
    }
    assert.deepEqual(await loadManualModels(rig.r, 'wi_bare'), ['m/one'], 'the recorded manual list was dropped');
    await stop(rig.r, null, 'wi_bare', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

/** <dir>/step-agent/models.json declaring the given pi models (provider/id). */
async function writePiModels(dir: string, models: string[]): Promise<void> {
  const providers: Record<string, { models: { id: string }[] }> = {};
  for (const m of models) {
    const [prov, id] = [m.slice(0, m.indexOf('/')), m.slice(m.indexOf('/') + 1)];
    (providers[prov] ??= { models: [] }).models.push({ id });
  }
  await mkdir(join(dir, 'step-agent'), { recursive: true });
  await writeFile(join(dir, 'step-agent', 'models.json'), JSON.stringify({ providers }));
}

test('TestW316DispatchNarrowsToTheCellsPiModels: a pi candidate models.json lacks drops; an emptied chain takes the host default chain, else the harness default', { timeout: 20_000 }, async () => {
  for (const hostDefault of [null, ['pi:prov/nope', 'claude:c']]) {
    const harnessRoot = await mkdtemp(join(tmpdir(), 'w316-harness-'));
    await writePiModels(harnessRoot, ['prov/flash']);
    const rig = await newTestRuntime({ harnessRoot, stepTiers: () => (hostDefault === null ? null : new Map([['default', hostDefault]])) });
    try {
      await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: [claude:x, pi:prov/gone, pi:prov/flash] }\n');
      await start(rig.r, null, 'wi_w316', {});
      const j = jobOf(rig.r, 'wi_w316');
      assert.ok(j, 'the claim must run to a live agent');
      snapshotLane(j);
      const got = await liveCands(rig.r, j);
      assert.deepEqual(got.get('fix'), ['claude:x', 'pi:prov/flash'], 'the unavailable pi candidate drops, claude stays');
      if (hostDefault === null) {
        // grill's lane default and release's own chain name only pi models the Cell lacks, and no host default chain: harness default
        assert.deepEqual([got.get('grill'), got.get('release')], [[], []]);
      } else {
        // grill composes to the host default chain itself; release's emptied chain falls back to it — narrowed both times
        assert.deepEqual([got.get('grill'), got.get('release')], [['claude:c'], ['claude:c']]);
      }
      await stop(rig.r, null, 'wi_w316', FinishWrapped);
    } finally {
      await rig.cleanup();
      await rm(harnessRoot, { recursive: true, force: true });
    }
  }
});

test('TestW316NoModelsJsonNarrowsNothing: without a readable models.json the chains stay as composed', { timeout: 20_000 }, async () => {
  const harnessRoot = await mkdtemp(join(tmpdir(), 'w316-harness-'));
  const rig = await newTestRuntime({ harnessRoot });
  try {
    await start(rig.r, null, 'wi_w316b', {});
    const j = jobOf(rig.r, 'wi_w316b');
    assert.ok(j, 'the claim must run to a live agent');
    snapshotLane(j);
    assert.deepEqual((await liveCands(rig.r, j)).get('release'), ['pi:prov/glm']);
    await stop(rig.r, null, 'wi_w316b', FinishWrapped);
  } finally {
    await rig.cleanup();
    await rm(harnessRoot, { recursive: true, force: true });
  }
});
