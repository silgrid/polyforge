// carries: packages/ui/src/kit/work-ref.ts
// Work-item references in a work item's Markdown: `#N` (the text's own project) and `project#N` become references
// the work page opens; paths, addresses, entities, headings' hashes and links' text stay text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Root } from 'mdast';
import { remarkWorkRefs, splitWorkRefs } from '@polyforge/ui/kit/browser';

const T = { timeout: 10_000 };

test('a bare reference names the text\'s project, a qualified reference its own; punctuation and CJK around them stay text', T, () => {
  assert.deepEqual(splitWorkRefs('见 #343 与 polyforge#346。', 'web'), [
    { text: '见 ' }, { text: '#343', ref: 'web#343' }, { text: ' 与 ' }, { text: 'polyforge#346', ref: 'polyforge#346' }, { text: '。' },
  ]);
  assert.deepEqual(splitWorkRefs('依赖：无（和#362协调）', 'polyforge'), [
    { text: '依赖：无（和' }, { text: '#362', ref: 'polyforge#362' }, { text: '协调）' },
  ]);
  assert.deepEqual(splitWorkRefs('(#100、#103)', 'p'), [
    { text: '(' }, { text: '#100', ref: 'p#100' }, { text: '、' }, { text: '#103', ref: 'p#103' }, { text: ')' },
  ]);
  // A project ending in `.` or `-` is the sentence's: the bare reference after it.
  assert.deepEqual(splitWorkRefs('done.#7', 'p'), [{ text: 'done.' }, { text: '#7', ref: 'p#7' }]);
  assert.deepEqual(splitWorkRefs('sandbox_2.web-ui#12', 'p'), [{ text: 'sandbox_2.web-ui#12', ref: 'sandbox_2.web-ui#12' }]);
});

test('not a reference: a path, an address, an entity, a colour, zero, a number running on, a doubled hash', T, () => {
  for (const text of ['a/b#12', 'https://x.example/page#12', 'x@y#3', '&#123;', 'mem:#4', '#fff', '#0', '#12abc', '##12', 'a#12#3', '#1234567890']) {
    assert.deepEqual(splitWorkRefs(text, 'p'), [{ text }], text);
  }
  assert.deepEqual(splitWorkRefs('', 'p'), [{ text: '' }]);
});

test('with no project known (a session\'s reply) only project#N is a reference; a bare #N stays text', T, () => {
  assert.deepEqual(splitWorkRefs('已建好 polyforge#10，另见 #11。'), [
    { text: '已建好 ' }, { text: 'polyforge#10', ref: 'polyforge#10' }, { text: '，另见 #11。' },
  ]);
  assert.deepEqual(splitWorkRefs('#11'), [{ text: '#11' }]);
  const tree = { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: '#5 与 web#7' }] }] } as Root;
  remarkWorkRefs({})(tree);
  assert.deepEqual(tree.children[0], { type: 'paragraph', children: [{ type: 'text', value: '#5 与 ' },
    { type: 'text', value: 'web#7', data: { hName: 'span', hProperties: { dataWorkRef: 'web#7' } } }] });
});

test('the plugin marks references as spans in text, headings and tables, not in a link\'s text or in code', T, () => {
  const tree = { type: 'root', children: [
    { type: 'heading', depth: 2, children: [{ type: 'text', value: '承接 #294' }] },
    { type: 'paragraph', children: [
      { type: 'link', url: 'https://x.example', children: [{ type: 'text', value: '#5' }] },
      { type: 'inlineCode', value: '#6' },
      { type: 'text', value: ' web#7' },
    ] },
  ] } as Root;
  remarkWorkRefs({ project: 'polyforge' })(tree);
  const span = (value: string, ref: string) => ({ type: 'text', value, data: { hName: 'span', hProperties: { dataWorkRef: ref } } });
  assert.deepEqual(tree.children[0], { type: 'heading', depth: 2, children: [{ type: 'text', value: '承接 ' }, span('#294', 'polyforge#294')] });
  assert.deepEqual(tree.children[1], { type: 'paragraph', children: [
    { type: 'link', url: 'https://x.example', children: [{ type: 'text', value: '#5' }] },
    { type: 'inlineCode', value: '#6' },
    { type: 'text', value: ' ' }, span('web#7', 'web#7'),
  ] });
});
