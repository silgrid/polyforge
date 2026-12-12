// carries: apps/desktop/src/renderer/history-cache.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedHistory, keepHistory } from '../src/renderer/history-cache.ts';
import type { History } from '../../../packages/contract/src/index.ts';

const history = (id: string): History => ({ messages: [{ role: 'user', text: id, entryId: id }], tools: [], entryIds: [id], hasMore: false });

test('the page remembers the last eight sessions it showed, the one shown longest ago going first', () => {
  for (let n = 0; n < 8; n++) keepHistory(`k:s${n}`, history(`s${n}`));
  // Showing s0 again makes it the newest.
  assert.equal(cachedHistory('k:s0')?.entryIds[0], 's0');
  keepHistory('k:s8', history('s8'));
  assert.equal(cachedHistory('k:s1'), undefined);
  for (const n of [0, 2, 3, 4, 5, 6, 7, 8]) assert.equal(cachedHistory(`k:s${n}`)?.entryIds[0], `s${n}`);
  // A newer history of a session replaces its older one.
  keepHistory('k:s8', history('s8b'));
  assert.equal(cachedHistory('k:s8')?.entryIds[0], 's8b');
  assert.equal(cachedHistory('other:s8'), undefined);
});
