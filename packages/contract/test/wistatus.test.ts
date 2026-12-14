// The TS work-item statuses are conformance/tables/wi-status.json's (the Go hub's table).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wistatus } from '../src/contract/index.ts';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'wi-status.json'), 'utf8')) as {
  statuses: { value: string; held: boolean; terminal: boolean }[];
};

test('the statuses, their order and the held and terminal sets are the table\'s', { timeout: 10_000 }, () => {
  assert.deepEqual([...wistatus.Statuses], table.statuses.map((s) => s.value));
  for (const s of table.statuses) {
    assert.equal(wistatus.isHeld(s.value), s.held, s.value);
    assert.equal(wistatus.isTerminal(s.value), s.terminal, s.value);
  }
});

test('a close verdict maps to the status a session end sends', { timeout: 10_000 }, () => {
  assert.equal(wistatus.closeStatus('wrapped'), 'done');
  assert.equal(wistatus.closeStatus('blocked'), 'parked');
  assert.equal(wistatus.closeStatus('failed'), 'failed');
  assert.equal(wistatus.closeStatus('paused'), 'paused');
});
