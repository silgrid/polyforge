// The analysis report's two machine-read lines about the work item — item 1's 组件 line and its 底层 line — read into
// the facts the station writes to AIHub. Every expected value is spelled out by hand from the report the case builds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analysisFactsOf } from '../src/workflow/analysisfacts.ts';

const T = { timeout: 10_000 };

function doc(item1: string[]): string {
  return ['## 背景', '', 'x', '', '## 分析', '', '### 1. 改动范围', '', '- a', '', ...item1, '', '### 2. 验收', '', '- AC1 x', ''].join('\n');
}

const est = '估算：app 新增 1 个文件、修改 2 个文件、单元 2 个';

test('repo-qualified names and 底层：是 read as written, deduplicated and sorted', T, () => {
  const r = analysisFactsOf(doc([est, '组件：2 个（app:web、`app:core`、app:core）', '底层：是（改了线协议的字段）', '涉及路径：app:src/a.ts']));
  assert.deepEqual(r, { ok: true, facts: { components: ['app:core', 'app:web'], foundational: true } });
});

test('a bare name takes the one repository the expected paths name', T, () => {
  const r = analysisFactsOf(doc([est, '组件：1 个（core）', '底层：否（只改内部实现）', '涉及路径：app:src/a.ts, app:src/b.ts']));
  assert.deepEqual(r, { ok: true, facts: { components: ['app:core'], foundational: false } });
});

test('zero components is a fact: an empty list', T, () => {
  const r = analysisFactsOf(doc([est, '组件：0 个', '底层：否（只改文档）', '涉及路径：app:docs/a.md']));
  assert.deepEqual(r, { ok: true, facts: { components: [], foundational: false } });
});

test('a bare name on a cross-repository ticket names no repository: nothing is written', T, () => {
  const r = analysisFactsOf(doc([est, '组件：2 个（core、lib:util）', '底层：否（x）', '涉及路径：app:src/a.ts, lib:util/b.ts']));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.why, /core/);
});

test('a report without the 底层 line answers why and no facts', T, () => {
  const r = analysisFactsOf(doc([est, '组件：1 个（app:core）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.why, /底层/);
});

test('a report without the 组件 line answers why and no facts', T, () => {
  const r = analysisFactsOf(doc([est, '底层：是（x）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.why, /组件/);
});

test('a count above zero with no names listed is not a list', T, () => {
  const r = analysisFactsOf(doc([est, '组件：2 个', '底层：否（x）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
});

test('two 底层 lines that disagree are no answer', T, () => {
  const r = analysisFactsOf(doc([est, '组件：1 个（app:core）', '底层：是（a）', '底层：否（b）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
});

test('a 底层 value other than 是/否 is no answer', T, () => {
  const r = analysisFactsOf(doc([est, '组件：1 个（app:core）', '底层：可能（a）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
});

test('the lines count only inside item 1: the same text under item 2 is not read', T, () => {
  const content = ['## 分析', '', '### 1. 改动范围', '', est, '涉及路径：app:src/a.ts', '', '### 2. 验收', '', '组件：1 个（app:core）', '底层：是（a）', ''].join('\n');
  assert.equal(analysisFactsOf(content).ok, false);
});

test('no analysis section answers why', T, () => {
  const r = analysisFactsOf('## 背景\n\nx\n');
  assert.equal(r.ok, false);
});

test('a name with a space is refused, not trimmed into another name', T, () => {
  const r = analysisFactsOf(doc([est, '组件：1 个（app:co re）', '底层：否（x）', '涉及路径：app:src/a.ts']));
  assert.equal(r.ok, false);
});
