// carries: apps/desktop/src/renderer/file-fuzzy.ts
// The composer's 「@」 file menu (polyforge#286 dev.30 SLASHCMD), ported from pi-web lib/file-fuzzy.ts: where an @ token
// starts, how the index is ranked and what a chosen entry writes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAtInsertText, buildEntriesFromFiles, extractAtQuery, filterFileEntries } from '../src/renderer/file-fuzzy.ts';

const timeout = 10_000;

test('an @ token starts at the beginning of the text or after whitespace; an email address is none', { timeout }, () => {
  assert.deepEqual(extractAtQuery('@'), { start: 0, query: '', quoted: false });
  assert.deepEqual(extractAtQuery('@src/ap'), { start: 0, query: 'src/ap', quoted: false });
  assert.deepEqual(extractAtQuery('看一下 @READ'), { start: 4, query: 'READ', quoted: false });
  assert.deepEqual(extractAtQuery('第一行\n@do'), { start: 4, query: 'do', quoted: false });
  assert.deepEqual(extractAtQuery('a\t@'), { start: 2, query: '', quoted: false });
  for (const text of ['foo@bar', 'mail me: owner@example.com', '@src/app.ts ', '@a b', '看一下@READ', '']) assert.equal(extractAtQuery(text), null, JSON.stringify(text));
});

test('the quoted form @"… keeps a path with spaces one token until its closing quote', { timeout }, () => {
  assert.deepEqual(extractAtQuery('@"my dir/fi'), { start: 0, query: 'my dir/fi', quoted: true });
  assert.deepEqual(extractAtQuery('open @"'), { start: 5, query: '', quoted: true });
  assert.equal(extractAtQuery('@"my dir/file.txt"'), null);
  assert.equal(extractAtQuery('x@"my'), null);
  assert.equal(extractAtQuery('@"my\ndir'), null);
});

const entries = buildEntriesFromFiles(['README.md', 'src/app.ts', 'src/components/ChatInput.tsx', 'docs/my notes/plan.md', 'src/lib/chat.ts']);

test('the index derives its folders from the file paths: shallow first, then by name', { timeout }, () => {
  assert.deepEqual(entries.map(entry => `${entry.path}${entry.isDir ? '/' : ''}`), [
    'docs/', 'README.md', 'src/', 'docs/my notes/', 'src/app.ts', 'src/components/', 'src/lib/', 'docs/my notes/plan.md',
    'src/components/ChatInput.tsx', 'src/lib/chat.ts',
  ]);
  assert.deepEqual(buildEntriesFromFiles([]), []);
});

test('a name ranks exact, prefix, substring, path, then letters in order; a query with a slash ranks the whole path', { timeout }, () => {
  const paths = (query: string, limit?: number) => filterFileEntries(entries, query, limit).map(entry => entry.path);
  assert.deepEqual(paths('', 3), ['docs', 'README.md', 'src']);
  assert.deepEqual(paths('chat'), ['src/components/ChatInput.tsx', 'src/lib/chat.ts']);
  // The exact name first; the other still matches letter by letter.
  assert.deepEqual(paths('chat.ts'), ['src/lib/chat.ts', 'src/components/ChatInput.tsx']);
  assert.deepEqual(paths('chinp'), ['src/components/ChatInput.tsx']);
  assert.deepEqual(paths('readme.md'), ['README.md']);
  // Drilling down: after `@src/` the folder's own entries, not the folder.
  assert.deepEqual(paths('src/'), ['src/components', 'src/lib', 'src/app.ts', 'src/components/ChatInput.tsx', 'src/lib/chat.ts']);
  assert.deepEqual(paths('zzz'), []);
});

test('a chosen file closes its token with a space; a folder stays open to drill down; spaces take the quoted form', { timeout }, () => {
  assert.deepEqual(buildAtInsertText('src/app.ts', false), { text: '@src/app.ts ', cursorOffset: 12 });
  assert.deepEqual(buildAtInsertText('src', true), { text: '@src/', cursorOffset: 5 });
  assert.deepEqual(buildAtInsertText('docs/my notes/plan.md', false), { text: '@"docs/my notes/plan.md" ', cursorOffset: 25 });
  // A quoted folder is written closed, the caret before the closing quote.
  assert.deepEqual(buildAtInsertText('docs/my notes', true), { text: '@"docs/my notes/"', cursorOffset: 16 });
  assert.deepEqual(buildAtInsertText('src/app.ts', false, true), { text: '@"src/app.ts" ', cursorOffset: 14 });
});
