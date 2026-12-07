// The built-in parent-wrap over a fake AIHub that refuses as the hub's wrap door does: a ready planning ticket whose
// children all finished closes done with one line per child (its wrap_report conclusion's first line); a lane-bound
// ticket, one without children, one with an unfinished child are left alone; a failed child and an operator the door
// refuses leave it to a person, logged once; hosts at once close it once; the note stays bounded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { loadSchedule } from '@polyforge/pf-core/workflow';
import { parentWrap, parentWrapNote, ParentWrapNoteMax, type BuiltinRun, type ParentWrapHub } from '../../src/schedules/index.ts';

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'workflows');
const run: BuiltinRun = { name: 'parent-wrap', project: 'p', params: {}, fire: new Date(0) };

interface Row {
  id: string;
  slug: string;
  seq: number;
  goal: string;
  status: string;
  bundle_name: string | null;
  parent_id: string | null;
  attrs: Record<string, unknown> | null;
}

class Hub implements ParentWrapHub {
  rows: Row[] = [];
  wraps: { id: string; note: string }[] = [];
  forbidden = new Set<string>();

  wi(id: string, status: string, o: Partial<Row> = {}): Row {
    const seq = this.rows.length + 1;
    const r: Row = { id, slug: `p#${seq}`, seq, goal: `goal of ${id}`, status, bundle_name: null, parent_id: null, attrs: null, ...o };
    this.rows.push(r);
    return r;
  }
  async listWorkItemSummariesRaw(f: { status?: string; limit?: number; after?: string }): Promise<Buffer | null> {
    const all = this.rows.filter((r) => r.status === f.status);
    const from = f.after ? all.findIndex((r) => r.id === f.after) + 1 : 0;
    const page = all.slice(from, from + (f.limit ?? 200));
    const more = from + page.length < all.length;
    const items = page.map((r) => ({ ...r, child_count: this.rows.filter((c) => c.parent_id === r.id).length }));
    return Buffer.from(JSON.stringify({ items, ...(more ? { next_cursor: page[page.length - 1]!.id } : {}) }));
  }
  async listChildren(id: string): Promise<api.WorkItem[] | null> {
    return this.rows.filter((r) => r.parent_id === id) as unknown as api.WorkItem[];
  }
  async wrapWorkItem(id: string, req: api.WrapRequest): Promise<Buffer | null> {
    const r = this.rows.find((x) => x.id === id)!;
    if (this.forbidden.has(id)) throw new PfError('AUTH-403', 'wrap requires reporter, maintainer or admin');
    if (['done', 'failed', 'canceled'].includes(r.status)) throw new PfError('CORE-410', 'work item is already terminal (done)');
    if (r.bundle_name) throw new PfError('CORE-409', 'work item has bundle');
    if (this.rows.some((c) => c.parent_id === id && !['done', 'failed', 'canceled'].includes(c.status))) throw new PfError('CORE-409', 'OPEN_CHILDREN');
    r.status = 'done';
    this.wraps.push({ id, note: req.note ?? '' });
    return Buffer.from('{}');
  }
}

test('a ready planning ticket whose children all finished closes done with one line per child', async () => {
  const hub = new Hub();
  const logs: string[] = [];
  hub.wi('wi_p', 'ready');
  hub.wi('wi_a', 'done', { parent_id: 'wi_p', bundle_name: 'develop', attrs: { wrap_report: { conclusion: 'the cache is fixed\nevidence: tests' } } });
  hub.wi('wi_b', 'canceled', { parent_id: 'wi_p' });
  // left alone: lane-bound, childless, an unfinished child, not ready
  hub.wi('wi_bound', 'ready', { bundle_name: 'develop' });
  hub.wi('wi_bc', 'done', { parent_id: 'wi_bound' });
  hub.wi('wi_lone', 'ready');
  hub.wi('wi_q', 'ready');
  hub.wi('wi_qa', 'done', { parent_id: 'wi_q' });
  hub.wi('wi_qb', 'running', { parent_id: 'wi_q', bundle_name: 'develop' });
  hub.wi('wi_draft', 'draft');
  hub.wi('wi_dc', 'done', { parent_id: 'wi_draft' });
  await parentWrap({ hub, log: (l) => logs.push(l) })(run);
  assert.deepEqual(hub.wraps.map((w) => w.id), ['wi_p']);
  const note = hub.wraps[0]!.note;
  assert.match(note, /^由内置定时任务 parent-wrap 收尾：2 张子票都已结束（canceled 1、done 1）。/);
  assert.match(note, /\n- p#2 goal of wi_a（done）：the cache is fixed\n- p#3 goal of wi_b（canceled）$/);
  assert.match(logs.join('\n'), /p#1 → done \(its 2 child ticket\(s\) all finished\)/);
});

test('a failed child and a refused operator leave the ticket to a person, each logged once', async () => {
  const hub = new Hub();
  const logs: string[] = [];
  hub.wi('wi_f', 'ready');
  hub.wi('wi_fa', 'failed', { parent_id: 'wi_f' });
  hub.wi('wi_g', 'ready');
  hub.wi('wi_ga', 'done', { parent_id: 'wi_g' });
  hub.forbidden.add('wi_g');
  const look = parentWrap({ hub, log: (l) => logs.push(l) });
  await look(run);
  await look(run);
  assert.equal(hub.wraps.length, 0);
  assert.equal(logs.filter((l) => l.includes('p#1 is left to a person: child ticket(s) p#2 failed')).length, 1);
  assert.equal(logs.filter((l) => l.includes("p#3 is left to a person: this host's operator may not wrap it")).length, 1);
  assert.equal(logs.length, 2);
});

test('hosts looking at once close the ticket once and log no refusal', async () => {
  const hub = new Hub();
  const logs: string[] = [];
  hub.wi('wi_p', 'ready');
  hub.wi('wi_a', 'done', { parent_id: 'wi_p' });
  await Promise.all([parentWrap({ hub, log: (l) => logs.push(l) })(run), parentWrap({ hub, log: (l) => logs.push(l) })(run)]);
  assert.equal(hub.wraps.length, 1);
  assert.equal(logs.length, 1, logs.join('\n'));
});

test('the note is bounded: rows past the bound are counted; the Bundle definition is locked, every 10 min, per project', () => {
  const kids = Array.from({ length: 400 }, (_, i) => ({ id: `c${i}`, slug: `p#${i + 10}`, seq: i + 10, goal: 'x'.repeat(60), status: 'done', attrs: null }) as unknown as api.WorkItem);
  const note = parentWrapNote('parent-wrap', kids);
  assert.ok(Buffer.byteLength(note, 'utf8') <= ParentWrapNoteMax, String(Buffer.byteLength(note, 'utf8')));
  assert.match(note, /\n- …另 \d+ 张$/);

  const { schedule, errors } = loadSchedule(join(workflowsDir, '_schedules', 'parent-wrap'), { builtin: true });
  assert.deepEqual(errors, []);
  assert.equal(schedule!.builtin, 'parent-wrap');
  assert.equal(schedule!.lock, true);
  assert.equal(schedule!.scope, 'project');
  assert.equal(schedule!.everyMs, 600_000);
});
