// carries: packages/ui/src/messaging/last-rounds.ts
import assert from 'node:assert/strict';
import type { AgentIndex, AgentRound } from '@polyforge/contract';
import { test } from 'node:test';
import { withLastRounds } from '../src/messaging/last-rounds.ts';

test('a group folded and opened again while its AIHub does not answer still has that AIHub\'s rows', () => {
  const row: AgentRound = { id: 'conv_1', profile: 'slow', title: 'a question', from: { mine: false }, to: { mine: true },
    state: 'answered', lastId: 'msg_1', lastAt: '2026-12-01T00:00:00Z' };
  const shown: AgentIndex = { groups: { away: { total: 1, rows: [row] } }, notices: [], missing: [], hubs: [{ profile: 'slow', total: { away: 1 } }] };
  const silent: AgentIndex = { groups: { away: { total: 0, rows: [] } }, notices: [], missing: [{ profile: 'slow', reason: '' }], hubs: [] };
  const folded = withLastRounds(silent, shown, () => 0);
  assert.deepEqual(withLastRounds(silent, folded, () => 10).groups.away, { total: 1, rows: [row] });
});
