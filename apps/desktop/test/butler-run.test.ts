// carries: apps/desktop/src/renderer/butler-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { butlerAttention, butlerView } from '../src/renderer/butler-client.ts';
test('the button counts each pending question and each butler that is not running', { timeout: 5000 }, () => {
  const { rows } = butlerView({ handoverThreshold: 600000, rows: [
    { cell: 'default', project: 'alpha', state: 'running', generation: 3, context: { used: 312000, threshold: 600000 },
      pending: [{ id: 'q1', at: '2026-12-08T09:52:00Z', title: '选哪个？', options: [{ id: 'a', label: '按建议', recommended: true }] },
        { id: 'q2', at: 'not a time', title: '丢弃' }] },
    { cell: 'default', project: 'beta', state: 'no-model', generation: 0, pending: [] },
    { cell: 'default', project: 'gamma', state: 'bogus', pending: [] },
  ] });
  assert.deepEqual(rows.map(row => row.project), ['alpha', 'beta']);
  assert.equal(rows[0].pending.length, 1);
  assert.equal(butlerAttention(rows), 2);
});

test('a butler row takes the cell and project names the host takes, and drops the others', { timeout: 5000 }, () => {
  const row = (cell: string, project: string) => ({ cell, project, state: 'running', generation: 1, pending: [] });
  const view = butlerView({ rows: [row('default', 'Shop_v2.web'), row('Default', 'x'), row('default', '.hidden'), row('default', 'a b')] });
  assert.deepEqual(view.rows.map(item => `${item.cell}/${item.project}`), ['default/Shop_v2.web']);
});
