import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UnknownKeyError, withWriteLock } from '../src/index.ts';

test('config diagnostics use the frozen printable set even on newer Unicode engines', () => {
  assert.equal(new UnknownKeyError('中\ufdcb\u{1fae9}\t\udcfe', 'x').message,
    'unknown key "中\\ufdcb\\U0001fae9\\t\\xfe" in x');
});

test('the lock names the first non-directory in the config path', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lock-parent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'sub');
  mkdirSync(parent);
  const file = join(parent, 'file');
  writeFileSync(file, '');
  await assert.rejects(withWriteLock(join(file, 'sub', 'config.toml'), () => assert.fail()), {
    code: 'ENOTDIR', message: `mkdir ${file}: not a directory`,
  });
});
