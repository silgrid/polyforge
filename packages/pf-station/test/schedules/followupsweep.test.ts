// The built-in followup-sweep over a fake AIHub that keeps the ledger, claims in the create and holds open_max and
// idempotency keys as AIHub does: below the threshold nothing is filed; at it one draft sweep ticket with no lane,
// the schedule's stamp and every unclaimed item claimed and listed by area; an open sweep ticket holds the next one
// off; two hosts at once file one; past AIHub's claim bound the rest waits; the Bundle's definition is locked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CreateWorkItemRequest, FollowupFilter } from '@polyforge/pf-core/aihub';
import { GoRawJSON, type api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { loadSchedule } from '@polyforge/pf-core/workflow';
import { followupSweep, SweepClaimsMax, sweepThreshold, type BuiltinRun, type FollowupSweepHub } from '../../src/schedules/index.ts';

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'workflows');
const run: BuiltinRun = { name: 'followup-sweep', project: 'p', params: { threshold: '50' }, fire: new Date(0) };

class Hub implements FollowupSweepHub {
  items: api.Followup[] = [];
  tickets: { id: string; req: CreateWorkItemRequest; source: string; status: string }[] = [];
  byKey = new Map<string, string>();
  lists = 0;

  add(n: number, area = ''): void {
    for (let i = 0; i < n; i++) {
      const k = this.items.length;
      this.items.push({
        id: `fu_${String(k).padStart(4, '0')}`, project: 'p', fp: `fp${k}`, title: `tail ${k}`, area, severity: 'minor', state: 'unclaimed',
        occurrences: 1, sources: [{ work_item_id: 'wi_1', slug: 'p#1', created_at: '' }], created_by: 'u', created_at: '', updated_at: '',
      });
    }
  }
  unclaimed(): api.Followup[] {
    return this.items.filter((it) => it.state === 'unclaimed');
  }
  async followups(_project: string, f: FollowupFilter = {}): Promise<api.FollowupsList> {
    this.lists++;
    const all = this.unclaimed();
    const from = f.after ? all.findIndex((it) => it.id === f.after) + 1 : 0;
    const page = all.slice(from, from + (f.limit ?? 200));
    const more = from + page.length < all.length;
    return { followups: page, total: all.length, ...(more ? { next: page[page.length - 1]!.id } : {}) };
  }
  async createWorkItemIdempotent(req: CreateWorkItemRequest, source = ''): Promise<{ workItem: api.WorkItem; created: boolean }> {
    const had = this.byKey.get(req.idempotency_key!);
    if (had !== undefined) return { workItem: { id: had, slug: had } as api.WorkItem, created: false };
    const open = this.tickets.filter((t) => t.source === source && t.status !== 'done').length;
    if (req.open_max !== undefined && open >= req.open_max) {
      throw new PfError('CORE-409', 'open', new GoRawJSON(JSON.stringify({ reason: 'OPEN_LIMIT', open: String(open), max: String(req.open_max) })));
    }
    for (const id of req.claims_followups ?? []) {
      const it = this.items.find((x) => x.id === id);
      if (it === undefined || it.state !== 'unclaimed') throw new PfError('CORE-409', 'claimed', new GoRawJSON(JSON.stringify({ reason: 'FOLLOWUP_CLAIMED', followup: id })));
    }
    const id = `wi_${100 + this.tickets.length}`;
    for (const fid of req.claims_followups ?? []) {
      const it = this.items.find((x) => x.id === fid)!;
      it.state = 'claimed';
      it.claim_wi = id;
    }
    this.tickets.push({ id, req, source, status: req.status || 'draft' });
    this.byKey.set(req.idempotency_key!, id);
    return { workItem: { id, slug: `p#${100 + this.tickets.length}` } as api.WorkItem, created: true };
  }
}

test('below the threshold nothing is filed; at it one draft sweep ticket claims every unclaimed item', async () => {
  const hub = new Hub();
  const logs: string[] = [];
  const sweep = followupSweep({ hub, log: (l) => logs.push(l) });
  hub.add(30, 'docs');
  hub.add(19, '');
  await sweep(run);
  assert.equal(hub.tickets.length, 0);
  assert.equal(hub.lists, 1, 'one page read to count');

  hub.add(1, 'cli');
  await sweep(run);
  assert.equal(hub.tickets.length, 1);
  const t = hub.tickets[0]!;
  assert.equal(t.source, 'schedule:followup-sweep');
  assert.equal(t.status, 'draft');
  assert.equal(t.req.status, undefined, 'filed as a draft');
  assert.equal(t.req.bundle_name, undefined, 'no lane');
  assert.equal(t.req.open_max, 1);
  assert.equal(t.req.claims_followups!.length, 50);
  assert.match(t.req.idempotency_key!, /^followup-sweep:[0-9a-f]{32}$/);
  assert.equal(hub.unclaimed().length, 0);
  assert.ok(hub.items.every((it) => it.claim_wi === t.id));
  const body = t.req.content!;
  assert.ok(body.indexOf('## cli（1 条）') < body.indexOf('## docs（30 条）') && body.indexOf('## docs（30 条）') < body.indexOf('## 未分组（19 条）'), body);
  assert.match(body, /- \[minor\] tail 0（fu_0000，出现 1 次；来自 p#1）/);
  assert.match(body, /维护者同意/);
  assert.match(logs.join('\n'), /50 unclaimed follow-up\(s\): filed p#101, claiming 50/);
});

test('an open sweep ticket holds the next one off, logged once; a finished one lets the next through', async () => {
  const hub = new Hub();
  const logs: string[] = [];
  const sweep = followupSweep({ hub, log: (l) => logs.push(l) });
  hub.add(50);
  await sweep(run);
  await sweep(run);
  assert.equal(hub.tickets.length, 1, 'a rerun files nothing: every item is claimed');
  hub.add(60);
  await sweep(run);
  await sweep(run);
  assert.equal(hub.tickets.length, 1);
  assert.equal(logs.filter((l) => l.includes('a sweep ticket is still open')).length, 1);
  hub.tickets[0]!.status = 'done';
  await sweep(run);
  assert.equal(hub.tickets.length, 2);
  assert.equal(hub.tickets[1]!.req.claims_followups!.length, 60);
});

test('two hosts sweeping the same ledger at once file one ticket', async () => {
  const hub = new Hub();
  hub.add(55);
  const a = followupSweep({ hub, log: () => {} });
  const b = followupSweep({ hub, log: () => {} });
  await Promise.all([a(run), b(run)]);
  assert.equal(hub.tickets.length, 1);
  assert.equal(hub.unclaimed().length, 0);
});

test("past AIHub's claim bound the ticket claims the oldest 500 and says the rest waits", async () => {
  const hub = new Hub();
  hub.add(620);
  await followupSweep({ hub, log: () => {} })(run);
  const t = hub.tickets[0]!;
  assert.equal(t.req.claims_followups!.length, SweepClaimsMax);
  assert.equal(hub.unclaimed().length, 120);
  assert.equal(hub.unclaimed()[0]!.id, 'fu_0500');
  assert.match(t.req.content!, /620 条未认领.*最多认领 500 条/);
});

test('the threshold param: a whole number of at least 1, else 50; the Bundle definition is locked, every 6 h, per project', async () => {
  assert.equal(sweepThreshold({}), 50);
  assert.equal(sweepThreshold({ threshold: '3' }), 3);
  for (const bad of ['0', '-1', '2.5', 'x', '']) assert.equal(sweepThreshold({ threshold: bad }), 50, bad);
  const hub = new Hub();
  hub.add(3);
  await followupSweep({ hub, log: () => {} })({ ...run, params: { threshold: '3' } });
  assert.equal(hub.tickets.length, 1);

  const { schedule, errors } = loadSchedule(join(workflowsDir, '_schedules', 'followup-sweep'), { builtin: true });
  assert.deepEqual(errors, []);
  assert.equal(schedule!.builtin, 'followup-sweep');
  assert.equal(schedule!.lock, true);
  assert.equal(schedule!.scope, 'project');
  assert.equal(schedule!.everyMs, 6 * 3600_000);
  assert.equal(schedule!.params.threshold, '50');
});
