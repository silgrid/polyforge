import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asPfError, GoRawJSON, PfError } from '@polyforge/kernel';
import { AihubError } from '../src/index.ts';

test('asPfError finds an AihubError (CORE-409)', { timeout: 5_000 }, () => {
  const e = asPfError(new AihubError('CORE-409', 'x'));
  assert.ok(e);
  assert.equal(e.code, 'CORE-409');
  assert.equal(e.detail, 'x');
});

test('AihubError keeps its name, status and wire envelope', { timeout: 5_000 }, () => {
  const h = new AihubError('MEM-503', 'down', new GoRawJSON('{"a":1}'));
  assert.ok(h instanceof PfError);
  assert.equal(h.name, 'AihubError');
  assert.equal(h.message, 'MEM-503: down');
  assert.equal(h.httpStatus, 503);
  assert.deepEqual(h.toAPIError(), { code: 'MEM-503', detail: 'down', extra: new GoRawJSON('{"a":1}') });
});
