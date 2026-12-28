import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readValueOrStdin, readWords } from '../../src/shared/input.ts';

const cwd = mkdtempSync(join(tmpdir(), 'pf-input-'));
test.after(() => rmSync(cwd, { recursive: true, force: true }));
writeFileSync(join(cwd, 'b.md'), '正文\n');
const cli = (stdin = 'from stdin') => ({ cwd, stdin: { readAll: () => Buffer.from(stdin) } });

test('a body is stdin for "-", a file for "@path" and else itself, a leading dash included', () => {
  for (const [value, want] of [['-', 'from stdin'], ['@b.md', '正文\n'], ['@' + join(cwd, 'b.md'), '正文\n'], ['- 第一条', '- 第一条'], ['--x', '--x'], ['', '']] as const) {
    assert.equal(readValueOrStdin(cli(), value), want, value);
  }
  assert.throws(() => readValueOrStdin(cli(), '@gone'), { message: 'open gone: no such file or directory' });
  assert.throws(() => readValueOrStdin(cli(), '@.'), { message: 'read .: is a directory' });
});

test('a step names its command before an error, bounds stdin and may refuse inline text', () => {
  const options = { what: 'step handoff --body', maxStdin: 4, inline: false };
  assert.equal(readValueOrStdin(cli(), '-', options), 'from');
  assert.equal(readValueOrStdin(cli(), '@b.md', options), '正文\n');
  assert.throws(() => readValueOrStdin(cli(), '@gone', options), { message: 'step handoff --body: open gone: no such file or directory' });
  assert.throws(() => readValueOrStdin(cli(), 'text', options), { message: 'step handoff --body is @file (or - for stdin), not inline text' });
});

test('positionals are one body: a single "-" or "@path" is read, several words are joined', () => {
  for (const [words, want] of [[['-'], 'from stdin'], [['@b.md'], '正文\n'], [['one'], 'one'], [['a', '@b.md', '-'], 'a @b.md -'], [[], '']] as const) {
    assert.equal(readWords(cli(), words), want, words.join(' '));
  }
});
