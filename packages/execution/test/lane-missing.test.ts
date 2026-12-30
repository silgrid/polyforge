import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { missingLanes, missingLanesText } from '@polyforge/execution';

const roots = { factory: join(import.meta.dirname, '../../../workflows'), custom: join(import.meta.dirname, 'no-such-lanes') };

test('the queued tickets no lane of this host fits are named; one worked in a session misses none', async () => {
  const items = [{ id: 'wi_2', bundle_name: 'gone', status: 'ready' }, { id: 'wi_1', slug: 'one', bundle_name: 'gone', status: 'draft' },
    { id: 'wi_3', bundle_name: 'develop', status: 'ready' }, { id: 'wi_4', bundle_name: 'gone', status: 'done' }, { id: 'wi_5', bundle_name: 'session', status: 'draft' }];
  const rows = (await missingLanes(roots, items))!;
  assert.deepEqual(rows.map(row => [row.id, row.slug, row.bundle]), [['wi_1', 'one', 'gone'], ['wi_2', '', 'gone']]);
  assert.match(missingLanesText(rows), /^WFC-123: 2 queued work item\(s\)[\s\S]*one \(lane gone\), wi_2 \(lane gone\)/);
  assert.equal(await missingLanes(roots, items.slice(2)), null);
});
