// Item 4's machine-read dependency line: `依赖：after #N[, after #M]` or `依赖：无`, read into the work items this one
// must wait for. Every expected value is spelled out by hand from the report the case builds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterDependenciesOf } from '../src/workflow/relations.ts';

const T = { timeout: 10_000 };

function doc(item4: string[]): string {
  return ['## 背景', '', 'x', '', '## 分析', '', '### 1. 改动范围', '', '- a', '', '### 4. 与其他未完成票的依赖或冲突', '', ...item4, '', '### 5. 相关记忆', '', '无', ''].join('\n');
}

test('after #N names the project work item by its sequence number, several in order, duplicates once', T, () => {
  assert.deepEqual(afterDependenciesOf(doc(['- proj#3 也改 core', '依赖：after #3, after #7，after #3']), 'proj'), ['proj#3', 'proj#7']);
});

test('a full slug is taken as written; the half-width colon reads alike', T, () => {
  assert.deepEqual(afterDependenciesOf(doc(['依赖: after proj#12']), 'proj'), ['proj#12']);
});

test('依赖：无, no line, or no section names nothing', T, () => {
  assert.deepEqual(afterDependenciesOf(doc(['依赖：无']), 'proj'), []);
  assert.deepEqual(afterDependenciesOf(doc(['- 无冲突']), 'proj'), []);
  assert.deepEqual(afterDependenciesOf('## 背景\n\nx\n', 'proj'), []);
});

test('only item 4 counts: the same line in another item is ignored', T, () => {
  const c = doc(['依赖：无']).replace('### 5. 相关记忆\n\n无', '### 5. 相关记忆\n\n依赖：after #9');
  assert.deepEqual(afterDependenciesOf(c, 'proj'), []);
});

test('another project\'s slug and words that are no after edge are skipped', T, () => {
  assert.deepEqual(afterDependenciesOf(doc(['依赖：after other#4, before #5, after #x, after #6']), 'proj'), ['proj#6']);
});

test('a list marker or backticks around the line still read', T, () => {
  assert.deepEqual(afterDependenciesOf(doc(['- `依赖：after #2`']), 'proj'), ['proj#2']);
});
