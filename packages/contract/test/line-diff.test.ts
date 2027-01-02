import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linesBetween } from '../src/index.ts';

test('inserting one line in the middle marks only that line as added and keeps unchanged lines', () => {
  const before = ['第一行', '第二行', '第三行', '第四行'].join('\n');
  const after = ['第一行', '第二行', '新插入的行', '第三行', '第四行'].join('\n');
  assert.deepEqual(linesBetween(before, after), [
    { text: '第一行' },
    { text: '第二行' },
    { change: 'add', text: '新插入的行' },
    { text: '第三行' },
    { text: '第四行' },
  ]);
});

test('removing one line in the middle marks only that line as removed and keeps unchanged lines', () => {
  const before = ['甲', '乙', '丙', '丁'].join('\n');
  const after = ['甲', '丙', '丁'].join('\n');
  assert.deepEqual(linesBetween(before, after), [
    { text: '甲' },
    { change: 'remove', text: '乙' },
    { text: '丙' },
    { text: '丁' },
  ]);
});

test('renumbering ordered list items marks no additions or removals', () => {
  const before = ['1. 甲', '2. 乙', '  2. 丙'].join('\n');
  const after = ['1. 甲', '3. 乙', '  9. 丙'].join('\n');
  assert.deepEqual(linesBetween(before, after), [
    { text: '1. 甲' },
    { text: '3. 乙' },
    { text: '  9. 丙' },
  ]);
});

test('identical, empty, and multi-hunk texts produce minimal line diffs', () => {
  assert.deepEqual(linesBetween('相同\n两行', '相同\n两行'), [
    { text: '相同' },
    { text: '两行' },
  ]);
  assert.deepEqual(linesBetween(undefined, '第一行\n第二行'), [
    { change: 'add', text: '第一行' },
    { change: 'add', text: '第二行' },
  ]);
  assert.deepEqual(linesBetween('旧一行', undefined), [
    { change: 'remove', text: '旧一行' },
  ]);
  assert.deepEqual(linesBetween('', ''), []);
  assert.deepEqual(linesBetween('头\n旧中\n稳\n尾', '头\n新中\n稳\n新增\n尾'), [
    { text: '头' },
    { change: 'remove', text: '旧中' },
    { change: 'add', text: '新中' },
    { text: '稳' },
    { change: 'add', text: '新增' },
    { text: '尾' },
  ]);
});
