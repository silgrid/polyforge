import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError, WrappedError, asError, asPfError } from '../src/errors/index.ts';
import * as kernel from '@polyforge/kernel';

test('PfError: Go api.Error message, envelope with omitempty, status from the code suffix', { timeout: 5_000 }, () => {
  const e = new PfError('CORE-404', 'no such work item');
  assert.equal(e.name, 'PfError');
  assert.equal(e.message, 'CORE-404: no such work item');
  assert.equal(e.extra, undefined);
  assert.deepEqual(e.toAPIError(), { code: 'CORE-404', detail: 'no such work item' });
  assert.equal(new PfError('', 'bare').message, 'bare');
  assert.deepEqual(new PfError('DAEMON-410', '').toAPIError(), { code: 'DAEMON-410' });
  for (const [code, status] of [['DAEMON-410', 410], ['CORE-599', 599], ['CORE-600', 500], ['CORE-399', 500], ['X', 500], ['HTTP-404', 404], ['CORE409', 500], ['', 500]] as const) {
    assert.equal(new PfError(code, 'd').httpStatus, status, code);
  }
  const cause = new Error('root');
  assert.equal(new PfError('CORE-500', 'd', undefined, { cause }).cause, cause);
});

test('asPfError walks WrappedError and cause chains; anything else is null', { timeout: 5_000 }, () => {
  const inner = new PfError('DAEMON-409', 'busy');
  assert.equal(asPfError(new WrappedError('config x: ', inner)), inner);
  assert.equal(asPfError(new Error('outer', { cause: new WrappedError('mid: ', inner) })), inner);
  assert.equal(asPfError(new Error('plain')), null);
  for (const v of [undefined, null, 'CORE-409', 42, { code: 'CORE-409', detail: 'shaped but not typed' }]) {
    assert.equal(asPfError(v), null);
  }
  const loop = new Error('a') as Error & { cause?: unknown };
  loop.cause = new Error('b', { cause: loop });
  assert.equal(asPfError(loop), null);
});

test('the kernel entry exposes the same error wrapper and cause lookup', { timeout: 5_000 }, () => {
  assert.equal(kernel.WrappedError, WrappedError);
  assert.equal(kernel.asError, asError);
  const w = new WrappedError('prefix: ', new RangeError('r'));
  assert.equal(w.message, 'prefix: r');
  assert.ok(asError(w, RangeError));
  // asError keeps Go's %w reach: only WrappedError links, never a plain cause
  assert.equal(asError(new Error('x', { cause: new RangeError('r') }), RangeError), null);
});
