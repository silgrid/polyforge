import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendRow, readRows, rotateLogIfOversize, rotateLogWhileRunning } from '../src/index.ts';

test('readRows returns empty when missing, appends with 0600, and truncates a partial tail line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-jsonl-'));
  try {
    const file = join(dir, 'rows.jsonl');
    assert.deepEqual(readRows(file), []);
    appendRow(file, { a: 1 });
    appendRow(file, { b: 'two' });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    appendFileSync(file, '{"c":"half');
    assert.deepEqual(readRows(file), [{ a: 1 }, { b: 'two' }]);
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n{"b":"two"}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('log rotation rotates files larger than the limit and leaves smaller files untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-logrotate-'));
  try {
    const file = join(dir, 'service.log');
    writeFileSync(file, 'small');
    rotateLogIfOversize(file, 10);
    assert.equal(readFileSync(file, 'utf8'), 'small');

    writeFileSync(file, '01234567890');
    rotateLogIfOversize(file, 10);
    assert.equal(readFileSync(`${file}.1`, 'utf8'), '01234567890');

    writeFileSync(file, 'abcdefghijk');
    rotateLogWhileRunning(file, 10);
    assert.equal(readFileSync(`${file}.1`, 'utf8'), 'abcdefghijk');
    assert.equal(readFileSync(file, 'utf8'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
