// carries: v0.3.0/client/src/renderer/code-highlight.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidElement } from 'react';
import type { Element, Root, RootContent } from 'hast';
import {
  codeLanguage, codeLanguageForPath, highlightCode, highlightLimits, highlightToReact, withinHighlightLimits,
} from '../src/renderer/code-highlight.ts';

function tokens(node: Root | RootContent, found: string[] = []): string[] {
  if (node.type === 'element') {
    const className = (node as Element).properties.className;
    if (Array.isArray(className) && className.includes('token')) found.push(className.join(' '));
  }
  if ('children' in node) for (const child of node.children) tokens(child, found);
  return found;
}

test('fence aliases and file paths map to the bundled grammars', () => {
  assert.equal(codeLanguage('ts'), 'typescript');
  assert.equal(codeLanguage('language-tsx'), 'tsx');
  assert.equal(codeLanguage(' Shell '), 'bash');
  assert.equal(codeLanguage('yml'), 'yaml');
  assert.equal(codeLanguage('html'), 'markup');
  assert.equal(codeLanguage('js {1,3}'), 'javascript');
  assert.equal(codeLanguage('cobol'), undefined);
  assert.equal(codeLanguage(''), undefined);
  assert.equal(codeLanguage(undefined), undefined);
  assert.equal(codeLanguageForPath('src/App.tsx'), 'tsx');
  assert.equal(codeLanguageForPath('a/b/main.go'), 'go');
  assert.equal(codeLanguageForPath('Cargo.toml'), 'toml');
  assert.equal(codeLanguageForPath('docs/README.md'), 'markdown');
  assert.equal(codeLanguageForPath('home/.bashrc'), 'bash');
  assert.equal(codeLanguageForPath('Dockerfile'), undefined);
  assert.equal(codeLanguageForPath('yarn.lock'), undefined);
  assert.equal(codeLanguageForPath('notes.txt'), undefined);
  assert.equal(codeLanguageForPath('LICENSE'), undefined);
});

test('highlightCode returns Prism tokens and leaves the text intact', async () => {
  const source = 'const answer: number = 42; // done\n';
  const tree = await highlightCode(source, 'ts');
  assert.ok(tree);
  const classes = tokens(tree);
  assert.ok(classes.includes('token keyword'), classes.join(','));
  assert.ok(classes.includes('token number'), classes.join(','));
  assert.ok(classes.includes('token comment'), classes.join(','));
  // A grammar that depends on another (tsx → jsx, typescript) loads its dependencies.
  assert.ok(tokens((await highlightCode('<A b="c" />', 'tsx'))!).includes('token tag'));
  const text = (node: Root | RootContent): string => node.type === 'text' ? node.value
    : 'children' in node ? node.children.map(text).join('') : '';
  assert.equal(text(tree), source);
});

test('unknown languages and oversized code are not highlighted', async () => {
  assert.equal(await highlightCode('x', 'cobol'), undefined);
  assert.equal(await highlightCode('x', undefined), undefined);
  const lines = 'a\n'.repeat(highlightLimits.maxLines);
  assert.equal(withinHighlightLimits(lines.slice(0, -1)), true);
  // A file's last newline ends its last line and starts none (the file view's line numbers count the same).
  assert.equal(withinHighlightLimits(lines), true);
  assert.equal(withinHighlightLimits(`${lines}a`), false);
  assert.equal(withinHighlightLimits('x'.repeat(highlightLimits.maxChars + 1)), false);
  assert.equal(await highlightCode(`${lines}a`, 'js'), undefined);
  assert.ok(await highlightCode(lines, 'js'));
});

test('highlightToReact yields React elements', async () => {
  const nodes = await highlightToReact('print("hi")', 'py');
  assert.ok(isValidElement(nodes));
  assert.equal(await highlightToReact('print("hi")', 'nope'), undefined);
});
