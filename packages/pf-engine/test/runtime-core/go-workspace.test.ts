// go-workspace.test.ts — Go runtime tests of the pre-claim checks (runtime.go LoadWorkspace, CheckBundle,
// RefusedBundles, probeWorkItem) and of the origin a start records, ported by name (polyforge#286 dev.29 D1d; Go:
// internal/polyforge/runtime/workspace_claim_test.go, harness_claim_test.go, origin_test.go). The lane set is the
// repository's built-in workflows/ (Go's tests write a demo-bundle lane through workflowtest; "develop" stands in
// for it as the installed lane).

import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import {
  FinishPaused, FinishWrapped, checkBundle, claim, coreSeams, loadWorkspace, refusedBundles, start, stop,
} from '@polyforge/pf-engine/runtime/core';
import { jobInfo, jobOf, jobFromRecord, loadClaiming, loadState, noteClaiming, record } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, fakeSession, newTestRuntime, workItem, type Rig } from './helpers.ts';

const builtinWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const validYaml = 'steps:\n  proj:\n    default: { models: [pi:a/one] }\n';

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

async function writeYaml(rig: Rig, content: string): Promise<void> {
  await writeFile(join(rig.ws, '.polyforge.yaml'), content, { mode: 0o600 });
}

async function absent(p: string): Promise<boolean> {
  try {
    await stat(p);
    return false;
  } catch {
    return true;
  }
}

// workspace_claim_test.go

test('TestWorkspaceYamlRefusesBeforeClaim', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeYaml(rig, 'steps:\n  proj:\n    fix: [\n');
    const err = await settled(start(rig.r, null, 'wi_w079ref', {}));
    const ae = asPfError(err);
    assert.equal(ae?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${err}`);
    assert.ok(ae!.detail.includes('.polyforge.yaml'), ae!.detail);
    assert.equal(rig.hub.claimCount(), 0);
    assert.equal(rig.hub.endCount(), 0);
    assert.ok(await absent(join(rig.ws, 'capsules', 'wi_w079ref')));
    assert.equal(jobOf(rig.r, 'wi_w079ref'), null);
    assert.equal((await loadClaiming(rig.r)).size, 0);
    assert.equal(rig.engine.starts.length, 0);
    await writeYaml(rig, validYaml);
    await start(rig.r, null, 'wi_w079fix', {});
    assert.ok(jobOf(rig.r, 'wi_w079fix'));
    await stop(rig.r, null, 'wi_w079fix', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

for (const [name, yaml] of [
  ['torn', 'steps:\n  proj:\n    fix: [\n'],
  ['unknown top-level key', 'model: x\nsteps:\n  proj:\n    default: { models: [pi:a] }\n'],
  ['retired projects section', 'projects:\n  proj:\n    repos: { models: [] }\n'],
  ['retired workflow_defaults section', 'workflow_defaults:\n  model_candidates: [pi:a]\n'],
  ['legacy top-level models (pre-#169 shape)', 'models:\n  proj:\n    default: [a]\n'],
  ['unknown harness', 'steps:\n  proj:\n    default: { models: [pi:a], harness: codex }\n'],
  ['empty project entry', 'steps:\n  proj:\n'],
  ['empty model id', 'steps:\n  proj:\n    default: { models: [""] }\n'],
  ['scalar instead of list', 'steps:\n  proj:\n    default: a\n'],
  ['duplicate key', 'steps:\n  proj:\n    default: { models: [pi:a] }\n    default: { models: [pi:b] }\n'],
] as const) {
  test(`TestWorkspaceYamlRefusalFamilies/${name}`, { timeout: 20_000 }, async () => {
    const rig = await newTestRuntime();
    try {
      await writeYaml(rig, yaml);
      const err = await settled(start(rig.r, null, 'wi_w079fam', {}));
      assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${name}: ${err}`);
      assert.equal(rig.hub.claimCount(), 0);
      assert.ok(await absent(join(rig.ws, 'capsules', 'wi_w079fam')));
    } finally {
      await rig.cleanup();
    }
  });
}

test('TestWorkspaceYamlOtherProjectKeysDoNotRefuseTheClaim', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeYaml(rig, 'steps:\n  proj:\n    default: { models: [pi:a] }\n  other-cells-project:\n    default: { models: [pi:b] }\n');
    const cfg = await loadWorkspace(rig.r, 'proj');
    assert.deepEqual(cfg?.models?.get('proj')?.get('default'), ['pi:a']);
    await start(rig.r, null, 'wi_w291other', {});
    await stop(rig.r, null, 'wi_w291other', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestWorkspaceYamlStaleKeyClaims', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeYaml(rig, 'steps:\n  proj:\n    verify-judge: { models: [pi:a] }\n    bogus: { models: [pi:b] }\n');
    await start(rig.r, null, 'wi_w432stale', {});
    assert.ok(jobOf(rig.r, 'wi_w432stale'));
    await stop(rig.r, null, 'wi_w432stale', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestProbeFailureClaimsNothing', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    rig.hub.lookupErr.set('wi_w079probe', new Error('hub unreachable'));
    const err = await settled(start(rig.r, null, 'wi_w079probe', {}));
    assert.ok(err?.message.includes('hub unreachable'), `${err}`);
    assert.equal(rig.hub.claimCount(), 0);
    assert.equal((await loadClaiming(rig.r)).size, 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestAbsentWorkspaceYamlEqualsToday', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    assert.ok(await absent(join(rig.ws, '.polyforge.yaml')));
    await start(rig.r, null, 'wi_w079abs', {});
    assert.ok(jobOf(rig.r, 'wi_w079abs'));
    await stop(rig.r, null, 'wi_w079abs', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestCommentsOnlyWorkspaceYamlIsAbsentEquivalent', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await writeYaml(rig, '# just comments\n# nothing more\n');
    await start(rig.r, null, 'wi_w079cmt', {});
    assert.ok(jobOf(rig.r, 'wi_w079cmt'));
    await stop(rig.r, null, 'wi_w079cmt', FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestWorkspaceYamlReadOnFreshClaimAndReclaim', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w079lane';
    await writeYaml(rig, validYaml);
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishPaused);
    rig.hub.forceEnd(wi);
    const claims = rig.hub.claimCount();
    await writeYaml(rig, 'steps:\n  proj:\n    default: { models: [""] }\n');
    const terr = await settled(start(rig.r, null, wi, {}));
    assert.equal(asPfError(terr)?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${terr}`);
    assert.equal(rig.hub.claimCount(), claims, 'the refused re-claim calls no hub claim');
    await writeYaml(rig, validYaml);
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestReplayWithInvalidYamlCompensatesBlocked', { timeout: 20_000 }, async () => {
  // partial: Go replays the journal entry through Restart (restart.go:198, D1e), which calls runtime.go's claim
  // with the entry's id; the same claim call is made here directly
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w079rep';
    const session = fakeSession(wi);
    await noteClaiming(rig.r, wi, session, null);
    rig.hub.hold(wi, session, 'running');
    await writeYaml(rig, 'steps:\n  proj:\n    fix: [\n');
    await settled(claim(rig.r, rig.r.signal, wi, wi, {}));
    const end = rig.hub.lastEnd();
    assert.equal(end?.status, 'blocked');
    assert.notEqual(end?.note ?? '', '');
    assert.equal(end?.session_id, session, 'the replay carried the journaled secret');
    assert.equal(jobOf(rig.r, wi), null);
    assert.equal(rig.engine.starts.length, 0);
    assert.equal((await loadClaiming(rig.r)).size, 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestStartProbeFailureIsTypedTransient', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    rig.hub.lookupErr.set('wi_probe', new Error('connection refused'));
    let err = await settled(start(rig.r, null, 'wi_probe', {}));
    assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonHubUnavailable, `${err}`);
    rig.hub.lookupErr.set('wi_probe', new PfError(ERROR_CODES.ErrCoreNotFound, 'no such work item'));
    err = await settled(start(rig.r, null, 'wi_probe', {}));
    assert.ok(err !== null && asPfError(err)?.code !== ERROR_CODES.ErrDaemonHubUnavailable, `a hub refusal stays final, got ${err}`);
    assert.equal(rig.hub.claimCount(), 0);
  } finally {
    await rig.cleanup();
  }
});

// harness_claim_test.go

for (const bundle of ['feature-full', 'never-installed-lane']) {
  test(`TestUninstalledBundleRefusesBeforeClaim/${bundle}`, { timeout: 20_000 }, async () => {
    const hub = new FakeHub();
    hub.items.set('wi_w426', workItem('wi_w426', { bundle_name: bundle }));
    const rig = await newTestRuntime({ workflowsDir: builtinWorkflows }, hub);
    // the pre-claim lane stage (D1f's stageCheckedLane) runs checkBundle first; the stand-in does just that
    coreSeams.stageCheckedLane = async (_r, host, wi, project, b) => {
      await host.checkBundle(wi, project, b);
      return null;
    };
    try {
      const err = await settled(start(rig.r, null, 'wi_w426', {}));
      const ae = asPfError(err);
      assert.equal(ae?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${err}`);
      assert.ok(ae!.detail.includes(`WFC-123 the work item's lane ${bundle} is not in this daemon's lane set`), ae!.detail);
      assert.ok(ae!.detail.includes('stays queued'), ae!.detail);
      assert.equal(hub.claimCount(), 0);
      assert.equal(rig.engine.starts.length, 0);
    } finally {
      await rig.cleanup();
    }
  });
}

test('TestUninstalledBundleRefusesBeforeClaim', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime({ workflowsDir: builtinWorkflows });
  try {
    await checkBundle(rig.r, 'wi_ok', 'proj', 'develop');
    rig.r.cfg.workflowsDir = '';
    await checkBundle(rig.r, 'wi_ok', 'proj', 'feature-full');
  } finally {
    await rig.cleanup();
  }
});

test('TestRefusedBundlesNamesUninstalled', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime({ workflowsDir: builtinWorkflows });
  try {
    const bad = await refusedBundles(rig.r, [['proj', 'develop'], ['proj', 'chore'], ['proj', '']]);
    assert.equal(bad.has('proj develop'), false, `${[...bad]}`);
    assert.match(bad.get('proj chore')?.message ?? '', /WFC-123/);
    assert.equal(bad.size, 1);
  } finally {
    await rig.cleanup();
  }
});

// origin_test.go

test('TestOriginPersists', { timeout: 20_000 }, async () => {
  const origin = { kind: 'chat', owner: 'usr_1' };
  const rec = record({ ...jobFromRecord({ work_item_id: 'wi_o', state: 'running', origin } as never) });
  assert.deepEqual(rec.origin, origin);
});

test('TestStartRecordsItsOrigin', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_origin';
    await start(rig.r, null, wi, { origin: { kind: 'chat', owner: 'usr_1' } as never });
    assert.equal(jobInfo(rig.r, wi)?.origin?.owner, 'usr_1');
    const st = await loadState(rig.r.statePath);
    assert.equal(st.jobs?.length, 1);
    assert.equal(st.jobs![0]!.origin?.kind, 'chat');
  } finally {
    await rig.cleanup();
  }
});

// capsule_name_test.go

test('TestNewClaimCapsuleNamedBySlugAndFoundAfterRestart', { timeout: 20_000 }, async () => {
  // partial: the restart half (the restored record found under the same capsule dir) is restart.go's (D1e)
  const hub = new FakeHub();
  const wi = 'wi_n140';
  hub.items.set(wi, workItem(wi, { slug: 'proj#140', seq: 140 }));
  const rig = await newTestRuntime({ gitRemoteBase: '/hub/git/' }, hub);
  try {
    await start(rig.r, null, wi, {});
    const want = join(rig.ws, 'capsules', 'proj-140');
    const ji = jobInfo(rig.r, wi)!;
    assert.equal(ji.capsuleDir, want);
    assert.equal(ji.slug, 'proj#140');
    assert.ok(!ji.capsuleDir.includes('#'));
    assert.ok(ji.git.gitDir.endsWith(wi + '.git') && ji.git.remoteURL === '/hub/git/' + wi + '.git', `${ji.git.gitDir} ${ji.git.remoteURL}`);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.capsule_dir, want);
    assert.equal(recs[0]!.slug, 'proj#140');
  } finally {
    await rig.cleanup();
  }
});

// harness_claim_test.go: the workspace-yaml candidate refusals (LoadWorkspace); the lane-file cases of the same
// tests need a lane written through Go's workflowtest and D1f's lane stage, and are left out

for (const [name, yaml, want] of [
  ['unprefixed candidate', 'steps:\n  proj:\n    fix: { models: [pi:prov/flash, example-gateway/model-a] }\n',
    'steps.proj.fix.models[1]: "example-gateway/model-a" needs a harness prefix (pi:… or claude:…)'],
  ['unknown prefix', 'steps:\n  proj:\n    default: { models: [codex:gpt-6] }\n', 'unknown harness prefix "codex"'],
  ['empty model', 'steps:\n  proj:\n    default: { models: ["pi:"] }\n', 'names no model'],
  ['retired harness key', 'steps:\n  proj:\n    fix: { models: [claude:claude-opus-5-5], harness: claude }\n', 'steps.proj.fix.harness: the `harness` key was removed'],
] as const) {
  test(`TestCandidateFormatRefusesBeforeClaim/${name}`, { timeout: 20_000 }, async () => {
    const rig = await newTestRuntime({ workflowsDir: builtinWorkflows });
    try {
      await writeYaml(rig, yaml);
      const err = await settled(start(rig.r, null, 'wi_h175bad', {}));
      const ae = asPfError(err);
      assert.equal(ae?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${err}`);
      assert.ok(ae!.detail.includes(want), ae!.detail);
      assert.equal(rig.hub.claimCount(), 0);
      assert.equal(rig.engine.starts.length, 0);
    } finally {
      await rig.cleanup();
    }
  });
}

for (const [name, yaml, want] of [
  ['yaml claude off', 'steps:\n  proj:\n    fix: { models: [pi:prov/flash, claude:claude-opus-5-5:off] }\n',
    'steps.proj.fix.models[1]: "claude:claude-opus-5-5:off": effort "off" is not accepted by claude (it accepts low|medium|high|xhigh|max)'],
  ['yaml two efforts', 'steps:\n  proj:\n    default: { models: [pi:prov/flash:high:low] }\n', 'names two efforts'],
] as const) {
  test(`TestEffortRefusesBeforeClaim/${name}`, { timeout: 20_000 }, async () => {
    const rig = await newTestRuntime({ workflowsDir: builtinWorkflows });
    try {
      await writeYaml(rig, yaml);
      const err = await settled(start(rig.r, null, 'wi_h176bad', {}));
      const ae = asPfError(err);
      assert.equal(ae?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `${err}`);
      assert.ok(ae!.detail.includes(want), ae!.detail);
      assert.equal(rig.hub.claimCount(), 0);
      assert.equal(rig.engine.starts.length, 0);
    } finally {
      await rig.cleanup();
    }
  });
}
