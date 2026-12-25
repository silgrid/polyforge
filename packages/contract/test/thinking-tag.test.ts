// carries: packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { message, replyParts } from '../src/wire/client/wire.ts';

const text = (value: string) => ({ type: 'text', text: value });
const thought = (value: string, durationMs?: number) => ({ type: 'thinking', thinking: value, ...(durationMs ? { durationMs } : {}) });
/** A finished reply's text and thinking, as the history and a reply's end give them. */
const ended = (...content: object[]) => {
  const value = message({ role: 'assistant', content });
  return value && { text: value.text, thinking: value.thinking ?? '' };
};
/** The same of a reply still being written, its text blocks so far. */
const live = (...blocks: string[]) => replyParts({ ...blocks }, {}, true);

test('a text block that is a tagged thought alone is thinking, live and ended', { timeout: 10_000 }, () => {
  const block = '<thinking>\n先看清单。\n再核对。\n</thinking>';
  assert.deepEqual(ended(text(block)), { text: '', thinking: '先看清单。\n再核对。' });
  assert.deepEqual(live(block), { text: '', thinking: '先看清单。\n再核对。' });
});

test('what follows the first closing tag is the text', { timeout: 10_000 }, () => {
  const block = '<thinking>先看清单。</thinking>\n\n都齐了。\n标签写作 </thinking>。';
  const parts = { text: '都齐了。\n标签写作 </thinking>。', thinking: '先看清单。' };
  assert.deepEqual(ended(text(block)), parts);
  assert.deepEqual(live(block), parts);
});

test('a tag left open is thinking while the reply is written and text without the tag once it ended', { timeout: 10_000 }, () => {
  const block = '<thinking>\n第三项缺签字。';
  assert.deepEqual(live(block), { text: '', thinking: '第三项缺签字。' });
  assert.deepEqual(ended(text(block)), { text: '第三项缺签字。', thinking: '' });
  // A call after it changes nothing.
  assert.deepEqual(ended(text(block), { type: 'toolCall', id: 'c', name: 'read', arguments: {} }), { text: '第三项缺签字。', thinking: '' });
});

test('blank space before the tag does not hide it', { timeout: 10_000 }, () => {
  assert.deepEqual(ended(text('\n  <thinking>想</thinking>答')), { text: '答', thinking: '想' });
  assert.deepEqual(live('\n  <thinking>想'), { text: '', thinking: '想' });
});

test('a tag half written shows nowhere while the reply is written', { timeout: 10_000 }, () => {
  for (const start of ['', '\n ', '<', '<thin', '\n<thinking', '<thinking>']) assert.deepEqual(live(start), { text: '', thinking: '' }, start);
  for (const end of ['<', '</', '</thin', '</thinking']) assert.deepEqual(live(`<thinking>短想法${end}`), { text: '', thinking: '短想法' }, end);
  // Not the tag after all: every character shows.
  assert.deepEqual(live('<thinner>'), { text: '<thinner>', thinking: '' });
  assert.deepEqual(live('<thinking>a </b'), { text: '', thinking: 'a </b' });
  // Ended there, it is what the model said.
  assert.deepEqual(ended(text('<thin')), { text: '<thin', thinking: '' });
});

test('each text block is read alone, in content order', { timeout: 10_000 }, () => {
  assert.deepEqual(ended(text('<thinking>甲</thinking>'), text('<thinking>乙</thinking>答')), { text: '答', thinking: '甲\n\n乙' });
  assert.deepEqual(live('先说。', '<thinking>乙</thinking>'), { text: '先说。', thinking: '乙' });
  // An open tag does not take the block after it.
  assert.deepEqual(live('<thinking>甲', '答'), { text: '答', thinking: '甲' });
  assert.deepEqual(ended(text('<thinking>甲'), text('答')), { text: '甲\n答', thinking: '' });
});

test('a tag inside the text or a code block is left as written', { timeout: 10_000 }, () => {
  for (const block of ['说明：<thinking>不算</thinking>', '第一行\n<thinking>不算</thinking>', '```\n<thinking>不算</thinking>\n```', '`<thinking>` 是标签']) {
    assert.deepEqual(ended(text(block)), { text: block, thinking: '' });
    assert.deepEqual(live(block), { text: block, thinking: '' });
  }
  assert.deepEqual(message({ role: 'user', content: [text('<thinking>用户写的</thinking>')] }), { role: 'user', text: '<thinking>用户写的</thinking>' });
});

test('a tagged thought joins the thinking blocks in content order, whose time it leaves alone', { timeout: 10_000 }, () => {
  assert.deepEqual(message({ role: 'assistant', content: [text('<thinking>乙</thinking>答'), thought('丙', 1200)] }),
    { role: 'assistant', text: '答', thinking: '乙\n\n丙', thinkingMs: 1200 });
  assert.deepEqual(replyParts({ 1: '<thinking>乙' }, { 0: '甲', 2: '丙' }, true), { text: '', thinking: '甲\n\n乙\n\n丙' });
});

test('a tagged thought with no words is no reply', { timeout: 10_000 }, () => {
  assert.equal(ended(text('<thinking>\n</thinking>\n')), null);
  assert.equal(ended(text('<thinking>')), null);
});
