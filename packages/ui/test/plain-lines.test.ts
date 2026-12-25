// carries: packages/ui/src/kit/plain-lines.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainLines, plainTitle } from '../src/kit/plain-lines.ts';

const first = (text: string) => plainLines(text)[0];

test('one line of Markdown reads without its marks', () => {
  for (const [text, plain] of [
    ['**手机宽度那一条过了吗？** 我这边只差它：', '手机宽度那一条过了吗？ 我这边只差它：'],
    ['## 验收 *补充* ~~旧的~~', '验收 补充 旧的'],
    ['> - [ ] __先__ 看 [报告](https://example.com/a_b)', '先 看 报告'],
    ['**用 `npm run a_b` 跑一次**', '用 npm run a_b 跑一次'],
    ['| 项 | 要求 |', '项 要求'],
    ['**先 *看* 日志**，再***重启***', '先 看 日志，再重启'],
    // The host cuts a title, and runs a draft's lines together.
    ['**这一句太长，在加粗里就被截断', '这一句太长，在加粗里就被截断'],
    ['**可以合入** 都验过 ## 已经核对的', '可以合入 都验过 已经核对的'],
  ]) assert.equal(first(text!), plain);
});

test('what only looks like a mark stays: names, products, work items, code', () => {
  for (const text of ['a_b 和 snake_case_name 都改', '__init__.py 要改', '3 * 4 * 5，2*3，2**3', '*.ts 和 *.tsx', '#286 先做，polyforge#692 后做',
    '-5 度', 'C# 与 F#', 'a | b', '1. 先看日志', '工期 3~5 天，测试 7~9 天', '[注意]: 明天上线',
    '[设计稿]: https://example.com/a_b', '[^2]: 没有人引用的注', '3. 先不做']) assert.equal(first(text), text);
  assert.equal(first('`a**b**c_d_` 和 `*`'), 'a**b**c_d_ 和 *');
});

test('lines with nothing to read are left out; a code block keeps its own as they are', () => {
  assert.deepEqual(plainLines('\n---\n## 结果\n\n| a |\n|---|\n```bash\n# **注释**\n```\n- 完'), ['结果', 'a', '# **注释**', '完']);
  assert.deepEqual(plainLines('***'), []);
  assert.equal(plainTitle('***'), '***');
});

test('a table row padded with blanks is read at once, and a line that opens with code is not a block of it', () => {
  const started = performance.now();
  assert.equal(plainTitle(`| - |${'  |'.repeat(18)} 备注 |`), '- 备注');
  assert.equal(plainTitle(`| - |${' '.repeat(16_000)}备注 |`), '- 备注');
  assert.ok(performance.now() - started < 1_000);
  assert.deepEqual(plainLines('| 名称 | 值 |\n| :-- | --: |\n|---|'), ['名称 值']);
  assert.deepEqual(plainLines('```npm run x``` 跑一下\n然后看结果'), ['npm run x 跑一下', '然后看结果']);
});
