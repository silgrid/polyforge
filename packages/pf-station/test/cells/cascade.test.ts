// cascade.test.ts — the dependency cascade patrol: a ready work item whose edge blocker failed or was canceled moves
// to needs_owner once, with one comment; parked blockers, children and lost races move nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/pf-core/errors';
import { CascadePatrol, type CascadeHub } from '../../src/cells/index.ts';

const T = { timeout: 10_000 };

interface Row {
  id: string;
  slug: string;
  status: string;
  waiting_for?: { slug: string; status: string; via?: string }[];
}

class FakeHub implements CascadeHub {
  readonly rows = new Map<string, Row[]>();
  readonly calls: { method: string; path: string; body: unknown }[] = [];
  /** ids whose transition answers a conflict (another host moved it first) */
  readonly lost = new Set<string>();
  pageSize = 1;
  failList = false;

  async listWorkItemSummariesRaw(f: { project?: string; status?: string; limit?: number; after?: string }): Promise<Buffer | null> {
    if (this.failList) throw new Error('hub down');
    const all = (this.rows.get(f.project ?? '') ?? []).filter((r) => r.status === f.status);
    const from = f.after === undefined ? 0 : Number(f.after);
    const items = all.slice(from, from + this.pageSize);
    const next = from + this.pageSize < all.length ? String(from + this.pageSize) : '';
    return Buffer.from(JSON.stringify({ items, total: items.length, next_cursor: next }));
  }

  async do(method: string, path: string, body?: unknown): Promise<unknown> {
    this.calls.push({ method, path, body });
    const m = /^\/api\/v1\/work-items\/([^/]+)\/transition$/.exec(path);
    if (m !== null) {
      if (this.lost.has(m[1]!)) throw new PfError('CORE-409', 'not ready anymore');
      for (const rows of this.rows.values()) for (const r of rows) if (r.id === m[1]) r.status = (body as { to: string }).to;
    }
    return undefined;
  }
}

test('a ready work item whose edge blocker failed or was canceled moves to needs_owner once, with one comment', T, async () => {
  const hub = new FakeHub();
  hub.rows.set('p', [
    { id: 'wi_a', slug: 'p#1', status: 'ready', waiting_for: [{ slug: 'p#9', status: 'failed' }] },
    { id: 'wi_b', slug: 'p#2', status: 'ready', waiting_for: [{ slug: 'p#9', status: 'parked' }] },
    { id: 'wi_c', slug: 'p#3', status: 'ready', waiting_for: [{ slug: 'p#8', status: 'canceled', via: 'child' }] },
    { id: 'wi_d', slug: 'p#4', status: 'ready', waiting_for: [{ slug: 'p#7', status: 'canceled' }] },
  ]);
  hub.rows.set('q', [{ id: 'wi_e', slug: 'q#1', status: 'ready' }]);
  const logs: string[] = [];
  const patrol = new CascadePatrol(hub, () => ['p', 'q'], (l) => logs.push(l));
  const made = await patrol.look();
  assert.deepEqual(made.map((m) => m.id), ['wi_a', 'wi_d'], 'every page read (page size 1)');
  const transitions = hub.calls.filter((c) => c.path.endsWith('/transition'));
  assert.deepEqual(transitions.map((c) => [c.path, (c.body as { from: string; to: string }).from, (c.body as { to: string }).to]), [
    ['/api/v1/work-items/wi_a/transition', 'ready', 'needs_owner'],
    ['/api/v1/work-items/wi_d/transition', 'ready', 'needs_owner'],
  ]);
  const comments = hub.calls.filter((c) => c.path.endsWith('/comments'));
  assert.equal(comments.length, 2);
  assert.ok((comments[0]!.body as { body: string }).body.includes('p#9（失败）'));
  assert.deepEqual(await patrol.look(), [], 'a second look finds nothing left to move');
  assert.equal(hub.calls.filter((c) => c.path.endsWith('/comments')).length, 2);
});

test('a lost race (another host moved it first) leaves no comment and no log line; a failing list is logged once', T, async () => {
  const hub = new FakeHub();
  hub.rows.set('p', [{ id: 'wi_a', slug: 'p#1', status: 'ready', waiting_for: [{ slug: 'p#9', status: 'canceled' }] }]);
  hub.lost.add('wi_a');
  const logs: string[] = [];
  const patrol = new CascadePatrol(hub, () => ['p'], (l) => logs.push(l));
  assert.deepEqual(await patrol.look(), []);
  assert.equal(hub.calls.filter((c) => c.path.endsWith('/comments')).length, 0);
  assert.equal(logs.length, 0);
  hub.failList = true;
  await patrol.look();
  await patrol.look();
  assert.equal(logs.filter((l) => l.includes('look failed')).length, 1);
  hub.failList = false;
  await patrol.look();
  assert.ok(logs.some((l) => l.includes('recovered after 2 failed looks')));
});
