import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utf8Prefix } from '../src/index.ts';

test('utf8Prefix keeps a whole string that fits and cuts multi-byte text on a code point boundary', () => {
  const text = 'aé中😀';
  assert.equal(utf8Prefix(text, 10), text);
  assert.equal(utf8Prefix(text, 32), text);
  assert.equal(utf8Prefix('', 0), '');
  assert.equal(utf8Prefix(text, 0), '');
  assert.equal(utf8Prefix(text, 1), 'a');
  assert.equal(utf8Prefix(text, 2), 'a');
  assert.equal(utf8Prefix(text, 3), 'aé');
  assert.equal(utf8Prefix(text, 4), 'aé');
  assert.equal(utf8Prefix(text, 5), 'aé');
  assert.equal(utf8Prefix(text, 6), 'aé中');
  assert.equal(utf8Prefix(text, 7), 'aé中');
  assert.equal(utf8Prefix(text, 9), 'aé中');
  for (let max = 0; max <= Buffer.byteLength(text, 'utf8'); max++) {
    const prefix = utf8Prefix(text, max);
    assert.ok(!prefix.includes('\uFFFD'), `max ${max}: split a rune`);
    assert.ok(Buffer.byteLength(prefix, 'utf8') <= max, `max ${max}: over the byte bound`);
    assert.ok(text.startsWith(prefix), `max ${max}: not a prefix of the text`);
  }
});

test('utf8Prefix encodes an isolated surrogate as U+FFFD only when the prefix is cut', () => {
  const lone = '\ud800';
  assert.equal(utf8Prefix(lone, 3), lone);
  assert.equal(utf8Prefix(lone, 4), lone);
  assert.equal(utf8Prefix(`${lone}x`, 1), '');
  assert.equal(utf8Prefix(`${lone}x`, 2), '');
  assert.equal(utf8Prefix(`${lone}x`, 3), '\uFFFD');
  assert.equal(utf8Prefix(`${lone}x`, 4), `${lone}x`);
  assert.equal(utf8Prefix(`a${lone}b`, 1), 'a');
  assert.equal(utf8Prefix(`a${lone}b`, 3), 'a');
  assert.equal(utf8Prefix(`a${lone}b`, 4), 'a\uFFFD');
  assert.equal(utf8Prefix(`a${lone}b`, 5), `a${lone}b`);
});
