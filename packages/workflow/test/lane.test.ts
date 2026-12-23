import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { authoringErrors, parseHeader, validateHeader, workflow } from '../index.ts';

const text = `---
format: 1
lane: sample
summary: 示例
steps:
  - id: prepare
    run: session
    brief: steps/a.md
    budget: 1h5m
    owes: [{file: notes.md}, evidence:green, {handoff: verdict}]
  - id: align
    run: tool:sync
    brief: steps/a.md
    back: [prepare]
---
正文不做判定。
`;

test('header checks format and references, not the path chosen by the author', () => {
  const validate = (md: string) => validateHeader(md, ['steps/a.md'], 'sample');
  assert.equal(validate(text).steps[1].brief, 'steps/a.md');
  assert.throws(() => validate(text.replace('align', 'session')), /reserved/);
  assert.throws(() => validate(text.replace('align', 'butler')), /reserved/);
  assert.doesNotThrow(() => validate(text.replace('align', 'sessions')));
  for (const metric of ['review', 'fixup', 'verification']) {
    assert.equal(validate(text.replace('run: session', `run: session\n    metric: ${metric}`)).steps[0].metric, metric);
  }
  for (const bad of ['verify', 'schema', '']) assert.throws(() => validate(text.replace('run: session', `run: session\n    metric: ${bad}`)), Error, bad);
  assert.doesNotThrow(() => validate(text.replace('[prepare]', '[align]')));
  assert.doesNotThrow(() => validate(text.replace('sync\n    brief: steps/a.md', 'sync')));
  for (const [key, bad] of [
    ['---', ''], ['format: 1', 'format: 2'], ['sample', 'other'], ['summary: 示例', ''],
    ['steps:', 'steps: ['], ['align', 'prepare'], ['align', 'A'], ['tool:sync', 'tool:unknown'],
    ['[prepare]', '[missing]'], ['brief: steps/a.md', ''], ['steps/a.md', 'steps/z.md'],
    ['1h5m', '0s'], ['1h5m', '1day'], ['evidence:green', 'note:abc'], ['file: notes.md', 'file: x, evidence: y'],
    ['steps:', 'done: {file: notes.md}\nsteps:'], ['steps:', 'done: [note:abc]\nsteps:'],
  ] as const) assert.throws(() => validate(text.replace(key, bad)), Error, bad);
});

test('claim freezes the exact lane and optional conflict brief; pinned reclaims ignore newer overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const factory = join(root, 'factory');
  const dir = join(factory, 'sample');
  await mkdir(join(dir, 'steps'), { recursive: true });
  await writeFile(join(dir, 'LANE.md'), text);
  await writeFile(join(dir, 'steps/a.md'), 'run');
  const { lanes } = workflow({ factory, workspace: root, version: 12 });
  const dest = join(root, 'snapshot');
  const { header, pin } = await lanes.snapshot('sample', dest);
  assert.deepEqual(header.steps[0].owes, [{file: 'notes.md'}, 'evidence:green', {handoff: 'verdict'}]);
  assert.equal(header.steps[1].brief, 'steps/a.md');
  assert.deepEqual(pin, { source: 'factory', name: 'sample', version: 12, hash: pin.hash });
  assert.match(pin.hash, /^sha256:[0-9a-f]{64}$/);
  const local = join(root, '.polyforge/workflows/sample');
  await mkdir(join(local, 'steps'), { recursive: true });
  await writeFile(join(local, 'LANE.md'), text);
  await writeFile(join(local, 'steps/a.md'), 'edit');
  assert.deepEqual((await lanes.snapshot('sample', join(root, 'resume'), pin)).pin, pin);
  const own = await lanes.snapshot('sample', join(root, 'own'));
  assert.equal(own.pin.source, 'workspace');
  const newer = workflow({ factory, workspace: root, version: 13, factoryAt: v => v === 12 ? factory : undefined });
  assert.deepEqual((await newer.lanes.read('sample', pin)).pin, pin);
  await assert.rejects(newer.lanes.read('sample', { ...pin, version: 11 }), /version/);
  await assert.rejects(lanes.read('sample', { ...own.pin, version: 1 }), /version/);
  await assert.rejects(lanes.read('sample', { ...pin, source: 'installed' as 'factory' }), /source/);
  await writeFile(join(local, 'steps/a.md'), 'later');
  await assert.rejects(lanes.snapshot('sample', join(root, 'moved'), own.pin), /hash/);
  assert.deepEqual((await lanes.frozen(join(root, 'own'), own.pin)).pin, own.pin);
  await writeFile(join(root, 'own/steps/a.md'), 'broken');
  await assert.rejects(lanes.frozen(join(root, 'own'), own.pin), /hash/);
  assert.equal(await readFile(join(dest, 'LANE.md'), 'utf8'), text);
  assert.equal(await readFile(join(dest, header.steps[1].brief!), 'utf8'), 'run');
});

test('shipped lanes declare the summary metric on their review and verification steps', async () => {
  const root = new URL('../../../workflows/', import.meta.url);
  const expected = {
    develop: { review: 'review', verify: 'verification' },
    epic: { review: 'review', verify: 'verification' },
    integrate: { review: 'review' },
    release: { verify: 'verification' },
  } as const;
  for (const [lane, metrics] of Object.entries(expected)) {
    const header = parseHeader(await readFile(new URL(`${lane}/LANE.md`, root), 'utf8'), lane);
    const declared = Object.fromEntries(header.steps.flatMap(step => step.metric ? [[step.id, step.metric]] : []));
    assert.deepEqual(declared, metrics, lane);
  }
  const developText = await readFile(new URL('develop/LANE.md', root), 'utf8');
  assert.deepEqual(parseHeader(developText, 'develop').steps.map(s => s.id), ['build', 'review', 'sync', 'verify', 'publish', 'merge']);
  assert.ok(developText.includes('review --resume'));
});

test('shipped lanes name what a finished run must have, and a step owes each of them', async () => {
  const root = new URL('../../../workflows/', import.meta.url);
  const expected = {
    develop: [{ handoff: 'verdict' }, { file: 'artifacts/verify/report.md' }, { evidence: 'plan-light' }],
    epic: [{ evidence: 'plan-full' }],
    integrate: [{ file: 'artifacts/integrate/gate-decision.json' }],
    release: [{ evidence: 'release' }, { evidence: 'release-verify' }],
  };
  for (const [lane, done] of Object.entries(expected)) {
    const header = parseHeader(await readFile(new URL(`${lane}/LANE.md`, root), 'utf8'), lane);
    assert.deepEqual(header.done, done, lane);
    assert.deepEqual(authoringErrors(header), [], lane);
  }
});
