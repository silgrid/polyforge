// The release gate's reads over a fake AIHub: what it reads for a version ticket and how it judges it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubError } from '../../pf-core/src/aihub/client.ts';
import type { api } from '../../contract/index.ts';
import { checkVersionTicket, milestoneAfterCutoff, type ReleaseHub } from '../src/release/index.ts';

type WI = api.WorkItem;

function wi(over: Partial<WI>): WI {
  return {
    id: 'wi_x', slug: 'p#0', seq: 0, project_id: 'prj', project: 'p', goal: 'g', content: '', parent_id: null, status: 'draft', priority: 'normal',
    milestone: null, labels: null, attrs: {}, reporter: 'u', assignee: null, waiting_on: null, bundle_name: null, source: 'human',
    created_at: '', updated_at: '', closed_at: null, ...over,
  };
}

/** An in-memory hub: work items by id and the list filters the gate uses. */
class FakeHub implements ReleaseHub {
  items = new Map<string, WI>();
  add(...ws: WI[]): void {
    for (const w of ws) this.items.set(w.id, w);
  }
  async getWorkItem(ref: string): Promise<WI> {
    const w = this.items.get(ref) ?? [...this.items.values()].find((x) => x.slug === ref);
    if (!w) throw new AihubError('CORE-404', `work item ${ref}`);
    return structuredClone(w);
  }
  async listWorkItemsFilteredRaw(f: { project?: string; status?: string; milestone?: string; attrs?: string[] | null }): Promise<Buffer | null> {
    const out = [...this.items.values()].filter((w) => {
      if (f.status && w.status !== f.status) return false;
      if (f.milestone && w.milestone !== f.milestone) return false;
      for (const a of f.attrs ?? []) {
        const [path, value] = [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)];
        let v: unknown = w.attrs;
        for (const k of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
        if (v !== value) return false;
      }
      return true;
    }).map((w) => ({ ...w, content: null }));
    return Buffer.from(JSON.stringify({ items: out, next_cursor: '' }));
  }
  async workItemNotesRaw(): Promise<Buffer | null> {
    return Buffer.from(JSON.stringify({ notes: [], tickets: [] }));
  }
}

const green = (id: string, landings: unknown[] = []): WI =>
  wi({ id, slug: 'p#' + id, status: 'done', attrs: { integration_batch: { branch: 'main', result: 'green', closed_at: '2026-12-07T10:00:00Z', main: { app: 'a'.repeat(40) }, landings } } });

function world(): FakeHub {
  const h = new FakeHub();
  h.add(
    wi({ id: 'wi_r', slug: 'p#1', milestone: 'v2', attrs: { release: { milestone: 'v2' } }, content: '## 版本计划\n\n- 主线分支：main\n\n## 已定\n\n- 换格式【已落地 #2】\n' }),
    wi({ id: 'wi_2', slug: 'p#2', status: 'done', milestone: 'v2', content: '## 验收\n- AC1 x\n' }),
    wi({ id: 'wi_3', slug: 'p#3', status: 'running', milestone: 'v2' }),
    green('wi_b'),
  );
  return h;
}

const now = Date.UTC(2026, 11, 7, 12);

test('release flow: an unfinished milestone ticket blocks the version ticket', { timeout: 10_000 }, async () => {
  const c = await checkVersionTicket(world(), 'wi_r', now);
  assert.equal(c.result.pass, false);
  assert.deepEqual(c.result.blockers, ['p#3']);
});

test('release flow: a finished, green milestone passes, and a running batch on its branch fails it again', { timeout: 10_000 }, async () => {
  const h = world();
  h.items.get('wi_3')!.status = 'done';
  let c = await checkVersionTicket(h, 'wi_r', now);
  assert.equal(c.result.pass, true, JSON.stringify(c.result.items));
  h.add(green('wi_b2'), wi({ id: 'wi_b3', slug: 'p#b3', status: 'running', attrs: { integration_batch: { branch: 'main' } } }));
  c = await checkVersionTicket(h, 'wi_r', now + 60_000);
  assert.equal(c.result.pass, false);
});

test('release flow: the gate reads the branch\'s rehearsals and holds a finished milestone until one covers the batch', { timeout: 10_000 }, async () => {
  const h = world();
  h.items.get('wi_3')!.status = 'done';
  const reh = (id: string, seq: number, result: string, covers: string[]): WI =>
    wi({ id, slug: 'p#' + id, seq, status: 'done', attrs: { rehearsal: { branch: 'main', result, closed_at: `2026-12-07T1${seq}:00:00Z`, repos: { app: { commit: covers[0], result, covers } } } } });
  h.add(reh('wi_h1', 1, 'red', ['a'.repeat(40)]), wi({ id: 'wi_h0', status: 'done', attrs: { rehearsal: { branch: 'epic/7', result: 'green', closed_at: '2026-12-07T11:30:00Z', repos: {} } } }));
  let c = await checkVersionTicket(h, 'wi_r', now);
  assert.equal(c.result.pass, false);
  assert.match(c.result.items[1]!.details.join('\n'), /PF-RELEASE-REHEARSAL_NOT_GREEN：main 最近一次演练 p#wi_h1/);
  h.add(reh('wi_h2', 2, 'green', ['b'.repeat(40), 'a'.repeat(40)]));
  c = await checkVersionTicket(h, 'wi_r', now + 60_000);
  assert.equal(c.result.pass, true, JSON.stringify(c.result.items));
});

test('release flow: past the cutoff a milestone sends new work to the next version', { timeout: 10_000 }, async () => {
  const h = world();
  h.items.get('wi_r')!.content = '## 版本计划\n\n- 主线分支：main\n- 加票截止：2026-12-07T11:00:00Z\n- 下一版：v3\n';
  assert.deepEqual(await milestoneAfterCutoff(h, 'p', 'v2', now, false), { milestone: 'v3', redirected: true, cutoff_at: '2026-12-07T11:00:00Z' });
  assert.deepEqual(await milestoneAfterCutoff(h, 'p', 'v2', now, true), { milestone: 'v2', redirected: false, cutoff_at: '' });
  assert.deepEqual(await milestoneAfterCutoff(h, 'p', 'v2', Date.UTC(2026, 11, 7, 10), false), { milestone: 'v2', redirected: false, cutoff_at: '' });
  assert.deepEqual(await milestoneAfterCutoff(h, 'p', 'v7', now, false), { milestone: 'v7', redirected: false, cutoff_at: '' });
  h.items.get('wi_r')!.status = 'done';
  assert.deepEqual(await milestoneAfterCutoff(h, 'p', 'v2', now, false), { milestone: 'v2', redirected: false, cutoff_at: '' }, 'a shipped version holds nothing back');
});
