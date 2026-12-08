// The release gate's reads and writes over a fake AIHub: what it reads for a version ticket, what it writes back
// (once per change), and the version tickets it files.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubError } from '../src/aihub/client.ts';
import type { api } from '../src/contract/index.ts';
import { checkVersionTicket, fileMissingVersionTickets, milestoneAfterCutoff, recordGateAnswer, type ReleaseHub } from '../src/release/index.ts';

type WI = api.WorkItem;

function wi(over: Partial<WI>): WI {
  return {
    id: 'wi_x', slug: 'p#0', seq: 0, project_id: 'prj', project: 'p', goal: 'g', content: '', parent_id: null, status: 'draft', priority: 'normal',
    milestone: null, labels: null, attrs: {}, reporter: 'u', assignee: null, waiting_on: null, bundle_name: null, source: 'human',
    created_at: '', updated_at: '', closed_at: null, ...over,
  };
}

/** An in-memory hub: work items by id, the list filters the gate uses, every write kept. */
class FakeHub implements ReleaseHub {
  items = new Map<string, WI>();
  writes: string[] = [];
  notes: { id: string; work_item_id: string; title: string; state: string }[] = [];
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
  async listNotesRaw(): Promise<Buffer | null> {
    return Buffer.from(JSON.stringify({ notes: this.notes.map((n) => ({ ...n, slug: '', kind: 'question', body: '', evidence: '', step: '', round: 0, spawn: 0, machine_id: '', noted_at: '' })), tickets: [] }));
  }
  async workItemNotesRaw(): Promise<Buffer | null> {
    return Buffer.from(JSON.stringify({ notes: [], tickets: [] }));
  }
  async patchWorkItem(id: string, body: Record<string, unknown> | null): Promise<Buffer | null> {
    const w = this.items.get(id)!;
    this.writes.push(`patch ${w.slug} ${Object.keys(body ?? {}).sort().join(',')}`);
    if (typeof body?.content === 'string') w.content = body.content;
    if (typeof body?.priority === 'string') w.priority = body.priority;
    const tr = body?.transition as { from: string; to: string } | undefined;
    if (tr) w.status = tr.to;
    return null;
  }
  async transitionWorkItem(id: string, req: api.TransitionRequest): Promise<Buffer | null> {
    const w = this.items.get(id)!;
    this.writes.push(`move ${w.slug} ${req.from}->${req.to}`);
    w.status = req.to;
    return null;
  }
  async createWorkItemIdempotent(req: { project: string; goal: string; content?: string | null; milestone?: string | null; attrs?: Record<string, unknown> | null; idempotency_key?: string }, source = ''): Promise<{ workItem: WI; created: boolean }> {
    const w = wi({ id: 'wi_n' + this.items.size, slug: 'p#' + (100 + this.items.size), goal: req.goal, content: req.content ?? '', milestone: req.milestone ?? null, attrs: req.attrs ?? {}, source });
    this.add(w);
    this.writes.push(`create ${req.milestone} ${req.idempotency_key} ${source}`);
    return { workItem: w, created: true };
  }
  async writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<WI> {
    const w = this.items.get(id)!;
    this.writes.push(`attrs ${w.slug} ${req.key}`);
    w.attrs = { ...(w.attrs ?? {}), [req.key]: JSON.parse((req.value as { text: string }).text) };
    return structuredClone(w);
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
const nowISO = '2026-12-07T12:00:00Z';

test('release flow: a blocked version ticket gets its report and its blockers raised once', { timeout: 10_000 }, async () => {
  const h = world();
  let c = await checkVersionTicket(h, 'wi_r', now);
  assert.equal(c.result.pass, false);
  assert.deepEqual(c.result.blockers, ['p#3']);
  let w = await recordGateAnswer(h, c, nowISO, true);
  assert.deepEqual(w, { report: true, moved: '', raised: ['p#3'], frozen: false, problems: [] });
  assert.deepEqual(h.writes, ['patch p#1 content', 'patch p#3 priority', 'attrs p#1 release_gate']);
  assert.match(h.items.get('wi_r')!.content!, /\n## 发版门禁\n\n检查于 2026-12-07T12:00:00Z。/);
  // the same findings later: nothing written, the raised ticket not raised again (even lowered by hand)
  h.writes = [];
  h.items.get('wi_3')!.priority = 'low';
  c = await checkVersionTicket(h, 'wi_r', now + 60_000);
  w = await recordGateAnswer(h, c, '2026-12-07T12:01:00Z', true);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(w.raised, []);
});

test('release flow: a finished, green milestone moves to needs_owner, freezes once, and moves back when it breaks', { timeout: 10_000 }, async () => {
  const h = world();
  h.items.get('wi_3')!.status = 'done';
  let c = await checkVersionTicket(h, 'wi_r', now);
  assert.equal(c.result.pass, true, JSON.stringify(c.result.items));
  let w = await recordGateAnswer(h, c, nowISO, true);
  assert.equal(w.moved, 'needs_owner');
  assert.equal(w.frozen, true);
  assert.deepEqual(h.writes, ['patch p#1 content,transition', 'attrs p#1 release', 'attrs p#1 release_gate']);
  assert.deepEqual(h.items.get('wi_r')!.attrs!.release, { milestone: 'v2', frozen_at: nowISO });
  // unsigned (the CLI): the report and the move only
  h.writes = [];
  h.add(green('wi_b2'), wi({ id: 'wi_b3', slug: 'p#b3', status: 'running', attrs: { integration_batch: { branch: 'main' } } }));
  c = await checkVersionTicket(h, 'wi_r', now + 60_000);
  assert.equal(c.result.pass, false);
  w = await recordGateAnswer(h, c, '2026-12-07T12:01:00Z', false);
  assert.equal(w.moved, 'draft');
  assert.deepEqual(h.writes, ['patch p#1 content', 'move p#1 needs_owner->draft']);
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
  let w = await recordGateAnswer(h, c, nowISO, true);
  assert.equal(w.moved, '');
  h.add(reh('wi_h2', 2, 'green', ['b'.repeat(40), 'a'.repeat(40)]));
  c = await checkVersionTicket(h, 'wi_r', now + 60_000);
  assert.equal(c.result.pass, true, JSON.stringify(c.result.items));
  w = await recordGateAnswer(h, c, '2026-12-07T12:01:00Z', true);
  assert.equal(w.moved, 'needs_owner');
  assert.match(h.items.get('wi_r')!.content!, /\n演练：wi_h2（green，2026-12-07T12:00:00Z）覆盖发版提交。/);
});

test('release flow: a bound or terminal version ticket is left alone', { timeout: 10_000 }, async () => {
  const h = world();
  h.items.get('wi_r')!.bundle_name = 'release';
  h.items.get('wi_r')!.status = 'ready';
  h.items.get('wi_3')!.status = 'done';
  const w = await recordGateAnswer(h, await checkVersionTicket(h, 'wi_r', now), nowISO, false);
  assert.equal(w.moved, '');
  h.items.get('wi_r')!.status = 'done';
  h.writes = [];
  await recordGateAnswer(h, await checkVersionTicket(h, 'wi_r', now), nowISO, true);
  assert.deepEqual(h.writes, []);
});

test('release flow: one version ticket per milestone an open ticket names, filed by the schedule', { timeout: 10_000 }, async () => {
  const h = world();
  h.add(wi({ id: 'wi_5', slug: 'p#5', status: 'ready', milestone: 'v3' }), wi({ id: 'wi_6', slug: 'p#6', status: 'done', milestone: 'v4' }),
    wi({ id: 'wi_7', slug: 'p#7', status: 'draft', milestone: 'v5' }), wi({ id: 'wi_8', slug: 'p#8', status: 'canceled', milestone: 'v5', attrs: { release: { milestone: 'v5' } } }));
  assert.deepEqual(await fileMissingVersionTickets(h, 'p'), ['v3']);
  assert.deepEqual(h.writes, ['create v3 schedule:release-ticket:v3 schedule:release-ticket']);
  const filed = [...h.items.values()].find((w) => w.milestone === 'v3' && w.attrs?.release)!;
  assert.equal(filed.goal, '发版 v3');
  assert.equal(filed.bundle_name, null);
  h.writes = [];
  assert.deepEqual(await fileMissingVersionTickets(h, 'p'), []);
  assert.deepEqual(h.writes, []);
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
