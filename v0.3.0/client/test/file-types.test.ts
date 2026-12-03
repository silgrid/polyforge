// carries: v0.3.0/client/src/renderer/file-types.ts, v0.3.0/client/src/renderer/code-highlight.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeLanguageForPath } from '../src/renderer/code-highlight.ts';
import { fileIcon, fileKind, formatBytes, formatJson } from '../src/renderer/file-types.ts';

test('a file is shown by its name', () => {
  assert.equal(fileKind('docs/README.md'), 'markdown');
  assert.equal(fileKind('a.MARKDOWN'), 'markdown');
  assert.equal(fileKind('package.json'), 'json');
  assert.equal(fileKind('img/logo.PNG'), 'image');
  assert.equal(fileKind('photo.jpeg'), 'image');
  assert.equal(fileKind('icon.svg'), 'svg');
  assert.equal(fileKind('src/App.tsx'), 'code');
  assert.equal(fileKind('events.jsonl'), 'code');
  assert.equal(fileKind('notes.txt'), 'text');
  assert.equal(fileKind('LICENSE'), 'text');
  // An SVG's source is highlighted as markup (the file view's 源码).
  assert.equal(codeLanguageForPath('icon.svg'), 'markup');
  assert.equal(codeLanguageForPath('notes.txt'), undefined);
  assert.deepEqual(['a.ts', 'b.md', 'c.json', 'd.webp', 'e.svg', 'f.toml', '.env', 'Makefile', 'g.txt'].map(fileIcon),
    ['code', 'markdown', 'json', 'image', 'image', 'config', 'config', 'config', 'file']);
});

test('sizes read in 1024-based units', () => {
  assert.deepEqual([0, 1023, 1024, 3_481, 102_400, 400_000, 6 * 1024 * 1024].map(formatBytes),
    ['0 B', '1023 B', '1 KB', '3.4 KB', '100 KB', '391 KB', '6 MB']);
});

test('JSON is re-indented token by token, keeping every literal as written', () => {
  assert.equal(formatJson('{"big":12345678901234567890,"f":1.50,"e":1E+3,"s":"a, b: {c}","esc":"q\\"x","arr":[1,[],{}],"o":{"k":null}}'), [
    '{', '  "big": 12345678901234567890,', '  "f": 1.50,', '  "e": 1E+3,', '  "s": "a, b: {c}",', '  "esc": "q\\"x",',
    '  "arr": [', '    1,', '    [],', '    {}', '  ],', '  "o": {', '    "k": null', '  }', '}',
  ].join('\n'));
  assert.equal(formatJson(' [ ] '), '[]');
  assert.equal(formatJson('"text"'), '"text"');
  assert.equal(formatJson('{"a":'), undefined);
  assert.equal(formatJson(''), undefined);
});
