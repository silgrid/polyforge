import assert from 'node:assert/strict';
import test from 'node:test';
import { diffContent, isBuiltin, laneBody, latestVersionForHash, versionKeyLabel, versionLabelForHash } from '../src/workflow/model.ts';

const hash = (char: string) => `sha256:${char.repeat(64)}`;
const versions = [
  { label: '20261219.1', hash: hash('a'), savedAt: '2026-12-19T01:00:00Z' },
  { label: '20261219.2', hash: hash('b'), savedAt: '2026-12-19T02:00:00Z' },
  { label: '20261220.1', hash: hash('a'), savedAt: '2026-12-20T01:00:00Z' },
];

test('a repeated content hash displays its latest version number', () => {
  assert.equal(versionLabelForHash(versions, hash('a')), '20261220.1');
  assert.equal(versionLabelForHash(versions, 'a'.repeat(12)), '20261220.1');
  assert.equal(versionLabelForHash(versions, hash('b')), '20261219.2');
  assert.equal(versionLabelForHash(versions, hash('c')), undefined);
  assert.equal(latestVersionForHash(versions, hash('a'))?.label, '20261220.1');
});

test('isBuiltin includes both official and customized built-in lanes', () => {
  assert.equal(isBuiltin({ builtin: true }), true);
  assert.equal(isBuiltin({ builtin: false, customized: true }), true);
  assert.equal(isBuiltin({ builtin: false }), false);
});

test('an analysis version key shows its version number, or the short hash when the lane has no such version', () => {
  assert.equal(versionKeyLabel(`workspace:${'a'.repeat(12)}`, versions), '20261220.1');
  assert.equal(versionKeyLabel(`sha256:${'b'.repeat(64)}`, versions), '20261219.2');
  assert.equal(versionKeyLabel(`workspace:${'d'.repeat(12)}`, versions), `sha256:${'d'.repeat(12)}`);
  assert.equal(versionKeyLabel('v2', versions), 'v2');
  assert.equal(versionKeyLabel('builtin', versions), 'builtin');
});

test('laneBody strips the header and diffContent names equal content', () => {
  assert.equal(laneBody({ 'LANE.md': '---\nformat: 1\n---\n正文' }), '正文');
  assert.equal(laneBody({ 'LANE.md': '---\n---\n正文\n\n---\n尾' }), '正文\n\n---\n尾');
  const header = { format: 1 as const, lane: 'a', summary: 's', steps: [] };
  assert.deepEqual(diffContent({ name: 'a', summary: 's', header, body: '正文', files: {} },
    { name: 'a', summary: 's', header, body: '正文', files: {} }), ['与当前内容没有内容差异']);
});

test('diffContent tells an empty model chain of the start agent from following the host', () => {
  const content = (agent: string) => ({ header: { format: 1 as const, lane: 'a', summary: 's', steps: [] }, agent, files: {} });
  assert.deepEqual(diffContent(content('---\nmodels: []\n---\n先问清。'), content('先问清。')), ['启动智能体的模型：Pi 默认模型 → 跟随主机']);
});
