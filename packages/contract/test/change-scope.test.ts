// Item 1 of a ticket's analysis, read into the paths, the estimate and the two facts AIHub schedules by. A line that
// does not state its part plainly is a problem, never a guess.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptanceProblems, changeScopeOf, checkableCriterion } from '../src/contract/index.ts';

const estimate = '估算：app 新增 1 个文件、修改 2 个文件、单元 2 个';
const doc = (...item1: string[]) => ['## 背景', '', 'x', '', '## 分析', '', '### 1. 改动范围', '', '- a', '', ...item1, '', '### 2. 风险', '', '组件：9 个', ''].join('\n');
const facts = (...item1: string[]) => {
  const { components, foundational, problems } = changeScopeOf(doc(estimate, ...item1));
  assert.deepEqual(problems, []);
  return { components, foundational };
};
const problems = (...item1: string[]) => changeScopeOf(doc(estimate, ...item1)).problems.join('\n');

test('repo-qualified names and 底层：是 read as written, deduplicated and sorted', () => {
  assert.deepEqual(facts('组件：2 个（app:web、`app:core`、app:core）', '底层：是（改了线协议的字段）', '涉及路径：app:src/a.ts'),
    { components: ['app:core', 'app:web'], foundational: true });
});
test('a bare name takes the one repository the expected paths name', () => {
  assert.deepEqual(facts('组件：1 个（core）', '底层：否（只改内部实现）', '涉及路径：app:src/a.ts, app:src/b.ts'), { components: ['app:core'], foundational: false });
  assert.match(problems('组件：2 个（core、lib:util）', '底层：否', '涉及路径：app:src/a.ts, lib:util/b.ts'), /^组件「core」不是/);
});
test('zero components is a fact; a count without names is not', () => {
  assert.deepEqual(facts('组件：0 个', '底层：否（只改文档）', '涉及路径：app:docs/a.md'), { components: [], foundational: false });
  assert.match(problems('组件：2 个', '底层：否', '涉及路径：app:src/a.ts'), /写了 2 个，没有写名字/);
});
test('the 底层 line is one 是 or 否', () => {
  for (const lines of [[], ['底层：可能'], ['底层：是（a）', '底层：否（b）']]) {
    assert.match(problems('组件：1 个（app:core）', ...lines, '涉及路径：app:src/a.ts'), /^改动范围缺「底层：/);
  }
});
test('a path without its repository and a component AIHub would refuse are named', () => {
  assert.match(problems('组件：1 个（app:core）', '底层：否', '涉及路径：src/a.ts, app:b.ts'), /「src\/a\.ts」不是/);
  assert.match(problems('组件：1 个（app:co re）', '底层：否', '涉及路径：app:src/a.ts'), /「app:co re」不是/);
});
test('the estimate counts every line; a scope outside the analysis section or inside a code block is none', () => {
  assert.equal(changeScopeOf(doc(estimate, estimate.replace('app', 'lib'))).files, 6);
  const fenced = doc(estimate).replace('### 1. 改动范围', '```\n### 1. 改动范围').replace('### 2.', '```\n### 2.');
  for (const content of ['## 背景\n\n' + estimate, fenced]) assert.match(changeScopeOf(content).problems.join(), /没有「### 1\. 改动范围」/);
});

test('checkable acceptance: a command and an expected result, or marked for a person', () => {
  for (const line of ['AC1 x (proof: `make t`, run in repo; expect: exit 0)', 'AC1 x（证明：`make t`；期望：输出 ok）', 'AC1 页面好看 [人工核对: 打开页面看]']) {
    assert.equal(checkableCriterion(line), true, line);
  }
  for (const line of ['AC1 x (proof: `make t`, run in repo)', 'AC1 x expect: ok', 'AC1 x']) assert.equal(checkableCriterion(line), false, line);
});
test('each criterion that is not checkable is named; no criterion at all is one problem', () => {
  assert.deepEqual(acceptanceProblems('## 验收\n\n- AC1 a (proof: `t`; expect: ok)\n- AC2 b\n- c\n').map(p => p.split(' ')[0]), ['AC2', 'AC3']);
  assert.deepEqual(acceptanceProblems('## 背景\n\nx\n'), ['票里没有验收条件']);
});
