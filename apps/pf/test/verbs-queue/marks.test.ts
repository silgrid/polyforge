// marks.test.ts — the STATUS-cell marks pf queue derives from a row: 前置被搁置 when a dependency blocker is parked
// for a person (a parent's child is not a dependency), in the table and the summary row.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markNeedsInteraction, renderWITable, summaryRow, type WIView } from '../../src/verbs/queue/render.ts';

const row = (slug: string, waiting: { slug: string; status: string; via?: string }[]): WIView => ({
  id: 'wi_' + slug, slug, project: 'p', goal: 'g', status: 'ready', priority: 'normal', bundle_name: 'develop',
  content: '## 验收\n\n- AC1 x\n\n## 分析\n\n免分析（2026-12-07）\n', waiting_for: waiting as WIView['waiting_for'],
});

test('a parked dependency blocker marks 前置被搁置; a parked child, or a blocker still running, does not', async () => {
  const items = [row('p#1', [{ slug: 'p#9', status: 'parked' }]), row('p#2', [{ slug: 'p#8', status: 'parked', via: 'child' }]),
    row('p#3', [{ slug: 'p#7', status: 'running' }])];
  await markNeedsInteraction(items, () => null);
  assert.deepEqual(items.map((it) => it.blocker_parked), [true, false, false]);
  let out = '';
  renderWITable({ write: (c) => { out += String(c); } }, items);
  const lines = out.split('\n');
  assert.ok(lines.find((l) => l.startsWith('p#1'))!.includes('ready (前置被搁置)'), out);
  assert.ok(!lines.find((l) => l.startsWith('p#2'))!.includes('前置被搁置'), out);
  assert.equal(summaryRow(items[0]!).blocker_parked, true);
});
