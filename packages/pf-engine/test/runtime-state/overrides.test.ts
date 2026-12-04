// overrides.test.ts — the Go tests of runtime/stepoverrides.go,
// claimedparams.go, w78/w79 and the overlay tier, ported by name
// (polyforge#286 dev.29 D1a). A Go test that drives a whole claim (Start →
// claimScene → Stop) is ported at the writer it exercises: the "fresh
// capsule" is a scene dir whose overlay is what the capsule chain carries,
// the claim's publish is the injected commitPush (Go's pendingPublishFn).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRFC3339Nano, readStepOverrides, writeStepOverrides, type StepOverride, type StepOverrides } from '@polyforge/pf-core/capsule';
import { asPfError } from '@polyforge/pf-core/errors';
import type { api } from '@polyforge/pf-core/contract';
import type { CommitPushResult } from '@polyforge/pf-engine/gitops';
import {
  OverridePostureBlocked, OverridePosturePaused, OverridePostureRunning, StatePaused, StateRunning, StepParamsKey,
  applyAspect, applyAspectAt, applyStepOverrideTurn, clearPendingOverrides, jobFromRecord, mergePendingAspects, mergedStepOverrides,
  newRuntimeCore, overrideSeams, pendingOverridesPath, pendingStepOverrides, readPendingOverrides, savePendingOverrides,
  writeClaimedStepParams, writePendingStepOverrides,
  type CommitPushFn, type JobCore, type OverrideChange, type RuntimeCore,
} from '../../src/runtime/state/index.ts';
import { fakeHub } from './hub.ts';
import { w079Lane, w79ParamsLane, writeLane } from './lane.ts';

const T = { timeout: 30_000 };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'd1a-ov-'));
}

function core(hub = fakeHub()): RuntimeCore {
  return newRuntimeCore({ dataDir: join(tmp(), 'data') }, hub);
}

const ok = (pushed = true): CommitPushResult => ({ sha: 'abc', pushed, timings: { commitMs: 0, pushMs: 0 }, err: null });
const pushOK: CommitPushFn = async () => ok();
const pushFails: CommitPushFn = async () => ({ ...ok(false), err: new Error('injected: the hub is unreachable') });
const noPush: CommitPushFn = async () => {
  throw new Error('no push expected');
};

/** A job on a scene dir whose lane snapshot is lane (the claim's fresh capsule). */
function sceneJob(wi: string, state: string, lane = w079Lane, bundle = 'demo-bundle'): JobCore {
  const dir = tmp();
  writeLane(join(dir, 'workflows'), bundle, lane);
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  const j = jobFromRecord({ work_item_id: wi } as never);
  Object.assign(j, { project: 'proj', state, capsuleDir: dir, bundleName: bundle });
  j.git = { ...j.git, capsuleDir: dir };
  return j;
}

/** The re-claim's fresh clone: a new scene carrying the previous scene's overlay (the capsule chain). */
function reclone(prev: JobCore, lane = w079Lane): JobCore {
  const j = sceneJob(prev.wi, StateRunning, lane);
  const src = join(prev.capsuleDir, 'runtime-state', 'step-overrides.json');
  if (existsSync(src)) cpSync(src, join(j.capsuleDir, 'runtime-state', 'step-overrides.json'));
  return j;
}

function steps(ov: StepOverrides): Record<string, StepOverride | null> {
  return ov.steps ?? {};
}

const residueAt = () => new Date(Date.now() - 3_600_000).toISOString();

test('TestMergePendingAspects', T, () => {
  const capsuleOv: StepOverrides = {
    steps: {
      fix: { models: ['pi:ov/old-chain'], models_by: 'usr_0', skip: false, skip_by: 'usr_0' },
      review: { models: ['pi:ov/review-old'] },
      release: {},
    },
  };
  const pending = {
    fix: { skip: true, skip_by: 'usr_1' },
    review: { models: ['pi:ov/review-new'], models_by: 'usr_1' },
    release: { skip: true, skip_by: 'usr_1' },
  };
  const out = steps(mergePendingAspects(capsuleOv, pending));
  assert.deepEqual(out['fix'], { models: ['pi:ov/old-chain'], models_by: 'usr_0', skip: true, skip_by: 'usr_1', skip_at: undefined });
  assert.deepEqual(out['review']?.models, ['pi:ov/review-new']);
  assert.ok(Object.hasOwn(out, 'release'));
});

test('TestMergePendingAspectsComparesAspectTimes', T, () => {
  const t1 = '2026-11-15T01:00:00+08:00';
  const t1Utc = '2026-11-14T17:00:00Z';
  const t2 = '2026-11-14T18:00:00Z';
  const t2f = '2026-11-14T18:00:00.5Z';
  const capsuleOv: StepOverrides = {
    steps: {
      newer: { models: ['cap'], models_by: 'usr_0', models_at: t2 },
      equal: { models: ['cap'], models_by: 'usr_0', models_at: t1Utc },
      older: { models: ['cap'], models_by: 'usr_0', models_at: t2 },
      untimedCap: { models: ['cap'], models_by: 'usr_0' },
      untimedPend: { models: ['cap'], models_by: 'usr_0', models_at: t1 },
      tombOlder: { models: ['cap'], models_by: 'usr_0', models_at: t2 },
      tombNewer: { models: ['cap'], models_by: 'usr_0', models_at: t2 },
      clearedCap: { models_by: 'usr_0', models_at: t2 },
      skipOlder: { skip: true, skip_by: 'usr_0', skip_at: t2 },
      skipNewer: { skip: false, skip_by: 'usr_0', skip_at: t2 },
      mixedAspects: { models: ['cap'], models_by: 'usr_0', models_at: t2, skip: false, skip_by: 'usr_0', skip_at: t1 },
    },
  };
  const pending: Record<string, StepOverride> = {
    newer: { models: ['pend'], models_by: 'usr_1', models_at: t2f },
    equal: { models: ['pend'], models_by: 'usr_1', models_at: t1 },
    older: { models: ['pend'], models_by: 'usr_1', models_at: t1 },
    untimedCap: { models: ['pend'], models_by: 'usr_1', models_at: t1 },
    untimedPend: { models: ['pend'], models_by: 'usr_1' },
    tombOlder: { models_cleared: true, models_by: 'usr_1', models_at: t1 },
    tombNewer: { models_cleared: true, models_by: 'usr_1', models_at: t2f },
    clearedCap: { models: ['pend'], models_by: 'usr_1', models_at: t1 },
    skipOlder: { skip: false, skip_by: 'usr_1', skip_at: t1 },
    skipNewer: { skip: true, skip_by: 'usr_1', skip_at: t2f },
    mixedAspects: { models: ['pend'], models_by: 'usr_1', models_at: t1, skip: true, skip_by: 'usr_1', skip_at: t2 },
  };
  const out = steps(mergePendingAspects(capsuleOv, pending));
  const chain = (id: string) => (out[id]?.models ? `${out[id]!.models![0]}/${out[id]!.models_by}` : '<none>');
  const skip = (id: string) => (out[id]?.skip === undefined || out[id]?.skip === null ? '<none>' : `${out[id]!.skip}/${out[id]!.skip_by}`);
  assert.deepEqual(
    [chain('newer'), chain('equal'), chain('older'), chain('untimedCap'), chain('untimedPend'), chain('tombOlder'), chain('tombNewer'), chain('clearedCap'), skip('skipOlder'), skip('skipNewer'), chain('mixedAspects'), skip('mixedAspects')],
    ['pend/usr_1', 'pend/usr_1', 'cap/usr_0', 'pend/usr_1', 'cap/usr_0', 'cap/usr_0', '<none>', '<none>', 'true/usr_0', 'true/usr_1', 'cap/usr_0', 'true/usr_1'],
  );
  assert.equal(out['tombNewer']?.models_at, t2f);
  assert.equal(out['tombNewer']?.models_by, 'usr_1');
  assert.ok(!out['tombNewer']?.models_cleared);
  assert.equal(out['clearedCap']?.models_at, t2);
  assert.equal(out['clearedCap']?.models_by, 'usr_0');
});

test('TestW78ApplyAspectParam', T, () => {
  const entries: Record<string, StepOverride | null> = {};
  const set = (name: string, value: string, by: string): OverrideChange => ({ step: 'fix', operator: by, param: { name, value } });
  const clear = (name: string, by: string): OverrideChange => ({ step: 'fix', operator: by, clearParam: name });
  let { changed, entry: e } = applyAspect(entries, set('image', 'reg/img:2', 'usr_1'), false);
  assert.ok(changed);
  const img = { ...e.params!['image']! };
  assert.equal(img.value, 'reg/img:2');
  assert.equal(img.by, 'usr_1');
  assert.ok(!img.cleared);
  assert.notEqual(parseRFC3339Nano(img.at ?? ''), null);
  assert.ok(e.models === undefined && e.skip === undefined);
  ({ changed, entry: e } = applyAspect(entries, set('image', 'reg/img:2', 'usr_9'), false));
  assert.ok(!changed);
  assert.deepEqual(e.params!['image'], img);
  ({ changed, entry: e } = applyAspect(entries, set('flag', '', 'usr_1'), false));
  assert.ok(changed && e.params!['flag']!.value === '' && !e.params!['flag']!.cleared);
  const flag = { ...e.params!['flag']! };
  ({ changed, entry: e } = applyAspect(entries, set('image', 'reg/img:3', 'usr_2'), false));
  assert.ok(changed && e.params!['image']!.value === 'reg/img:3' && e.params!['image']!.by === 'usr_2');
  assert.deepEqual(e.params!['flag'], flag);
  ({ changed, entry: e } = applyAspect(entries, clear('image', 'usr_3'), false));
  assert.ok(changed);
  const p = e.params!['image']!;
  assert.ok(p.cleared && !p.value && p.by === 'usr_3' && p.at);
  assert.ok(!applyAspect(entries, clear('image', 'usr_4'), false).changed);
  ({ changed, entry: e } = applyAspect(entries, clear('ghost', 'usr_4'), false));
  assert.ok(!changed && e.params!['ghost'] === undefined);
  const pend: Record<string, StepOverride | null> = {};
  const sealedClear = applyAspect(pend, clear('image', 'usr_5'), true);
  const tomb = sealedClear.entry.params?.['image'];
  assert.ok(sealedClear.changed && tomb?.cleared && tomb.by === 'usr_5');
});

test('TestW78MergePendingParams', T, async () => {
  const [t1, t2, t3] = ['2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z', '2026-11-16T12:00:00Z'];
  const capsuleOv: StepOverrides = {
    steps: {
      probe: {
        params: {
          image: { value: 'cap-img', by: 'usr_c', at: t2 },
          flag: { value: 'cap-flag', by: 'usr_c', at: t2 },
          keep: { value: 'k', by: 'usr_c', at: t1 },
          gone: { cleared: true, by: 'usr_c', at: t3 },
        },
      },
    },
  };
  const pending: Record<string, StepOverride> = {
    probe: {
      params: {
        image: { value: 'pend-old', by: 'usr_p', at: t1 },
        flag: { cleared: true, by: 'usr_p', at: t3 },
        extra: { value: 'x', by: 'usr_p', at: t3 },
        gone: { value: 'back', by: 'usr_p', at: t2 },
      },
    },
    fresh: { params: { p: { value: 'y', by: 'usr_p', at: t1 } } },
  };
  const { ov, applied } = mergedStepOverrides(capsuleOv, pending);
  assert.deepEqual(steps(ov)['probe']!.params, {
    image: { value: 'cap-img', by: 'usr_c', at: t2 },
    flag: { cleared: true, by: 'usr_p', at: t3 },
    keep: { value: 'k', by: 'usr_c', at: t1 },
    gone: { cleared: true, by: 'usr_c', at: t3 },
    extra: { value: 'x', by: 'usr_p', at: t3 },
  });
  assert.deepEqual(steps(ov)['fresh']!.params, { p: { value: 'y', by: 'usr_p', at: t1 } });
  assert.ok(applied.get('probe')!.params && applied.get('fresh')!.params);
  assert.deepEqual(steps(capsuleOv)['probe']!.params!['flag'], { value: 'cap-flag', by: 'usr_c', at: t2 });
  // the claim half: a blocked param write lands in the fresh capsule
  const r = core();
  const out = await applyStepOverrideTurn(r, 'wi_w78pm', { step: 'fix', operator: 'usr_1', param: { name: 'image', value: 'reg/img:9' } }, null, noPush);
  assert.ok(out.changed && out.posture === OverridePostureBlocked);
  const j = sceneJob('wi_w78pm', StateRunning);
  await writePendingStepOverrides(r, j, null, pushOK);
  const e = steps(await readStepOverrides(j.capsuleDir))['fix'];
  assert.equal(e?.params?.['image']?.value, 'reg/img:9');
  assert.equal(e?.params?.['image']?.by, 'usr_1');
});

test('TestOverrideTierAspect', T, async () => {
  const dir = tmp();
  const entries: Record<string, StepOverride | null> = {};
  let res = applyAspect(entries, { step: 'build', operator: 'usr_1', tier: 'main' }, false);
  assert.ok(res.changed && res.entry.tier === 'main' && res.entry.tier_by === 'usr_1' && res.entry.tier_at && !res.entry.tier_cleared);
  assert.ok(!applyAspect(entries, { step: 'build', operator: 'usr_2', tier: 'main' }, false).changed);
  entries['build']!.models = ['pi:prov/m'];
  await writeStepOverrides(dir, { steps: entries });
  const raw = readFileSync(join(dir, 'runtime-state', 'step-overrides.json'), 'utf8');
  assert.ok(raw.includes('"tier": "main"') && raw.includes('"models"'));
  const back = steps(await readStepOverrides(dir))['build'];
  assert.ok(back?.tier === 'main' && back.tier_by === 'usr_1' && back.models?.length === 1);
  res = applyAspectAt(entries, { step: 'build', operator: 'usr_3', clearTier: true }, true, false);
  assert.ok(res.changed && !res.entry.tier && res.entry.tier_by === 'usr_3' && res.entry.tier_at && res.entry.tier_cleared);
  assert.ok(!applyAspectAt(entries, { step: 'build', operator: 'usr_4', clearTier: true }, true, false).changed);
});

test('TestOverrideTierPendingMerge', T, () => {
  let { ov, applied } = mergedStepOverrides({ steps: { build: { tier: 'old', tier_by: 'usr_cap', tier_at: '2026-11-23T00:00:00Z' } } }, { build: { tier: 'new', tier_by: 'usr_pend', tier_at: '2026-11-23T01:00:00Z' } });
  assert.ok(steps(ov)['build']?.tier === 'new' && steps(ov)['build']?.tier_by === 'usr_pend' && applied.get('build')?.tier);
  ({ ov, applied } = mergedStepOverrides({ steps: { build: { tier: 'old', tier_by: 'usr_cap', tier_at: '2026-11-23T02:00:00Z' } } }, { build: { tier: 'new', tier_by: 'usr_pend', tier_at: '2026-11-23T01:00:00Z' } }));
  assert.ok(steps(ov)['build']?.tier === 'old' && !applied.get('build')?.tier);
  ({ ov, applied } = mergedStepOverrides({ steps: { build: { tier: 'old', tier_by: 'usr_cap', tier_at: '2026-11-23T00:00:00Z' } } }, { build: { tier_by: 'usr_clear', tier_at: '2026-11-23T03:00:00Z', tier_cleared: true } }));
  assert.ok(!steps(ov)['build']?.tier && steps(ov)['build']?.tier_by === 'usr_clear' && steps(ov)['build']?.tier_at === '2026-11-23T03:00:00Z' && applied.get('build')?.tier);
  ({ ov } = mergedStepOverrides({ steps: { build: { tier_by: 'usr_clear', tier_at: '2026-11-23T03:00:00Z' } } }, { build: { tier: 'old', tier_by: 'usr_pend', tier_at: '2026-11-23T02:00:00Z' } }));
  assert.ok(!steps(ov)['build']?.tier && steps(ov)['build']?.tier_at === '2026-11-23T03:00:00Z');
  ({ applied } = mergedStepOverrides({ steps: { build: { tier: 'old', tier_by: 'usr_cap', tier_at: '2026-11-23T00:00:00Z' } } }, { build: { skip: true, skip_at: '2026-11-23T05:00:00Z' } }));
  assert.ok(!applied.get('build')?.tier);
});

test('TestPendingOverrideConcurrentWritersKeepEveryEntry', T, async () => {
  const r = core();
  const n = 48;
  const outs = await Promise.all(
    Array.from({ length: n }, (_, i) => {
      const wi = `wi_ov10_${String(i).padStart(2, '0')}`;
      return applyStepOverrideTurn(r, wi, { step: 'fix', operator: 'usr_1', models: ['pi:ov/' + wi] }, null, noPush);
    }),
  );
  for (const o of outs) assert.ok(o.changed && o.posture === OverridePostureBlocked);
  const pend = await readPendingOverrides(r);
  let lost = 0;
  for (let i = 0; i < n; i++) {
    const wi = `wi_ov10_${String(i).padStart(2, '0')}`;
    const e = pend.get(wi)?.['fix'];
    if (!e || e.models?.length !== 1 || e.models[0] !== 'pi:ov/' + wi) lost++;
  }
  assert.equal(lost, 0);
});

test('TestPendingOverrideMaterializesAtClaim', T, async () => {
  const r = core();
  await savePendingOverrides(r, 'wi_ov4m', { fix: { models: ['pi:ov/pending-a'], models_by: 'usr_1' }, release: { skip: true, skip_by: 'usr_1' } });
  const j = sceneJob('wi_ov4m', StateRunning);
  await writePendingStepOverrides(r, j, null, pushOK);
  const ov = steps(await readStepOverrides(j.capsuleDir));
  assert.deepEqual([ov['fix']?.models, ov['fix']?.models_by, ov['release']?.skip], [['pi:ov/pending-a'], 'usr_1', true]);
  assert.equal((await readPendingOverrides(r)).get('wi_ov4m'), undefined);
});

test('TestTerminalCloseClearsPendingRecord', T, async () => {
  const r = core();
  await savePendingOverrides(r, 'wi_ov4n', { fix: { models: ['pi:ov/x'] } });
  // a blocked close leaves the record alone; the re-claim consumes it
  assert.ok((await readPendingOverrides(r)).get('wi_ov4n'));
  await writePendingStepOverrides(r, sceneJob('wi_ov4n', StateRunning), null, pushOK);
  assert.equal((await readPendingOverrides(r)).get('wi_ov4n'), undefined);
  // a terminal close clears it
  await savePendingOverrides(r, 'wi_ov4n', { fix: { models: ['pi:ov/y'] } });
  await clearPendingOverrides(r, 'wi_ov4n');
  assert.equal((await readPendingOverrides(r)).get('wi_ov4n'), undefined);
  assert.equal(existsSync(pendingOverridesPath(r)), false);
});

test('TestPendingOverrideClearTombstoneDropsCapsuleChain', T, async () => {
  const r = core();
  const wi = 'wi_ov11';
  const sealed = sceneJob(wi, StateRunning);
  await writeStepOverrides(sealed.capsuleDir, { steps: { review: { models: ['pi:ov/review-chain'], models_by: 'usr_0' }, fix: { models: ['pi:ov/fix-chain'], models_by: 'usr_0' } } });
  const clear: OverrideChange = { step: 'review', operator: 'usr_1', clearModels: true, sealedDir: sealed.capsuleDir };
  const out = await applyStepOverrideTurn(r, wi, clear, null, noPush);
  assert.ok(out.changed && out.posture === OverridePostureBlocked);
  const p = (await pendingStepOverrides(r, wi))!.get('review')!;
  assert.ok(p.models_cleared && (p.models === undefined || p.models === null));
  assert.ok(!(await applyStepOverrideTurn(r, wi, clear, null, noPush)).changed);
  const j = reclone(sealed);
  await writePendingStepOverrides(r, j, null, pushOK);
  const ov = steps(await readStepOverrides(j.capsuleDir));
  assert.ok(!ov['review']?.models);
  assert.deepEqual(ov['fix']?.models, ['pi:ov/fix-chain']);
});

test('TestPendingOverrideKeptUntilFirstPublish', T, async () => {
  const r = core();
  const wi = 'wi_ov14';
  await savePendingOverrides(r, wi, { fix: { models: ['pi:ov/kept'], models_by: 'usr_1' } });
  const j = sceneJob(wi, StateRunning);
  await writePendingStepOverrides(r, j, null, pushFails);
  assert.deepEqual(steps(await readStepOverrides(j.capsuleDir))['fix']?.models, ['pi:ov/kept']);
  assert.ok((await readPendingOverrides(r)).get(wi));
  let published = false;
  const j2 = reclone(j);
  await writePendingStepOverrides(r, j2, null, async () => {
    published = true;
    return ok();
  });
  assert.ok(published);
  assert.deepEqual(steps(await readStepOverrides(j2.capsuleDir))['fix']?.models, ['pi:ov/kept']);
  assert.equal((await readPendingOverrides(r)).get(wi), undefined);
});

/** residueAfterFailedClaimPublish: two stale pending chains, a claim whose publish failed. */
async function residueAfterFailedClaimPublish(r: RuntimeCore, wi: string): Promise<JobCore> {
  await savePendingOverrides(r, wi, {
    release: { models: ['pi:ov/stale'], models_by: 'usr_1', models_at: residueAt() },
    fix: { models: ['pi:ov/fix-pending'], models_by: 'usr_1', models_at: residueAt() },
  });
  const j = sceneJob(wi, StateRunning);
  r.jobs.set(wi, j);
  await writePendingStepOverrides(r, j, null, pushFails);
  assert.ok((await readPendingOverrides(r)).get(wi)?.['release']);
  return j;
}

/** assertNewerChainSurvivesReclaim: the blocked close drops the job; the re-claim merges the residue under the newer chain. */
async function assertNewerChainSurvivesReclaim(r: RuntimeCore, j: JobCore): Promise<void> {
  assert.deepEqual((await readPendingOverrides(r)).get(j.wi)?.['fix']?.models, ['pi:ov/fix-pending']);
  r.jobs.delete(j.wi);
  const j2 = reclone(j);
  await writePendingStepOverrides(r, j2, null, pushOK);
  const ov = steps(await readStepOverrides(j2.capsuleDir));
  assert.deepEqual([ov['release']?.models, ov['release']?.models_by], [['pi:ov/newer'], 'usr_2']);
  assert.deepEqual(ov['fix']?.models, ['pi:ov/fix-pending']);
}

test('TestPendingOverrideResidueDroppedByPublishedRunningWrite', T, async () => {
  const r = core();
  const wi = 'wi_ov16';
  await savePendingOverrides(r, wi, { release: { models: ['pi:ov/stale'], models_by: 'usr_1', models_at: residueAt() } });
  const j = sceneJob(wi, StateRunning);
  r.jobs.set(wi, j);
  await writePendingStepOverrides(r, j, null, pushFails);
  assert.ok((await readPendingOverrides(r)).get(wi));
  const out = await applyStepOverrideTurn(r, wi, { step: 'release', operator: 'usr_2', models: ['pi:ov/newer'] }, null, pushOK);
  assert.ok(out.changed && out.posture === OverridePostureRunning && out.published);
  r.jobs.delete(wi);
  const j2 = reclone(j);
  await writePendingStepOverrides(r, j2, null, pushOK);
  const e = steps(await readStepOverrides(j2.capsuleDir))['release'];
  assert.deepEqual([e?.models, e?.models_by], [['pi:ov/newer'], 'usr_2']);
});

test('TestPendingOverrideResidueYieldsToNewerSceneWrite', T, async () => {
  const r = core();
  const j = await residueAfterFailedClaimPublish(r, 'wi_ov17p');
  j.state = StatePaused;
  const out = await applyStepOverrideTurn(r, j.wi, { step: 'release', operator: 'usr_2', models: ['pi:ov/newer'] }, null, noPush);
  assert.ok(out.changed && out.posture === OverridePosturePaused && !out.published);
  await assertNewerChainSurvivesReclaim(r, j);
});

test('TestPendingOverrideResidueYieldsToFailedPushRunningWrite', T, async () => {
  const r = core();
  const j = await residueAfterFailedClaimPublish(r, 'wi_ov17r');
  const out = await applyStepOverrideTurn(r, j.wi, { step: 'release', operator: 'usr_2', models: ['pi:ov/newer'] }, null, pushFails);
  assert.ok(out.changed && out.posture === OverridePostureRunning && !out.published);
  assert.match(out.note, /^the overlay is written and its commit stands locally, but the chain push failed: injected/);
  await assertNewerChainSurvivesReclaim(r, j);
});

test('TestPendingOverrideTornRecordFailsClaim', T, async () => {
  const r = core();
  const torn = '{"wi_ov18": {"release": {"models": ["pi:ov/torn"';
  mkdirSync(join(pendingOverridesPath(r), '..'), { recursive: true });
  writeFileSync(pendingOverridesPath(r), torn);
  await assert.rejects(writePendingStepOverrides(r, sceneJob('wi_ov18', StateRunning), null, pushOK), /^Error: reading the recorded step overrides of wi_ov18: the pending step-override record does not parse/);
  assert.equal(readFileSync(pendingOverridesPath(r), 'utf8'), torn);
});

test('TestPendingOverrideMergeKeepsNewerCapsuleAspect', T, async () => {
  const r = core();
  const wi = 'wi_ov19k';
  for (const ch of [{ step: 'release', operator: 'usr_1', models: ['pi:ov/stale'] }, { step: 'fix', operator: 'usr_1', models: ['pi:ov/fix-pending'] }]) {
    assert.equal((await applyStepOverrideTurn(r, wi, ch, null, noPush)).posture, OverridePostureBlocked);
  }
  const j = sceneJob(wi, StateRunning);
  r.jobs.set(wi, j);
  await writePendingStepOverrides(r, j, null, pushFails);
  j.state = StatePaused;
  const out = await applyStepOverrideTurn(r, wi, { step: 'release', operator: 'usr_2', models: ['pi:ov/newer'] }, null, noPush);
  assert.ok(out.changed && out.posture === OverridePosturePaused && !out.published);
  r.jobs.delete(wi);
  const j2 = reclone(j);
  await writePendingStepOverrides(r, j2, null, pushOK);
  const ov = steps(await readStepOverrides(j2.capsuleDir));
  assert.deepEqual([ov['release']?.models, ov['release']?.models_by, ov['fix']?.models], [['pi:ov/newer'], 'usr_2', ['pi:ov/fix-pending']]);
});

test('TestPendingOverrideMergeDoesNotResurrectClearedChain', T, async () => {
  const r = core();
  const wi = 'wi_ov19c';
  await applyStepOverrideTurn(r, wi, { step: 'release', operator: 'usr_1', models: ['pi:ov/x'] }, null, noPush);
  const j = sceneJob(wi, StateRunning);
  r.jobs.set(wi, j);
  await writePendingStepOverrides(r, j, null, pushFails);
  const out = await applyStepOverrideTurn(r, wi, { step: 'release', operator: 'usr_2', clearModels: true }, null, pushOK);
  assert.ok(out.changed && out.posture === OverridePostureRunning);
  r.jobs.delete(wi);
  const j2 = reclone(j);
  await writePendingStepOverrides(r, j2, null, pushOK);
  assert.ok(!steps(await readStepOverrides(j2.capsuleDir))['release']?.models);
});

test('TestOverrideLiveStepNextDispatch', T, async () => {
  const r = core();
  const wi = 'wi_ov270';
  const j = sceneJob(wi, StateRunning);
  r.jobs.set(wi, j);
  const ex = { work_item_id: wi, workflow_status: 'running', current_step: 'fix', steps: { grill: { status: 'done', round: 1 }, fix: { status: 'in_progress', round: 1, candidate: 'pi:prov/old' }, release: { status: 'pending' } } };
  writeFileSync(join(j.capsuleDir, 'runtime-state', 'execution.json'), JSON.stringify(ex));
  const out = await applyStepOverrideTurn(r, wi, { step: 'fix', operator: 'usr_270', models: ['claude:strong'] }, null, pushOK);
  assert.ok(out.changed && out.posture === OverridePostureRunning);
  const e = steps(await readStepOverrides(j.capsuleDir))['fix'];
  assert.ok(e?.models?.[0] === 'claude:strong' && e.models_by === 'usr_270' && e.models_at);
  assert.deepEqual(JSON.parse(readFileSync(join(j.capsuleDir, 'runtime-state', 'execution.json'), 'utf8')), ex);
  await assert.rejects(applyStepOverrideTurn(r, wi, { step: 'fix', operator: 'usr_270', skip: true }, null, pushOK), (err: unknown) => {
    assert.equal(asPfError(err)?.code, 'DAEMON-409');
    assert.equal(asPfError(err)?.detail, 'step fix has a live dispatch (its status is in_progress): only a model chain or a tier is recorded for its next dispatch — the skip switch and a param need a step that has not started, or a parked work item');
    return true;
  });
});

/** The bounded half of TestStepOverridePushIs*: a hung push (it only ends with its signal) gives up at the bound. */
async function boundedOverride(): Promise<void> {
  const r = core();
  const j = sceneJob('wi_ov47', StateRunning);
  r.jobs.set(j.wi, j);
  const prev = overrideSeams.pushTimeoutMs;
  overrideSeams.pushTimeoutMs = 300;
  try {
    const hung: CommitPushFn = (signal) =>
      new Promise((resolve) => signal!.addEventListener('abort', () => resolve({ ...ok(false), err: new Error('git push: signal: killed (deadline exceeded)') }), { once: true }));
    const started = Date.now();
    const out = await applyStepOverrideTurn(r, j.wi, { step: 'release', operator: 'usr_1', models: ['pi:ov/newer'] }, null, hung);
    assert.ok(Date.now() - started < 5_000);
    assert.ok(out.changed && out.posture === OverridePostureRunning && !out.published && out.note !== '');
  } finally {
    overrideSeams.pushTimeoutMs = prev;
  }
}

test('TestStepOverridePushIsBoundedPauseNotBlocked', T, boundedOverride);
test('TestStepOverridePushIsBoundedWrapNotBlocked', T, boundedOverride);

// ---------------------------------------------------------------------------
// claimedparams.go (w79)

const w79Older = '2026-01-01T00:00:00Z';
const attr = (value: string, at: string) => ({ value, at });

function w79Job(wi: string, key: Record<string, unknown>): JobCore {
  const j = sceneJob(wi, StateRunning, w79ParamsLane);
  j.item = { id: wi, project: 'proj', attrs: { [StepParamsKey]: key } } as unknown as api.WorkItem;
  return j;
}

function cleared(hub: ReturnType<typeof fakeHub>, wi: string): boolean {
  return hub.attrsWrites.some((w) => w.id === wi && w.req.key === StepParamsKey && (w.req.value as { text?: string }).text === 'null');
}

test('TestW79ClaimMergesStepParams', T, async () => {
  const hub = fakeHub();
  const r = core(hub);
  const j = w79Job('wi_w79c', {
    build: { image: attr('reg/w79:1', w79Older) },
    review: { image: attr('reg/w79:2', w79Older), flag: attr('on', w79Older) },
    nosuch: { x: attr('y', w79Older) },
    merge: { image: attr('z', w79Older) },
  });
  const messages: string[] = [];
  await writeClaimedStepParams(r, j, null, async (_s, _o, message) => {
    messages.push(message);
    return ok();
  });
  const ov = steps(await readStepOverrides(j.capsuleDir));
  assert.deepEqual(ov['build']?.params?.['image'], { value: 'reg/w79:1', by: 'step_params', at: w79Older });
  assert.deepEqual([ov['review']?.params?.['image']?.value, ov['review']?.params?.['flag']?.value], ['reg/w79:2', 'on']);
  assert.ok(!Object.hasOwn(ov, 'nosuch'));
  assert.ok(!ov['merge']?.params || Object.keys(ov['merge'].params).length === 0);
  assert.ok(messages.some((m) => m.startsWith('step params:')));
  assert.ok(cleared(hub, 'wi_w79c'));
});

test('TestW79ClaimDropsUndeclaredStepParams', T, async () => {
  const hub = fakeHub();
  const r = core(hub);
  const j = w79Job('wi_w79d', {
    nosuch: { image: attr('x', w79Older) },
    build: { nosuch: attr('x', w79Older) },
    review: { image: attr('x'.repeat(257), w79Older) },
  });
  await writeClaimedStepParams(r, j, null, noPush);
  assert.deepEqual(steps(await readStepOverrides(j.capsuleDir)), {});
  assert.ok(cleared(hub, 'wi_w79d'));
});

test('TestW79ClaimKeepsKeyOnPublishFailure', T, async () => {
  const hub = fakeHub();
  const r = core(hub);
  const j = w79Job('wi_w79e', { build: { image: attr('reg/w79:1', w79Older) } });
  await writeClaimedStepParams(r, j, null, pushFails);
  assert.equal(steps(await readStepOverrides(j.capsuleDir))['build']?.params?.['image']?.value, 'reg/w79:1');
  assert.ok(!cleared(hub, 'wi_w79e'));
});

/** A re-claim of j over lane w79 with key back on the work item's attrs. */
function w79Reclaim(j: JobCore, key: Record<string, unknown>): JobCore {
  const j2 = reclone(j, w79ParamsLane);
  j2.item = { id: j.wi, project: 'proj', attrs: { [StepParamsKey]: key } } as unknown as api.WorkItem;
  return j2;
}

test('TestW79ClaimResidueYieldsToRunningWrite', T, async () => {
  const hub = fakeHub();
  const r = core(hub);
  const key = { build: { image: attr('reg/w79:1', w79Older) } };
  const j = w79Job('wi_w79f', key);
  r.jobs.set(j.wi, j);
  await writeClaimedStepParams(r, j, null, pushOK);
  const first = steps(await readStepOverrides(j.capsuleDir))['build']?.params?.['image'];
  assert.deepEqual([first?.value, first?.by], ['reg/w79:1', 'step_params']);
  await applyStepOverrideTurn(r, j.wi, { step: 'build', operator: 'usr_1', param: { name: 'image', value: 'reg/run:2' } }, null, pushOK);
  r.jobs.delete(j.wi);
  hub.attrsWrites.length = 0;
  const j2 = w79Reclaim(j, key);
  await writeClaimedStepParams(r, j2, null, pushOK);
  const p = steps(await readStepOverrides(j2.capsuleDir))['build']?.params?.['image'];
  assert.deepEqual([p?.value, p?.by], ['reg/run:2', 'usr_1']);
  assert.ok(cleared(hub, j.wi));
});

test('TestW79ClaimResidueByWriteTime', T, async () => {
  const hub = fakeHub();
  const r = core(hub);
  const j = w79Job('wi_w79g', { build: { image: attr('reg/w79:1', w79Older) } });
  r.jobs.set(j.wi, j);
  await writeClaimedStepParams(r, j, null, pushOK);
  await applyStepOverrideTurn(r, j.wi, { step: 'build', operator: 'usr_1', param: { name: 'image', value: 'reg/run:2' } }, null, pushOK);
  r.jobs.delete(j.wi);
  // the old residue loses to the running write
  const j2 = w79Reclaim(j, { build: { image: attr('reg/w79:1', w79Older) } });
  await writeClaimedStepParams(r, j2, null, pushOK);
  let p = steps(await readStepOverrides(j2.capsuleDir))['build']?.params?.['image'];
  assert.deepEqual([p?.value, p?.by], ['reg/run:2', 'usr_1']);
  // the re-queue's own newer write wins
  const newer = new Date(Date.now() + 3_600_000).toISOString();
  const j3 = w79Reclaim(j2, { build: { image: attr('reg/queued:9', newer) } });
  await writeClaimedStepParams(r, j3, null, pushOK);
  p = steps(await readStepOverrides(j3.capsuleDir))['build']?.params?.['image'];
  assert.deepEqual([p?.value, p?.by], ['reg/queued:9', 'step_params']);
});

test('TestClaimTierRevalidatesLane', T, async () => {
  const events: Array<{ wi: string; kind: string; body: Record<string, unknown> }> = [];
  const r = newRuntimeCore({ dataDir: join(tmp(), 'data'), eventTap: (wi, kind, body) => events.push({ wi, kind, body }) }, fakeHub());
  const wi = 'wi_tierclaim';
  const seed = {
    build: { tier: 'main', tier_by: 'usr_q', tier_at: '2026-11-23T01:00:00Z' },
    review: { tier: 'main', tier_by: 'usr_q', tier_at: '2026-11-23T01:00:00Z' },
    gone: { tier: 'judgment', tier_by: 'usr_q', tier_at: '2026-11-23T01:00:00Z' },
  };
  await savePendingOverrides(r, wi, structuredClone(seed));
  // a claim whose publish fails keeps the record — already without the dropped tier
  const j0 = sceneJob(wi, StateRunning, w79ParamsLane);
  await writePendingStepOverrides(r, j0, null, pushFails);
  const kept = (await readPendingOverrides(r)).get(wi)!;
  assert.ok(!kept['gone']?.tier && kept['build']?.tier === 'main');
  await savePendingOverrides(r, wi, structuredClone(seed));
  events.length = 0;
  const j = sceneJob(wi, StateRunning, w79ParamsLane);
  await writePendingStepOverrides(r, j, null, pushOK);
  const ov = steps(await readStepOverrides(j.capsuleDir));
  assert.equal(ov['build']?.tier, 'main');
  assert.equal(ov['review']?.tier, 'main');
  assert.ok(!ov['gone']?.tier);
  const dropped = events.filter((e) => e.kind === 'step_tier_dropped');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0]!.wi, wi);
  assert.equal(dropped[0]!.body['work_item'], wi);
  assert.equal(dropped[0]!.body['lane'], 'demo-bundle');
  assert.equal(dropped[0]!.body['reason'], 'step_missing');
  assert.equal(dropped[0]!.body['lane_errors'], '[]');
  assert.deepEqual(dropped[0]!.body['steps'], [{ step: 'gone', tier: 'judgment' }]);
});
