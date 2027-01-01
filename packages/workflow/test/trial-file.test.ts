import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseHeader, parseTrial as parse } from '../src/index.ts';
import { readLaneDirectory, workflow } from '../index.ts';
import { laneFiles, makeFactory, temp, writeLane } from './write-lane.ts';

const first = 'normal: [work, sync]\n';
const second = 'normal: [work]\n';

async function setup(t: TestContext) {
  const factory = await makeFactory(t);
  const custom = join(await temp(t, 'host-'), 'custom-workflows');
  const { lanes } = workflow({ factory, custom });
  const saved = await writeLane(lanes, 'notes', { ...laneFiles('notes'), 'trial.yaml': first });
  const copy = await lanes.openCopy({ kind: 'edit', name: 'notes' });
  return { factory, custom, lanes, saved, copy, formal: join(custom, 'notes/trial.yaml') };
}

test('saving a copy writes its trial data beside LANE.md and the lane reads it back', async t => {
  const { lanes, saved, formal, custom } = await setup(t);
  assert.equal(await readFile(formal, 'utf8'), first);
  assert.equal(saved.trial, first);
  assert.equal((await lanes.read('notes')).trial, first);
  assert.equal('trial.yaml' in saved.files, false);
  assert.equal((await readLaneDirectory(join(custom, 'notes'))).trial, first);
});

test('opening for edit, cloning and discarding all bring the saved trial data', async t => {
  const { lanes, copy, factory, custom } = await setup(t);
  await rm(join(custom, `_drafts/${copy.id}`), { recursive: true });
  await rm(join(custom, `_drafts/${copy.id}.json`));
  const opened = await lanes.openCopy({ kind: 'edit', name: 'notes' });
  assert.equal(opened.files['trial.yaml'], first);
  assert.equal(opened.hash, opened.baseHash);
  assert.equal((await lanes.openCopy({ kind: 'clone', name: 'twin', source: 'notes' })).files['trial.yaml'], first);
  await writeFile(join(factory, 'alpha/trial.yaml'), second);
  assert.equal((await lanes.read('alpha')).trial, second);
  assert.equal((await lanes.openCopy({ kind: 'clone', name: 'mine', source: 'alpha' })).files['trial.yaml'], second);
  await lanes.writeCopy(opened.id, { path: 'trial.yaml', content: second });
  await lanes.discardCopy(opened.id);
  const back = await lanes.readCopy(opened.id);
  assert.equal(back.files['trial.yaml'], first);
  assert.equal(back.hash, back.baseHash);
});

test('starting from an older version keeps the trial data the lane has now', async t => {
  const { lanes, copy } = await setup(t);
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'newer\n' });
  await lanes.writeCopy(copy.id, { path: 'trial.yaml', content: second });
  await lanes.saveCopy(copy.id);
  const [old] = await lanes.versions('notes');
  const started = await lanes.startFromVersion('notes', old!.label);
  assert.equal(started.files['steps/work.md'], 'do notes\n');
  assert.equal(started.files['trial.yaml'], second);
  assert.equal(started.hash, started.baseHash);
});

test('a change to the trial data alone is unsaved work, saves, and makes no new version', async t => {
  const { lanes, copy, saved, formal } = await setup(t);
  const changed = await lanes.writeCopy(copy.id, { path: 'trial.yaml', content: second });
  assert.notEqual(changed.hash, changed.baseHash);
  const again = await lanes.saveCopy(copy.id);
  assert.equal(await readFile(formal, 'utf8'), second);
  assert.equal(again.hash, saved.hash);
  assert.equal(again.versionLabel, saved.versionLabel);
  assert.equal((await lanes.versions('notes')).length, 1);
});

test('the lane has the same content identity with or without trial data, and a ticket never gets it', async t => {
  const { lanes, copy, saved, formal, custom } = await setup(t);
  await rm(join(custom, `_drafts/${copy.id}/trial.yaml`));
  const without = await lanes.saveCopy(copy.id);
  assert.equal(existsSync(formal), false);
  assert.equal(without.trial, undefined);
  assert.equal(without.hash, saved.hash);
  await writeFile(formal, first);
  const capsule = await temp(t, 'capsule-');
  assert.deepEqual((await lanes.snapshot('notes', capsule)).pin, saved.pin);
  assert.equal(existsSync(join(capsule, 'trial.yaml')), false);
});

test('switching a built-in to official preserves its trial.yaml and puts it back when returning to a local version', async t => {
  const { lanes } = await setup(t);
  const edit = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  await lanes.writeCopy(edit.id, { path: 'trial.yaml', content: first });
  const saved = await lanes.saveCopy(edit.id);
  assert.equal(saved.trial, first);
  const [v1] = await lanes.versions('alpha');
  assert.ok(v1);

  const official = await lanes.useVersion('alpha');
  assert.equal(official.builtin, true);
  assert.equal(official.trial, undefined);

  const back = await lanes.useVersion('alpha', v1!.label);
  assert.equal(back.builtin, false);
  assert.equal(back.trial, first);
  assert.equal((await lanes.read('alpha')).trial, first);

  await lanes.useVersion('alpha');
  const editAgain = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  assert.equal(editAgain.files['trial.yaml'], first);
  await lanes.writeCopy(editAgain.id, { path: 'steps/work.md', content: 'from official with trial\n' });
  const savedAgain = await lanes.saveCopy(editAgain.id);
  assert.equal(savedAgain.trial, first);
});

test('a trial-only save on a pre-using manifest record adds no extra version', async t => {
  const { lanes, copy, custom } = await setup(t);
  const manifestPath = join(custom, '_versions/lanes.json');
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete doc.lanes.notes.using;
  await writeFile(manifestPath, JSON.stringify(doc));
  const metaPath = join(custom, `_drafts/${copy.id}.json`);
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  delete meta.began;
  await writeFile(metaPath, JSON.stringify(meta));
  await lanes.writeCopy(copy.id, { path: 'trial.yaml', content: second });
  const saved = await lanes.saveCopy(copy.id);
  assert.equal(saved.trial, second);
  assert.equal((await lanes.versions('notes')).length, 1);
});

const header = parseHeader(`---
format: 1
lane: notes
summary: notes
steps:
  - {id: work, run: session, brief: work.md, owes: [{file: artifacts/a.md}, {evidence: fast}]}
  - {id: sync, run: 'tool:sync'}
  - {id: merge, run: 'tool:merge'}
---
`);

const parseTrial = (text: string, lane: typeof header) => parse(text, lane, { session: ['code'], 'tool:sync': ['code'] });

test('trial data reads into steps with what each one pretends to deliver', () => {
  const { paths, problems } = parseTrial(`
normal: [{work: {code: true, handoff: {verdict: redo, count: 2}}}, {sync: {code: false}}, merge]
rework: 没有返工
failed: [{work: {status: fail, red: [fast], missing: ['file:artifacts/a.md']}}, {merge: {status: fail}}, ask]
empty: [work, fail]
`, header);
  assert.deepEqual(problems, []);
  assert.deepEqual(paths, {
    normal: { items: [
      { step: 'work', says: { flags: { code: true }, handoff: { verdict: 'redo', count: '2' } } },
      { step: 'sync', says: { flags: { code: false } } },
      { step: 'merge', says: {} },
    ], end: 'done' },
    rework: { reason: '没有返工' },
    failed: { items: [
      { step: 'work', says: { status: 'fail', red: ['fast'], missing: ['file:artifacts/a.md'] } }, { step: 'merge', says: { status: 'fail' } },
    ], end: 'ask' },
    empty: { items: [{ step: 'work', says: {} }], end: 'fail' },
  });
});

test('plain trial data without business flags refuses code on session steps', () => {
  const plain = parseHeader(`---
format: 1
lane: digest
summary: digest
steps:
  - {id: summarize, run: session, brief: summarize.md}
---
`);
  const path = parse('normal: [{summarize: {code: true}}]', plain).paths.normal!;
  assert.ok('error' in path);
  assert.deepEqual([path.at, path.error], ['summarize', 'summarize 有不认识的写法 code；可用的：handoff、red、missing、status']);
});

test('trial data names the wrong key, step or item and lists what may be written', () => {
  const error = (item: string) => {
    const path = parseTrial(`normal: [${item}]`, header).paths.normal!;
    assert.ok('error' in path, item);
    return [path.at, path.error];
  };
  assert.deepEqual(error('work, review'), ['review', '试跑数据里的 review 在工作流里没有了；可用的步骤：work、sync、merge']);
  assert.deepEqual(error('{work: {codes: true}}'), ['work', 'work 有不认识的写法 codes；可用的：code、handoff、red、missing、status']);
  assert.deepEqual(error('{sync: {red: [fast]}}'), ['sync', 'sync 有不认识的写法 red；可用的：code、status']);
  assert.deepEqual(error('{merge: {code: true}}'), ['merge', 'merge 有不认识的写法 code；可用的：status']);
  assert.deepEqual(error("{work: {missing: ['file:b.md']}}"), ['work', 'work 不欠 file:b.md；可用的：file:artifacts/a.md、evidence:fast']);
  assert.deepEqual(error('{work: {status: done}}'), ['work', 'work 的 status 只能写 fail、ask']);
  assert.deepEqual(error('{merge: {status: ask}}'), ['merge', 'merge 的 status 只能写 fail']);
  assert.deepEqual(error('ask, work'), ['ask', 'ask 只能写在最后']);
  assert.match(String(error('{work: {code: 1}}')[1]), /work 的 code/);
  assert.match(String(error('{work: {red: fast}}')[1]), /work 的 red/);
  assert.match(String(error('{work: {handoff: [a]}}')[1]), /work 的 handoff/);
  assert.match(String(error('[work, sync]')[1]), /第 1 项/);
  const rest = parseTrial('normal: []\nextra: [work]', header);
  assert.deepEqual(rest.problems, ['试跑数据有不认识的键 extra；可用的：normal、rework、failed、empty']);
  assert.match('error' in rest.paths.normal! ? rest.paths.normal.error : '', /写成步骤的列表，或一句不适用的原因/);
  assert.match('error' in rest.paths.empty! ? rest.paths.empty.error : '', /没有写 empty/);
  assert.match(parseTrial('normal: [', header).problems.join(), /trial\.yaml 读不出来/);
  assert.match(parseTrial('- work', header).problems.join(), /trial\.yaml 要写/);
});

test('trial data allows red and missing on script steps and checks missing against script owes', () => {
  const scriptLane = parseHeader(`---
format: 1
lane: digest
summary: digest
steps:
  - {id: fetch, run: scripts/fetch.ts, budget: 5m, owes: [{file: artifacts/sources.json}, {evidence: fetch}, {evidence: schema}]}
---
`);
  const parsed = parse(`
normal: [fetch]
rework: no rework
failed: [{fetch: {red: [fetch], status: fail}}, ask]
empty: [{fetch: {missing: ['file:artifacts/sources.json', 'evidence:schema']}}, ask]
`, scriptLane);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.paths.failed, {
    items: [{ step: 'fetch', says: { red: ['fetch'], status: 'fail' } }],
    end: 'ask',
  });
  assert.deepEqual(parsed.paths.empty, {
    items: [{ step: 'fetch', says: { missing: ['file:artifacts/sources.json', 'evidence:schema'] } }],
    end: 'ask',
  });
  const bad = parse("normal: [{fetch: {missing: ['evidence:unknown']}}]", scriptLane).paths.normal!;
  assert.ok('error' in bad);
  assert.match(bad.error, /fetch 不欠 evidence:unknown/);
});
