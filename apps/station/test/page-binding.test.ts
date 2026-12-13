import test from 'node:test';
import assert from 'node:assert/strict';
import { selectPage, pageFailure } from '../src/faces/http.ts';
import { PfError, GoRawJSON } from '@polyforge/kernel';

test('literal page operations take precedence over parameters and native excludes host preview', () => {
  assert.equal(selectPage('http', 'DELETE', '/api/devices/pairing', false)?.operation.path, '/api/devices/pairing');
  assert.equal(selectPage('http', 'POST', '/api/agent/new', false)?.operation.path, '/api/agent/new');
  assert.equal(selectPage('http', 'GET', '/preview/8000/', true), undefined);
  assert.equal(selectPage('preview', 'GET', '/preview/8000/', true)?.operation.method, '*');
});

test('a refused service write keeps its detail and outcome on the page', () => {
  const extra = { ok: false, outcome: 'refused', code: 'fixture' };
  assert.deepEqual(pageFailure(new PfError('HTTP-409', 'busy', new GoRawJSON(JSON.stringify(extra)))),
    { status: 409, value: { error: 'busy', ...extra } });
});
