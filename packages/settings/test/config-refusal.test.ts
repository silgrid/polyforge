import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import * as config from '../src/index.ts';

test('ApiError preserves its name and status through wrappers and causes', { timeout: 5_000 }, () => {
  const a = new config.ApiError('DAEMON-409', 'conflict');
  assert.ok(a instanceof PfError);
  assert.equal(a.name, 'ApiError');
  assert.equal(a.message, 'DAEMON-409: conflict');
  assert.equal(a.httpStatus, 409);
  const inner = new config.ApiError('DAEMON-409', 'busy');
  assert.equal(asPfError(new WrappedError('config x: ', inner)), inner);
  assert.equal(asPfError(new Error('outer', { cause: new WrappedError('mid: ', inner) })), inner);
});
