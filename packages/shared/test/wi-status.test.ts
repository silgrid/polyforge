// The page's work-item statuses are conformance/tables/wi-status.json's, in its order, with its labels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { terminalWorkItemStatuses, unfinishedWorkItemStatuses, workItemStatusLabel, workItemStatuses } from '../src/wi-status.ts';

const table = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'conformance', 'tables', 'wi-status.json'), 'utf8')) as {
  statuses: { value: string; label: string; terminal: boolean }[];
};

test('the statuses, labels and terminal set are the table\'s', { timeout: 10_000 }, () => {
  assert.deepEqual(workItemStatuses.map(s => [s.value, s.label]), table.statuses.map(s => [s.value, s.label]));
  assert.deepEqual([...terminalWorkItemStatuses].sort(), table.statuses.filter(s => s.terminal).map(s => s.value).sort());
  assert.deepEqual([...unfinishedWorkItemStatuses], table.statuses.filter(s => !s.terminal).map(s => s.value));
  assert.equal(workItemStatusLabel('parked'), '搁置');
  assert.equal(workItemStatusLabel('queued'), 'queued');
});
