import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contains } from '@polyforge/kernel';

test('a directory contains itself and what is below it, not a sibling whose name begins alike', () => {
  for (const [path, inside] of [['/w', true], ['/w/', true], ['/w/a', true], ['/w/..a', true], ['/', false], ['/w-2', false], ['/w/../x', false]] as const) {
    assert.equal(contains('/w', path), inside, path);
  }
  assert.equal(contains('/', '/w'), true);
});
