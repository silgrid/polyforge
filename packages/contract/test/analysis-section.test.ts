// carries: packages/contract/src/contract/analysis-section.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { afterDependenciesOf, analysisText } from '../src/contract/index.ts';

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
