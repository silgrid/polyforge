import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
