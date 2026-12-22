import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefOf } from '../src/contract/ticket-brief.ts';

const lines = ['**做什么：** 做一件事', '**为什么：** 因为需要', '**做完后：** 事情可用'].join('\n');

test('briefOf reads the three lines above the ticket body', () => {
  assert.deepEqual(briefOf(lines + '\n\n## 背景\n\n正文\n'), { what: '做一件事', why: '因为需要', after: '事情可用' });
});

test('briefOf prefers the opening of the analysis section over the ticket top', () => {
  const analysis = '## 分析\n\n**做什么：** 新做什么\n**为什么：** 新为什么\n**做完后：** 新做完后\n\n### 1. 改动范围\n\n无\n';
  const top = '**做什么：** 旧做什么\n**为什么：** 旧为什么\n**做完后：** 旧做完后\n';
  assert.deepEqual(briefOf(top + '\n## 背景\n\nx\n\n' + analysis), { what: '新做什么', why: '新为什么', after: '新做完后' });
});

test('briefOf treats a missing line as no brief and does not look past the first ### or ##', () => {
  for (const drop of [0, 1, 2]) assert.equal(briefOf(lines.split('\n').filter((_, i) => i !== drop).join('\n') + '\n\n## 背景\n'), null);
  const analysis = '## 分析\n\n**做什么：** a\n**为什么：** b\n### 1. 改动范围\n**做完后：** 来得太晚\n';
  assert.equal(briefOf(analysis), null);
  const top = '**做什么：** a\n**为什么：** b\n## 背景\n**做完后：** 来得太晚\n';
  assert.equal(briefOf(top), null);
});
