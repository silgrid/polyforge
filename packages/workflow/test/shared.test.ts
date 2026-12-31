import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  hasNews,
  LANE_AGENT_FILE,
  LANE_TRIAL_FILE,
  onlineMark,
  type LaneFiles,
  type ShareOrigin,
  type ShareRow,
} from '@polyforge/contract';
import { asPfError } from '@polyforge/kernel';
import { contentHash, LaneError, workflow } from '../index.ts';
import { laneCode, laneFiles, makeFactory, temp, writeLane } from './write-lane.ts';

async function setup(t: { after(fn: () => unknown): void }) {
  const factory = await makeFactory(t, ['alpha']);
  const root = await temp(t, 'wf-share-');
  const custom = join(root, 'custom-workflows');
  const manifestPath = join(custom, '_versions/lanes.json');
  const host = workflow({ factory, custom });
  return { factory, root, custom, manifestPath, ...host };
}

function makeOrigin(overrides: Partial<ShareOrigin> = {}): ShareOrigin {
  return {
    hub: 'team',
    user: 'usr_a',
    item: 'release',
    by: '小满',
    version: '20261230.1',
    at: '2026-12-30T08:00:00Z',
    hash: 'h1',
    ...overrides,
  };
}

function makeRow(overrides: Partial<ShareRow> = {}): ShareRow {
  return {
    hub: 'team',
    kind: 'workflow',
    user_id: 'usr_a',
    user_name: '小满',
    item: 'release',
    name: 'release',
    note: 'lane release',
    version: '20261230.1',
    hash: 'h1',
    shared_at: '2026-12-30T08:00:00Z',
    mine: false,
    removable: false,
    ...overrides,
  };
}

function fullWorkflowFiles(name: string, extra = ''): LaneFiles {
  const steps = [
    { id: 'work', run: 'session', brief: 'steps/work.md' },
    { id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md' },
    { id: 'check', run: 'scripts/run.ts', budget: '5m' },
  ];
  return {
    'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: release flow${extra}\nsteps: ${JSON.stringify(steps)}\n---\nrun ${name}${extra}\n`,
    'steps/work.md': `work step${extra}\n`,
    '_shared/steps/sync.md': `shared sync${extra}\n`,
    [LANE_AGENT_FILE]: `---\nmodels:\n  - pi:fixture/one:high\naccess: allow-all\n---\nagent prompt${extra}\n`,
    'scripts/run.ts': `import { helper } from './lib.ts';\nconsole.log(helper() + ${JSON.stringify(extra)});\n`,
    'scripts/lib.ts': `export const helper = () => 'ok${extra}';\n`,
  };
}

test('published versions cannot be overwritten even after replacement or restart while unpublished versions still can', async t => {
  const { factory, custom, lanes, shares } = await setup(t);
  const copy = await lanes.openCopy({ kind: 'new', name: 'custom-flow', summary: 'initial' });
  const files = laneFiles('custom-flow');
  for (const [path, content] of Object.entries(files)) {
    await lanes.writeCopy(copy.id, { path, content });
  }
  await lanes.writeCopy(copy.id, { path: LANE_TRIAL_FILE, content: 'paths: []\n' });
  const v1 = await lanes.saveCopy(copy.id);

  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'v1 overwritten\n' });
  assert.equal((await lanes.readCopy(copy.id)).canOverwrite, true);
  const v1Over = await lanes.saveCopy(copy.id, { overwrite: true });
  assert.equal(v1Over.versionLabel, v1.versionLabel);

  const payload = await shares.take('custom-flow', v1.versionLabel);
  assert.equal(payload.item, 'custom-flow');
  assert.equal(payload.name, 'custom-flow');
  assert.equal(payload.note, 'lane custom-flow');
  assert.equal(payload.version, v1.versionLabel);
  assert.equal(payload.content.files['steps/work.md'], 'v1 overwritten\n');
  assert.equal(LANE_TRIAL_FILE in payload.content.files, false);

  assert.equal(await shares.mark('custom-flow', v1.versionLabel, { hub: 'team', hash: 'pub-h1' }), undefined);
  await shares.mark('custom-flow', v1.versionLabel, { hub: 'team', hash: 'pub-h1' });
  await shares.mark('custom-flow', v1.versionLabel, { hub: 'lab', hash: 'pub-h1' });
  await shares.mark('custom-flow', v1.versionLabel, { hub: '', hash: 'pub-empty-hub' });
  await assert.rejects(shares.mark('custom-flow', 'no-such-version', { hub: 'team', hash: 'x' }), laneCode('lane-not-found'));
  assert.ok((await lanes.list()).some(entry => entry.name === 'custom-flow'));

  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'try overwrite published\n' });
  assert.equal((await lanes.readCopy(copy.id)).canOverwrite, false);
  await assert.rejects(lanes.saveCopy(copy.id, { overwrite: true }), laneCode('lane-conflict'));

  const v2 = await lanes.saveCopy(copy.id);
  assert.notEqual(v2.versionLabel, v1.versionLabel);
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'v2 overwritten\n' });
  assert.equal((await lanes.readCopy(copy.id)).canOverwrite, true);
  const v2Over = await lanes.saveCopy(copy.id, { overwrite: true });
  assert.equal(v2Over.versionLabel, v2.versionLabel);

  await shares.mark('custom-flow', v2.versionLabel, { hub: 'team', hash: 'pub-h2' });
  const versions = await lanes.versions('custom-flow');
  assert.deepEqual(versions[0]?.shared, [
    { hub: 'team', hash: 'pub-h1' },
    { hub: 'lab', hash: 'pub-h1' },
    { hub: '', hash: 'pub-empty-hub' },
  ]);
  assert.deepEqual(versions[1]?.shared, [{ hub: 'team', hash: 'pub-h2' }]);

  const listed = (await lanes.list()).find(entry => entry.name === 'custom-flow');
  assert.equal(listed?.shared?.length, 4);
  const liveRows = [makeRow({ item: 'custom-flow', name: 'custom-flow', hash: 'pub-h2', mine: true })];
  assert.equal(onlineMark('workflow', versions[0]?.shared, 'custom-flow', liveRows).length, 0);
  assert.equal(onlineMark('workflow', versions[1]?.shared, 'custom-flow', liveRows).length, 1);

  await lanes.useVersion('custom-flow', v1.versionLabel);
  const reopenedV1 = await lanes.openCopy({ kind: 'edit', name: 'custom-flow' });
  assert.equal(reopenedV1.began, v1.versionLabel);
  assert.equal(reopenedV1.canOverwrite, false);
  await assert.rejects(lanes.saveCopy(reopenedV1.id, { overwrite: true }), laneCode('lane-conflict'));

  const restarted = workflow({ factory, custom });
  await restarted.lanes.reconcile();
  assert.equal((await restarted.lanes.readCopy(reopenedV1.id)).canOverwrite, false);
  await assert.rejects(restarted.lanes.saveCopy(reopenedV1.id, { overwrite: true }), laneCode('lane-conflict'));

  const alphaEdit = await restarted.lanes.openCopy({ kind: 'edit', name: 'alpha' });
  await restarted.lanes.writeCopy(alphaEdit.id, { path: 'steps/work.md', content: 'alpha local\n' });
  const alphaV1 = await restarted.lanes.saveCopy(alphaEdit.id);
  await assert.rejects(restarted.shares.take('alpha', 'official'), laneCode('lane-not-found'));
  await restarted.shares.mark('alpha', alphaV1.versionLabel, { hub: 'team', hash: 'alpha-h1' });
  await assert.rejects(restarted.lanes.saveCopy(alphaEdit.id, { overwrite: true }), laneCode('lane-conflict'));
  await restarted.lanes.useVersion('alpha');
  const alphaListed = (await restarted.lanes.list()).find(entry => entry.name === 'alpha');
  assert.deepEqual(alphaListed?.shared, [{ hub: 'team', hash: 'alpha-h1' }]);
});

test('installed workflow acts as official, keeps local versions, supports keep and adopt, and persists across restart', async t => {
  const { factory, custom, lanes, shares } = await setup(t);
  const v1Files = fullWorkflowFiles('release', ' v1');
  const originV1 = makeOrigin({ version: '20261230.1', hash: 'h1' });

  const installedResult = await shares.install({ content: { files: v1Files }, origin: originV1 });
  assert.deepEqual(installedResult, { id: 'release' });
  assert.deepEqual(await shares.origin('release'), originV1);
  assert.equal(await shares.origin('alpha'), undefined);
  assert.deepEqual(await lanes.versions('release'), []);

  const listedInstall = (await lanes.list()).find(entry => entry.name === 'release');
  assert.deepEqual(listedInstall?.origin, originV1);
  assert.equal(listedInstall?.versionLabel, 'AIHub 20261230.1');
  assert.equal(listedInstall?.builtin, false);
  assert.equal(listedInstall?.readonly, false);

  const readInstall = await lanes.read('release');
  assert.equal(readInstall.versionLabel, 'AIHub 20261230.1');
  assert.deepEqual(readInstall.files, v1Files);

  const officialV1 = await lanes.versionContent('release', 'official');
  assert.deepEqual(officialV1.files, v1Files);
  assert.equal(officialV1.savedAt, originV1.at);
  await assert.rejects(shares.take('release', 'official'), laneCode('lane-not-found'));

  const edit = await lanes.openCopy({ kind: 'edit', name: 'release' });
  assert.equal(edit.canOverwrite, false);
  assert.equal(edit.began, undefined);
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'my local edit\n' });
  await assert.rejects(lanes.saveCopy(edit.id, { overwrite: true }), laneCode('lane-conflict'));

  await lanes.writeCopy(edit.id, {
    path: 'LANE.md',
    content: edit.files['LANE.md']!.replace('lane: release', 'lane: renamed-release'),
  });
  await assert.rejects(lanes.saveCopy(edit.id), laneCode('lane-name-conflict'));

  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: v1Files['LANE.md']! });
  const localV1 = await lanes.saveCopy(edit.id);
  assert.equal(localV1.files['steps/work.md'], 'my local edit\n');
  assert.equal((await lanes.versions('release')).length, 1);
  assert.equal((await lanes.versions('release'))[0]?.current, true);
  assert.deepEqual((await lanes.versionContent('release', 'official')).files, v1Files);

  const backOfficial = await lanes.useVersion('release');
  assert.deepEqual(backOfficial.files, v1Files);
  assert.equal(backOfficial.versionLabel, 'AIHub 20261230.1');
  assert.equal((await lanes.versions('release')).length, 1);
  assert.equal((await lanes.versions('release'))[0]?.current, undefined);

  const backLocal = await lanes.useVersion('release', localV1.versionLabel);
  assert.equal(backLocal.files['steps/work.md'], 'my local edit\n');
  assert.equal((await lanes.versions('release')).length, 1);
  assert.equal((await lanes.versions('release'))[0]?.current, true);

  const rowV2 = makeRow({ version: '20261231.2', hash: 'h2' });
  const rowV3 = makeRow({ version: '20261231.3', hash: 'h3' });
  const beforeKeep = (await lanes.list()).find(entry => entry.name === 'release');
  assert.equal(hasNews('workflow', beforeKeep?.origin, [rowV2], beforeKeep?.shared)?.hash, 'h2');

  assert.equal(await shares.keep('release', 'h2'), undefined);
  const afterKeep = (await lanes.list()).find(entry => entry.name === 'release');
  assert.equal(afterKeep?.origin?.seen, 'h2');
  assert.equal((await shares.origin('release'))?.seen, 'h2');
  assert.equal(hasNews('workflow', afterKeep?.origin, [rowV2], afterKeep?.shared), undefined);
  assert.equal(hasNews('workflow', afterKeep?.origin, [rowV3], afterKeep?.shared)?.hash, 'h3');

  const restarted = workflow({ factory, custom });
  await restarted.lanes.reconcile();
  const afterRestart = (await restarted.lanes.list()).find(entry => entry.name === 'release');
  assert.equal(afterRestart?.origin?.seen, 'h2');
  assert.equal((await restarted.lanes.read('release')).files['steps/work.md'], 'my local edit\n');

  const v3Files = fullWorkflowFiles('release', ' v3');
  const originV3 = makeOrigin({ version: '20261231.3', at: '2026-12-31T10:00:00Z', hash: 'h3' });
  assert.equal(await restarted.shares.adopt('release', { files: v3Files }, originV3), undefined);
  const adopted = await restarted.lanes.read('release');
  assert.deepEqual(adopted.files, v3Files);
  assert.equal(adopted.versionLabel, 'AIHub 20261231.3');
  assert.deepEqual((await restarted.lanes.versionContent('release', 'official')).files, v3Files);

  const versionsAfterAdopt = await restarted.lanes.versions('release');
  assert.equal(versionsAfterAdopt.length, 1);
  assert.equal(versionsAfterAdopt[0]?.label, localV1.versionLabel);
  assert.equal(versionsAfterAdopt[0]?.current, undefined);

  const listedAdopt = (await restarted.lanes.list()).find(entry => entry.name === 'release');
  assert.deepEqual(listedAdopt?.origin, originV3);
  assert.equal(hasNews('workflow', listedAdopt?.origin, [rowV3], listedAdopt?.shared), undefined);

  const restartedAgain = workflow({ factory, custom });
  await restartedAgain.lanes.reconcile();
  assert.deepEqual((await restartedAgain.lanes.read('release')).files, v3Files);
  assert.equal((await restartedAgain.lanes.useVersion('release', localV1.versionLabel)).files['steps/work.md'], 'my local edit\n');

  const untouchedFiles = fullWorkflowFiles('untouched', ' v1');
  const untouchedOrigin = makeOrigin({ item: 'untouched', by: '', version: '20261230.1', hash: 'u1' });
  assert.deepEqual(
    await restartedAgain.shares.install({ content: { files: untouchedFiles }, origin: untouchedOrigin }),
    { id: 'untouched' },
  );
  assert.equal((await restartedAgain.lanes.list()).find(entry => entry.name === 'untouched')?.origin?.by, '');
  const untouchedV2 = fullWorkflowFiles('untouched', ' v2');
  await restartedAgain.shares.adopt('untouched', { files: untouchedV2 }, makeOrigin({ item: 'untouched', version: '20261231.1', hash: 'u2' }));
  assert.deepEqual(await restartedAgain.lanes.versions('untouched'), []);
  assert.deepEqual((await restartedAgain.lanes.read('untouched')).files, untouchedV2);

  await restartedAgain.lanes.remove('untouched', { ifHash: contentHash(untouchedV2) });
  await assert.rejects(restartedAgain.lanes.read('untouched'), laneCode('lane-not-found'));
  assert.deepEqual(await restartedAgain.lanes.versions('untouched'), []);
});

test('workflow install preserves all files, rewrites lane name on rename/compare/adopt, rejects invalid payloads, and keeps claimed pins', async t => {
  const { root, custom, manifestPath, lanes, shares } = await setup(t);
  const baseFiles = fullWorkflowFiles('release', ' v1');
  const originV1 = makeOrigin({ item: 'release', version: '20261230.1', hash: 'h1' });

  await writeLane(lanes, 'release', laneFiles('release', false, ' existing'));
  const existingBefore = await lanes.read('release');

  const takenConflict = (err: unknown) => {
    if (err instanceof LaneError) return false;
    const pf = asPfError(err);
    return pf !== null && pf.httpStatus === 409 && (pf.extra?.toJSON() as { reason?: string } | undefined)?.reason === 'taken';
  };
  await assert.rejects(shares.install({ content: { files: baseFiles }, origin: originV1 }), takenConflict);
  await assert.rejects(shares.install({ content: { files: baseFiles }, origin: originV1 }, 'alpha'), takenConflict);
  assert.equal((await lanes.read('release')).hash, existingBefore.hash);

  assert.deepEqual(await shares.install({ content: { files: baseFiles }, origin: originV1 }, 'team-release'), { id: 'team-release' });
  const installed = await lanes.read('team-release');
  assert.equal(installed.header.lane, 'team-release');
  assert.equal(installed.files['steps/work.md'], baseFiles['steps/work.md']);
  assert.equal(installed.files['_shared/steps/sync.md'], baseFiles['_shared/steps/sync.md']);
  assert.equal(installed.files[LANE_AGENT_FILE], baseFiles[LANE_AGENT_FILE]);
  assert.equal(installed.files['scripts/run.ts'], baseFiles['scripts/run.ts']);
  assert.equal(installed.files['scripts/lib.ts'], baseFiles['scripts/lib.ts']);
  assert.equal((await lanes.read('release')).hash, existingBefore.hash);

  const claimDir = join(root, 'claimed-ticket');
  const claimed = await lanes.snapshot('team-release', claimDir);
  assert.equal(claimed.header.lane, 'team-release');

  const v2Files = fullWorkflowFiles('release', ' v2');
  const compared = await shares.compare('team-release', { files: v2Files });
  assert.match(compared.files['LANE.md']!, /^lane: team-release$/m);
  assert.equal(compared.files['steps/work.md'], v2Files['steps/work.md']);
  assert.equal(compared.files['scripts/lib.ts'], v2Files['scripts/lib.ts']);

  const originV2 = makeOrigin({ item: 'release', version: '20261231.2', hash: 'h2' });
  assert.equal(await shares.adopt('team-release', { files: v2Files }, originV2), undefined);
  const adopted = await lanes.read('team-release');
  assert.equal(adopted.header.lane, 'team-release');
  assert.match(adopted.files['LANE.md']!, /^lane: team-release$/m);
  assert.equal(adopted.files['scripts/run.ts'], v2Files['scripts/run.ts']);

  const pinnedAfterAdopt = await lanes.read('team-release', claimed.pin);
  assert.equal(pinnedAfterAdopt.hash, claimed.pin.hash);
  assert.equal(pinnedAfterAdopt.files['steps/work.md'], baseFiles['steps/work.md']);
  assert.equal((await lanes.frozen(claimDir, claimed.pin)).pin.hash, claimed.pin.hash);

  const dirsBefore = (await readdir(custom)).sort();
  const manifestBefore = await readFile(manifestPath, 'utf8');

  const badPayloads: LaneFiles[] = [
    { ...baseFiles, '../escape.md': 'evil\n' },
    (() => {
      const { 'steps/work.md': _, ...missingBrief } = baseFiles;
      return missingBrief;
    })(),
    {
      ...baseFiles,
      'LANE.md': baseFiles['LANE.md']!.replace('"run":"session"', '"run":"tool:bogus"'),
    },
    {
      ...baseFiles,
      'LANE.md': baseFiles['LANE.md']!.replace('summary:', 'unknown_key: 1\nsummary:'),
    },
  ];

  for (const bad of badPayloads) {
    await assert.rejects(
      shares.install({ content: { files: bad }, origin: makeOrigin({ item: 'bad-flow' }) }),
      laneCode('lane-invalid'),
    );
    await assert.rejects(
      shares.adopt('team-release', { files: bad }, makeOrigin({ item: 'release', hash: 'h-bad' })),
      laneCode('lane-invalid'),
    );
  }

  assert.deepEqual((await readdir(custom)).sort(), dirsBefore);
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBefore);
  assert.equal(existsSync(join(custom, 'bad-flow')), false);

  const badManifest = JSON.parse(manifestBefore);
  badManifest.lanes['team-release'].origin.content = 'not-a-hash';
  await writeFile(manifestPath, JSON.stringify(badManifest));
  await assert.rejects(lanes.list(), laneCode('lane-invalid'));
  await writeFile(manifestPath, manifestBefore);
  assert.ok((await lanes.list()).some(entry => entry.name === 'team-release'));
});
