import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missingLanes, missingLanesText } from '@polyforge/execution';

const roots = { factory: join(import.meta.dirname, '../../../workflows'), custom: join(import.meta.dirname, 'no-such-lanes') };

test('the queued tickets no lane of this host fits are named; one worked in a session or bound to a broken local lane misses none', async t => {
  const custom = await mkdtemp(join(tmpdir(), 'pf-lane-missing-'));
  t.after(() => rm(custom, { recursive: true, force: true }));
  await mkdir(join(custom, 'broken'), { recursive: true });
  await writeFile(join(custom, 'broken', 'LANE.md'), 'not a valid lane\n');
  const localRoots = { factory: roots.factory, custom };
  const items = [{ id: 'wi_2', bundle_name: 'gone', status: 'ready' }, { id: 'wi_1', slug: 'one', bundle_name: 'gone', status: 'draft' },
    { id: 'wi_3', bundle_name: 'develop', status: 'ready' }, { id: 'wi_4', bundle_name: 'gone', status: 'done' },
    { id: 'wi_5', bundle_name: 'session', status: 'draft' }, { id: 'wi_6', bundle_name: 'broken', status: 'ready' }];
  const rows = (await missingLanes(localRoots, items))!;
  assert.deepEqual(rows.map(row => [row.id, row.slug, row.bundle]), [['wi_1', 'one', 'gone'], ['wi_2', '', 'gone']]);
  assert.match(missingLanesText(rows), /^WFC-123: 2 queued work item\(s\)[\s\S]*one \(lane gone\), wi_2 \(lane gone\)/);
  assert.equal(await missingLanes(localRoots, items.slice(2)), null);
});
