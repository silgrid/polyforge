// carries: packages/workflow/src/model/agent.ts, packages/workflow/src/service/{index,installed}.ts, skills/polyforge/verbs/workflow-format.md
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatAgent, parseAgent } from '../src/model/index.ts';
import { customWorkflowsDir, workflow, type LaneRegistry } from '../index.ts';
import { laneCode, laneFiles, makeFactory, temp, writeLane } from './write-lane.ts';

const agent = '---\nmodels:\n  - pi:fixture/one:high\naccess: look\n---\n先问清给谁看。';

test('AGENT.md reads as models, access and a prompt, each of them optional, and writes back the same', () => {
  assert.deepEqual(parseAgent(agent), { models: ['pi:fixture/one:high'], access: 'look', prompt: '先问清给谁看。' });
  assert.equal(formatAgent(parseAgent(agent)), agent);
  for (const nothing of [undefined, '', '\n']) assert.deepEqual(parseAgent(nothing), { prompt: '' });
  assert.deepEqual(parseAgent('只有提示词。\n'), { prompt: '只有提示词。' });
  assert.deepEqual([formatAgent({ prompt: '' }), formatAgent({ prompt: '只有提示词。' })], ['', '只有提示词。']);
  for (const kept of [{ models: [], prompt: '没有自己的模型。' }, { prompt: '---\n画一条线开头。' }]) assert.deepEqual(parseAgent(formatAgent(kept)), kept);
  assert.throws(() => parseAgent('---\naccess: guard\n---\n'), /AGENT\.md 格式错误（可用：allow-all、look）: AGENT\.md\.access/);
  assert.throws(() => parseAgent('---\nmodels: [nope]\n---\n'), /AGENT\.md 格式错误: AGENT\.md\.models\[0\]/);
  assert.throws(() => parseAgent('---\nmodel: pi:a/b\n---\n'), /AGENT\.md\.model \(allowed: models, access\)/);
  assert.throws(() => parseAgent('---\n- look\n---\n'), /AGENT\.md 格式错误: AGENT\.md/);
  for (const open of ['---\naccess: look\n先问清给谁看。', '---\r\naccess: look\r\n', '---']) assert.throws(() => parseAgent(open), /AGENT\.md 格式错误：开头的 --- 没有结束的 ---/);
  for (const empty of ['---\n---\n正文\n\n---\n尾', '---\r\n---\r\n正文\n\n---\n尾']) assert.deepEqual(parseAgent(empty), { prompt: '正文\n\n---\n尾' });
  assert.deepEqual(parseAgent('---\n---'), { prompt: '' });
  assert.equal(parseAgent('先问清。\n\n---\n\n再动手。').prompt, '先问清。\n\n---\n\n再动手。');
});

test('AGENT.md is part of a workflow: its version, its history, a clone and a frozen snapshot, and a wrong one is refused', async t => {
  const factory = await makeFactory(t, ['alpha']), custom = customWorkflowsDir(await temp(t, 'agent-'));
  const { lanes } = workflow({ factory, custom });
  const files = laneFiles('own', false), without = await writeLane(lanes, 'own', files);
  assert.deepEqual(Object.keys(without.files).sort(), ['LANE.md', 'steps/work.md']);
  const withAgent = await writeLane(lanes, 'own', { ...files, 'AGENT.md': agent }, { ifHash: without.hash });
  assert.notEqual(withAgent.hash, without.hash);
  assert.equal((await lanes.read('own')).files['AGENT.md'], agent);
  const labels = (await lanes.versions('own')).map(({ label }) => label);
  assert.equal(labels.length, 2);
  assert.deepEqual(await Promise.all(labels.map(async label => (await lanes.versionContent('own', label)).files['AGENT.md'])), [undefined, agent]);
  assert.equal((await lanes.openCopy({ kind: 'clone', source: 'own', name: 'other' })).files['AGENT.md'], agent);

  const dir = join(await temp(t, 'snapshot-'), 'lane');
  await lanes.snapshot('own', dir, withAgent.pin);
  assert.equal(await readFile(join(dir, 'AGENT.md'), 'utf8'), agent);
  await lanes.frozen(dir, withAgent.pin);
  await rm(join(dir, 'AGENT.md'));
  await assert.rejects(lanes.frozen(dir, withAgent.pin), /lane_pin hash 不匹配/);
  await lanes.snapshot('own', dir, withAgent.pin);
  await lanes.snapshot('own', dir, without.pin);
  assert.equal(existsSync(join(dir, 'AGENT.md')), false);

  const cleared = await writeLane(lanes, 'own', { ...files, 'AGENT.md': '\n' }, { ifHash: withAgent.hash });
  assert.equal(cleared.hash, without.hash);
  const copy = await lanes.openCopy({ kind: 'edit', name: 'own' });
  for (const content of ['---\naccess: ask\n---\n', '---\naccess: look\n先问清给谁看。']) {
    const wrong = await lanes.writeCopy(copy.id, { path: 'AGENT.md', content });
    assert.match(wrong.errors.join(), /AGENT\.md 格式错误/);
    await assert.rejects(lanes.saveCopy(copy.id), laneCode('lane-invalid'));
  }
});

test('a version from the registry is held to the same check', async t => {
  const files = { ...laneFiles('shared', false), 'AGENT.md': '---\naccess: guard\n---\n' };
  const registry = { archive: async () => files } as unknown as LaneRegistry;
  const { lanes } = workflow({ factory: await makeFactory(t, ['alpha']), custom: customWorkflowsDir(await temp(t, 'registry-')), registry });
  await assert.rejects(lanes.read('shared', { name: 'shared', source: 'registry', version: 1, hash: `sha256:${'0'.repeat(64)}` }), /AGENT\.md 格式错误/);
});

test('the example of the workflow format article is saved as one workflow and read back as written', async t => {
  const article = await readFile(new URL('../../../skills/polyforge/verbs/workflow-format.md', import.meta.url), 'utf8');
  const files = Object.fromEntries(Array.from(article.matchAll(/^```(?:markdown|ts) ((?!weekly)\S+)\n([\s\S]*?)^```$/gm), m => [m[1]!, m[2]!]));
  const { access, models } = parseAgent(files['AGENT.md']);
  assert.deepEqual([access, models?.length], ['allow-all', 2]);
  const { lanes } = workflow({ factory: await makeFactory(t, ['alpha']), custom: customWorkflowsDir(await temp(t, 'skill-')) });
  const saved = await writeLane(lanes, 'develop', files);
  assert.deepEqual(saved.files, files);
});
