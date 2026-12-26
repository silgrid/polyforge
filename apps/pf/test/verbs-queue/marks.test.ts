// marks.test.ts — the STATUS-cell marks pf queue derives from a row: 前置被搁置 when a dependency blocker is parked
// for a person (a parent's child is not a dependency), in the table and the summary row; 未分析 never on a main
// session's ticket.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation } from '../verbs-file/helpers.ts';
import { markNeedsInteraction, renderWITable, summaryRow, type WIView } from '../../src/verbs/queue/render.ts';

const row = (slug: string, waiting: { slug: string; status: string; via?: string }[]): WIView => ({
  id: 'wi_' + slug, slug, project: 'p', goal: 'g', status: 'ready', priority: 'normal', bundle_name: 'develop',
  content: '## 验收\n\n- AC1 x\n\n## 分析\n\nx\n', waiting_for: waiting as WIView['waiting_for'],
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

test("a main session's ticket needs its acceptance, never an analysis", async () => {
  const items = ['session', 'develop'].map((bundle_name): WIView => ({ ...row('p#1', []), status: 'draft', bundle_name, content: '' }));
  await markNeedsInteraction(items, () => null);
  assert.deepEqual(items.map((it) => [it.acceptance_missing, it.analysis_missing]), [[true, false], [true, true]]);
});

test('the merged summary document keeps a row\'s waiting_on, and sends none for a row without one', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const items = [{ id: 'wi_1', slug: 'polyforge#1', project: 'polyforge', status: 'ready', waiting_on: 'owner' },
    { id: 'wi_2', slug: 'polyforge#2', project: 'polyforge', status: 'ready' }];
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/summary?project=polyforge': { status: 200, body: JSON.stringify({ items, total: 2, next_cursor: '' }) },
  });
  try {
    const r = await runPf(['--json', 'queue', '--summary'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { cwd: sc.ws });
    assert.equal(r.code, 0, r.stderr);
    const rows = JSON.parse(r.stdout).items as Record<string, unknown>[];
    assert.deepEqual(rows.map((it) => [it.slug, it.waiting_on, 'waiting_on' in it]), [['polyforge#1', 'owner', true], ['polyforge#2', undefined, false]]);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
