import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ErrDirSync } from '@polyforge/kernel';
import { readThemeSource, THEME_SOURCE_FILE, themeSourceCache, writeThemeSource } from '../src/main/theme-source-cache.ts';

function userData(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), 'polyforge-theme-source-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('a missing cache means the system theme', t => {
  assert.equal(readThemeSource(userData(t)), 'system');
  assert.equal(readThemeSource(join(userData(t), 'absent')), 'system');
});

test('each choice survives a write and a read, and the file holds only the value', t => {
  const directory = userData(t);
  for (const theme of ['dark', 'light', 'system'] as const) {
    writeThemeSource(directory, theme);
    assert.equal(readThemeSource(directory), theme);
    assert.equal(readFileSync(join(directory, THEME_SOURCE_FILE), 'utf8'), theme);
    assert.equal(statSync(join(directory, THEME_SOURCE_FILE)).mode & 0o777, 0o666 & ~process.umask());
  }
  // The rename leaves no temporary file behind.
  assert.deepEqual(readdirSync(directory), [THEME_SOURCE_FILE]);
});

test('a damaged cache falls back to the system theme', t => {
  const directory = userData(t);
  for (const text of ['', 'blue', 'Dark', 'dark\n', ' light', '"dark"', '{"theme":"dark"}', '\u0000ÿ']) {
    writeFileSync(join(directory, THEME_SOURCE_FILE), text);
    assert.equal(readThemeSource(directory), 'system', JSON.stringify(text));
  }
  rmSync(join(directory, THEME_SOURCE_FILE));
  mkdirSync(join(directory, THEME_SOURCE_FILE));
  assert.equal(readThemeSource(directory), 'system');
});

test('a failed write throws and leaves no temporary file', t => {
  const directory = userData(t);
  // A non-empty directory on the cache's name makes the rename fail after the temporary file was written.
  mkdirSync(join(directory, THEME_SOURCE_FILE, 'occupied'), { recursive: true });
  assert.throws(() => writeThemeSource(directory, 'light'));
  assert.deepEqual(readdirSync(directory), [THEME_SOURCE_FILE]);
  assert.equal(readThemeSource(directory), 'system');
});

test('a directory fsync failure throws ErrDirSync after the cache is renamed into place', t => {
  const directory = userData(t), sync = fs.fsyncSync;
  fs.fsyncSync = fd => { if (fs.fstatSync(fd).isDirectory()) throw new Error('injected directory sync failure'); return sync(fd); };
  syncBuiltinESMExports();
  t.after(() => { fs.fsyncSync = sync; syncBuiltinESMExports(); });
  assert.throws(() => writeThemeSource(directory, 'dark'), (err: Error) => err instanceof ErrDirSync);
  assert.equal(readThemeSource(directory), 'dark');
  assert.deepEqual(readdirSync(directory), [THEME_SOURCE_FILE]);
});

test('the cache reads once at start-up and writes only when the choice changes', t => {
  const directory = userData(t);
  writeThemeSource(directory, 'light');
  const cache = themeSourceCache(directory);
  assert.equal(cache.initial, 'light');
  rmSync(join(directory, THEME_SOURCE_FILE));
  cache.save('light');
  assert.deepEqual(readdirSync(directory), [], 'an unchanged choice is not rewritten');
  cache.save('dark');
  assert.equal(readThemeSource(directory), 'dark');
  assert.equal(themeSourceCache(directory).initial, 'dark');
});
