import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { linesBetween } from '@polyforge/contract';
import type * as TextDiffModule from '../src/kit/library/TextDiff.tsx';
import type * as EditingTagModule from '../src/kit/library/LibraryEditingTag.tsx';

function loadModule<T>(relativePath: string): T {
  const code = buildSync({
    entryPoints: [new URL(relativePath, import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    jsx: 'automatic',
    external: ['react'],
    format: 'cjs',
    write: false,
    loader: { '.css': 'empty' },
  }).outputFiles[0]!.text;
  const mod = { exports: {} };
  new Function('module', 'require', code)(mod, createRequire(import.meta.url));
  return mod.exports as T;
}

const { TextDiff, diffRows, visibleDiffSections } = loadModule<typeof TextDiffModule>('../src/kit/library/TextDiff.tsx');
const { LibraryEditingTag, LibraryEditingRow } = loadModule<typeof EditingTagModule>('../src/kit/library/LibraryEditingTag.tsx');

test('diffRows keeps one context line on each side, folds remaining unchanged lines, and pairs uneven edits', () => {
  const lines = [
    { text: '第 1 行' },
    { text: '第 2 行' },
    { text: '第 3 行' },
    { text: '第 4 行' },
    { change: 'remove' as const, text: '旧 5 行' },
    { change: 'remove' as const, text: '旧 6 行' },
    { change: 'add' as const, text: '新 5 行' },
    { text: '第 7 行' },
    { text: '' },
    { text: '第 8 行' },
    { text: '第 9 行' },
    { text: '第 10 行' },
    { text: '第 11 行' },
    { change: 'add' as const, text: '新 12 行' },
  ];
  assert.deepEqual(diffRows(lines), [
    { kind: 'fold', count: 3 },
    { kind: 'context', text: '第 4 行' },
    { kind: 'pair', before: { text: '旧 5 行', change: 'remove' }, after: { text: '新 5 行', change: 'add' } },
    { kind: 'pair', before: { text: '旧 6 行', change: 'remove' }, after: { text: '', empty: true } },
    { kind: 'context', text: '第 7 行' },
    { kind: 'fold', count: 4 },
    { kind: 'context', text: '第 11 行' },
    { kind: 'pair', before: { text: '', empty: true }, after: { text: '新 12 行', change: 'add' } },
  ]);
});

test('diffRows keeps unchanged blank lines so edits across a blank line are not paired together', () => {
  assert.deepEqual(diffRows(linesBetween('A\n\nB', '\nC\nB')), [
    { kind: 'pair', before: { text: 'A', change: 'remove' }, after: { text: '', empty: true } },
    { kind: 'context', text: '' },
    { kind: 'pair', before: { text: '', empty: true }, after: { text: 'C', change: 'add' } },
    { kind: 'context', text: 'B' },
  ]);
});

test('visibleDiffSections drops sections with no additions or removals, including renumbered-only sections', () => {
  const renumbered = linesBetween('1. 甲\n2. 乙', '1. 甲\n3. 乙');
  const changed = linesBetween('旧内容', '新内容');
  assert.deepEqual(visibleDiffSections([{ part: 'steps', lines: renumbered }]), []);
  assert.deepEqual(
    visibleDiffSections([
      { part: 'steps', lines: renumbered },
      { part: 'prompt', lines: changed },
    ]).map(section => section.part),
    ['prompt'],
  );
});

test('TextDiff renders empty message when all sections have no changes, and two-column markup otherwise', () => {
  const emptyHtml = renderToStaticMarkup(createElement(TextDiff, {
    before: '旧版',
    after: '新版',
    changes: [{ part: 'prompt', lines: linesBetween('1. 甲\n2. 乙', '1. 甲\n3. 乙') }],
  }));
  assert.match(emptyHtml, /内容相同。/);

  const diffHtml = renderToStaticMarkup(createElement(TextDiff, {
    before: '旧版官方',
    after: '新版官方',
    changes: [{
      part: 'prompt',
      lines: linesBetween('一\n二\n三\n四\n旧五', '一\n二\n三\n四\n新五\n增六'),
    }],
    title: part => (part === 'prompt' ? '提示词' : part),
  }));
  assert.match(diffHtml, /− 旧版官方/);
  assert.match(diffHtml, /＋ 新版官方/);
  assert.match(diffHtml, /提示词/);
  assert.match(diffHtml, /其余 3 行相同。/);
  assert.match(diffHtml, /data-side="before" data-change="remove"/);
  assert.match(diffHtml, /data-side="after" data-change="add"/);
  assert.match(diffHtml, /data-empty=""/);
  assert.match(diffHtml, /data-context-dup=""/);
});

test('LibraryEditingTag renders running and awaiting tags as buttons and LibraryEditingRow keeps them outside the row button', () => {
  assert.equal(renderToStaticMarkup(createElement(LibraryEditingTag, { onOpen: () => {} })), '');
  const runningHtml = renderToStaticMarkup(createElement(LibraryEditingTag, { editing: 'running', onOpen: () => {} }));
  assert.match(runningHtml, /<button[^>]*data-tone="blue"[^>]*data-editing="running"[^>]*>AI 正在编辑<\/button>/);
  const awaitingHtml = renderToStaticMarkup(createElement(LibraryEditingTag, { editing: 'awaiting', onOpen: () => {} }));
  assert.match(awaitingHtml, /<button[^>]*data-tone="amber"[^>]*data-editing="awaiting"[^>]*>等你回答<\/button>/);
  const rowHtml = renderToStaticMarkup(createElement(LibraryEditingRow, {
    editing: 'running',
    onOpen: () => {},
    children: createElement('button', { type: 'button', className: 'pf-list-row' }, '聊票'),
  }));
  assert.match(rowHtml, /<div class="library-row-wrap"><button[^>]*class="pf-list-row"[^>]*>聊票<\/button><button[^>]*library-editing-tag/);
});
