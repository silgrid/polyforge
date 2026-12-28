// The host and AIHub must agree on conformance/tables/ready-order.json.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseCapabilities, readyOrder } from '@polyforge/contract/host';

const repo = resolve(import.meta.dirname, '..', '..', '..');

test('readyOrder holds to conformance/tables/ready-order.json', { timeout: 10_000 }, () => {
  const doc = JSON.parse(readFileSync(join(repo, 'conformance', 'tables', 'ready-order.json'), 'utf8')) as {
    cases: { name: string; rows: { id: string; waited_by: number; priority: string; created_at: string }[]; order: string[] }[];
  };
  for (const c of doc.cases) {
    const got = readyOrder(c.rows, (r) => ({ waitedBy: r.waited_by, priority: r.priority, createdAt: r.created_at })).map((r) => r.id);
    assert.deepEqual(got, c.order, c.name);
  }
});


test('parseCapabilities: the declaration\'s shape', { timeout: 10_000 }, () => {
  assert.deepEqual(parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"gui","label":"a display","check":"test -n \\"$DISPLAY\\""}]}'),
    [{ id: 'gui', label: 'a display', check: 'test -n "$DISPLAY"' }]);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/2","capabilities":[]}'), /format/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"GUI","check":"x"}]}'), /id/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"a","check":"x"},{"id":"a","check":"y"}]}'), /twice/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[],"extra":1}'), /unknown key/);
});
