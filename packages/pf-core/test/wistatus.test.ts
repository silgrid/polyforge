// The TS work-item statuses and transitions are conformance/tables/wi-status.json's (the Go hub's table).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wistatus } from '../src/contract/index.ts';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'wi-status.json'), 'utf8')) as {
  statuses: { value: string; held: boolean; terminal: boolean }[];
  transitions: { from: string; to: string; door: string }[];
};

test('the statuses, their order and the held and terminal sets are the table\'s', { timeout: 10_000 }, () => {
  assert.deepEqual([...wistatus.Statuses], table.statuses.map((s) => s.value));
  for (const s of table.statuses) {
    assert.equal(wistatus.isHeld(s.value), s.held, s.value);
    assert.equal(wistatus.isTerminal(s.value), s.terminal, s.value);
  }
  for (const old of ['queued', 'blocked', 'wrapped']) assert.equal(wistatus.isStatus(old), false, old);
});

test('the transitions are the table\'s, door for door', { timeout: 10_000 }, () => {
  const key = (t: { from: string; to: string; door: string }) => `${t.from}>${t.to}@${t.door}`;
  assert.deepEqual(wistatus.Transitions.map(key).sort(), table.transitions.map(key).sort());
});

test('a close verdict maps to the status a session end sends', { timeout: 10_000 }, () => {
  assert.equal(wistatus.closeStatus('wrapped'), 'done');
  assert.equal(wistatus.closeStatus('blocked'), 'parked');
  assert.equal(wistatus.closeStatus('failed'), 'failed');
  assert.equal(wistatus.closeStatus('paused'), 'paused');
});
