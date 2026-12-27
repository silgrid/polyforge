// Both product tables of work-item statuses — the page's and the station's — are conformance/tables/wi-status.json's,
// the Go hub's table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wistatus } from '../src/contract/index.ts';
import { terminalWorkItemStatuses, workItemStatuses } from '../src/wi-status.ts';

const table = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'conformance', 'tables', 'wi-status.json'), 'utf8')) as {
  statuses: { value: string; label: string; held: boolean; terminal: boolean }[];
};

test('the statuses, labels and terminal set are the table\'s', { timeout: 10_000 }, () => {
  assert.deepEqual(workItemStatuses.map(s => [s.value, s.label]), table.statuses.map(s => [s.value, s.label]));
  assert.deepEqual([...terminalWorkItemStatuses].sort(), table.statuses.filter(s => s.terminal).map(s => s.value).sort());
});

test('the statuses, their order and the held and terminal sets are the table\'s', { timeout: 10_000 }, () => {
  assert.deepEqual([...wistatus.Statuses], table.statuses.map((s) => s.value));
  for (const s of table.statuses) {
    assert.equal(wistatus.isHeld(s.value), s.held, s.value);
    assert.equal(wistatus.isTerminal(s.value), s.terminal, s.value);
  }
});
