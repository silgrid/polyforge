// carries: packages/contract/src/letter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letterText, readLetter } from '@polyforge/contract';

const text = '门禁脚本里缺一条测试。\n\n补上再交给我。';

test('a letter reads back as it was written: its id, its sender, its source and its words alone', () => {
  for (const head of [
    { id: 'm-1', from: 'session:0faf1898-ea66-41bb-8a09-6fa48381bdee', source: 'step' },
    { id: 'failure:m-2', from: 'butler:red/demo', source: 'system' },
    { id: 'm-3', from: 'user:owner@localhost' },
  ]) assert.deepEqual(readLetter(letterText(head, text)), { ...head, text });
});

test('the words of a letter as sessions receive them', () => {
  assert.equal(letterText({ id: 'm-1', from: 'owner', source: 'agent' }, '继续'),
    '[local message id=m-1 from=owner source=agent]\n继续\n\nReply with id m-1 (pf msg reply m-1 --text <text>, or 回信 in the UI).');
});

test('words that quote a letter or its reply line are kept; other text is no letter', () => {
  const quoted = letterText({ id: 'm-0', from: 'owner' }, '旧信');
  assert.equal(readLetter(letterText({ id: 'm-1', from: 'owner' }, quoted))!.text, quoted);
  assert.equal(readLetter('[local message id=m-1 from=owner]\n没有结尾那行')!.text, '没有结尾那行');
  for (const other of ['', '继续', ` ${quoted}`, `看这封：\n${quoted}`, '[local message id=m-1]\n缺发送人']) assert.equal(readLetter(other), undefined);
});
