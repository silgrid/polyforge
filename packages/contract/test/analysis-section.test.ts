// carries: packages/contract/src/contract/analysis-section.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptanceItems, afterDependenciesOf, analysisText, ticketReviewOf } from '../src/contract/index.ts';

test('a heading inside a code block does not end the analysis', () => {
  const analysis = ['## 分析', '', '### 2. 方案', '```md', '## 示例标题', '```', '', '### 4. 顺序', '依赖：after #12', ''];
  const after = ['## 验收', '- AC1'];
  for (const before of [['# 标题', ''], ['# 标题', '```', '没有配对的代码块标记', '']]) {
    const doc = [...before, ...analysis, ...after].join('\n');
    assert.deepEqual(afterDependenciesOf(doc, 'p'), ['p#12']);
    const { text } = analysisText(doc);
    assert.ok(text.endsWith('依赖：after #12'), text);
  }
});

test('a heading inside a code block neither starts nor ends a section', () => {
  const block = (heading: string) => ['```md', heading, '```', ''];
  const doc = (heading: string, row: string) => [...block(heading), heading, ...block('## 示例标题'), row, '', '## 备注', '- 别的', ''].join('\n');
  assert.deepEqual(acceptanceItems(doc('## 验收', '- AC1 能用'), false), { ids: ['AC1'], found: true });
  assert.equal(ticketReviewOf(doc('## 方案审查', '结论：通过'))?.verdict, 'pass');
});
