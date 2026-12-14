// carries: apps/desktop/src/renderer/butler-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { butlerAttention } from '../src/renderer/butler-client.ts';
import type { ButlerRow, ButlerPending } from '../src/renderer/butler-client.ts';

const question = (id: string): ButlerPending => ({ id, at: '2026-12-08T09:52:00Z', title: '选哪个？',
  options: [{ id: 'a', label: '按建议', recommended: true }] });
const row = (pending: ButlerPending[], state: ButlerRow['state'] = 'running'): ButlerRow =>
  ({ cell: 'default', project: 'alpha', state, generation: 1, pending });

test('the button counts each pending question and each butler that is not running', { timeout: 5000 }, () => {
  assert.equal(butlerAttention([row([question('q1'), question('q2')]), row([], 'no-model'), row([])]), 3);
  assert.equal(butlerAttention([row([question('q1')]), row([], 'stopped')]), 2);
});
