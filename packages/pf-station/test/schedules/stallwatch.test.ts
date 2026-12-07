// The built-in stall-watch over a fake AIHub: a running or wrapping work item whose holding machine has been silent
// past offline_after goes back to ready with the holder named as evidence; a fresh holder, this host's own work item,
// a paused one and a session-claimed one stay; a holder the live view no longer lists counts as silent for the view's
// drop age plus the time since this host first missed it; a refusal (the holder came back, the session changed) is no
// error.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError } from '@polyforge/pf-core/errors';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import type { api } from '@polyforge/pf-core/contract';
import { stallWatch, type StallWatchHub } from '../../src/schedules/index.ts';

const T = { timeout: 30_000 };

interface Row {
  id: string;
  slug: string;
  status: string;
  session_machine?: string;
  session_fingerprint?: string;
  step?: string;
}

class FakeHub implements StallWatchHub {
  rows: Row[] = [];
  /** the live view's machines and their summary ages (s) */
  ages = new Map<string, number>();
  ended: { wi: string; reason: string; evidence?: api.HolderOffline }[] = [];
  refuse = '';
  lists: string[] = [];
  async fleetLive(): Promise<api.FleetLive> {
    return {
      as_of: '', stale_after_seconds: 120, drop_after_seconds: 300, admin_view: false,
      machines: [...this.ages].map(([machine_id, age_seconds]) => ({ machine_id, age_seconds, received_at: '', as_of: '', stale: age_seconds > 120, jobs: [] })),
    } as unknown as api.FleetLive;
  }
  async listWorkItemSummariesRaw(f: { project?: string; status?: string }): Promise<Buffer | null> {
    this.lists.push(`${f.project}:${f.status}`);
    return Buffer.from(JSON.stringify({ items: this.rows.filter((r) => r.status === f.status) }));
  }
  async getWorkItem(id: string): Promise<api.WorkItem> {
    const r = this.rows.find((x) => x.id === id)!;
    return { id, slug: r.slug, status: r.status, attrs: r.step ? { current_step: { step: r.step, since: '', machine: r.session_machine } } : {} } as unknown as api.WorkItem;
  }
  async forceEndSession(wi: string, reason: string, evidence?: api.HolderOffline): Promise<void> {
    if (this.refuse !== '') throw new PfError('CORE-409', 'refused', new GoRawJSON(JSON.stringify({ reason: this.refuse })));
    this.ended.push({ wi, reason, evidence });
  }
}

function run(project = 'p', params: Record<string, string> = { offline_after: '10m' }) {
  return { name: 'stall-watch', project, params, fire: new Date() };
}

test('a silent holder past offline_after goes back to ready with the holder named as evidence', T, async () => {
  const hub = new FakeHub();
  hub.rows = [
    { id: 'wi_1', slug: 'p#1', status: 'running', session_machine: 'm-dead', session_fingerprint: 'fp1' },
    { id: 'wi_2', slug: 'p#2', status: 'wrapping', session_machine: 'm-dead', session_fingerprint: 'fp2' },
    { id: 'wi_3', slug: 'p#3', status: 'running', session_machine: 'm-alive', session_fingerprint: 'fp3' },
    { id: 'wi_4', slug: 'p#4', status: 'running', session_machine: 'm-self', session_fingerprint: 'fp4' },
    { id: 'wi_5', slug: 'p#5', status: 'running', session_machine: 'm-dead', session_fingerprint: 'fp5', step: 'session' },
    { id: 'wi_6', slug: 'p#6', status: 'paused', session_machine: 'm-dead', session_fingerprint: 'fp6' },
  ];
  hub.ages.set('m-dead', 11 * 60).set('m-alive', 30).set('m-self', 3600);
  const lines: string[] = [];
  await stallWatch({ hub, machineID: () => 'm-self', log: (l) => lines.push(l) })(run());
  assert.deepEqual(hub.ended.map((e) => [e.wi, e.evidence]), [
    ['wi_1', { expect_machine: 'm-dead', session_fingerprint: 'fp1' }],
    ['wi_2', { expect_machine: 'm-dead', session_fingerprint: 'fp2' }],
  ]);
  assert.match(hub.ended[0]!.reason, /m-dead/);
  assert.deepEqual(hub.lists, ['p:running', 'p:wrapping'], 'paused work items are never listed');
  assert.equal(lines.filter((l) => l.includes('p#1')).length, 1);
});

test('the threshold is the param; under it nothing moves', T, async () => {
  const hub = new FakeHub();
  hub.rows = [{ id: 'wi_1', slug: 'p#1', status: 'running', session_machine: 'm-dead', session_fingerprint: 'fp1' }];
  hub.ages.set('m-dead', 9 * 60);
  await stallWatch({ hub, machineID: () => 'm-self', log: () => {} })(run());
  assert.deepEqual(hub.ended, []);
  await stallWatch({ hub, machineID: () => 'm-self', log: () => {} })(run('p', { offline_after: '5m' }));
  assert.equal(hub.ended.length, 1);
});

test('a holder the live view dropped is silent for the drop age plus the time since this host first missed it', T, async () => {
  const hub = new FakeHub();
  hub.rows = [{ id: 'wi_1', slug: 'p#1', status: 'running', session_machine: 'm-gone', session_fingerprint: 'fp1' }];
  let now = 1_000_000;
  const look = stallWatch({ hub, machineID: () => 'm-self', log: () => {}, now: () => now });
  await look(run());
  assert.deepEqual(hub.ended, [], 'first missed: 5 min (the drop age) is under 10');
  now += 4 * 60_000;
  await look(run());
  assert.deepEqual(hub.ended, []);
  hub.ages.set('m-gone', 10);
  await look(run());
  now += 6 * 60_000;
  hub.ages.delete('m-gone');
  await look(run());
  assert.deepEqual(hub.ended, [], 'listed again in between: the clock starts over');
  now += 5 * 60_000;
  await look(run());
  assert.equal(hub.ended.length, 1);
});

test('a refusal from AIHub (the holder came back, the session changed) is logged and is no error', T, async () => {
  const hub = new FakeHub();
  hub.rows = [{ id: 'wi_1', slug: 'p#1', status: 'running', session_machine: 'm-dead', session_fingerprint: 'fp1' }];
  hub.ages.set('m-dead', 3600);
  hub.refuse = 'HOLDER_NOT_OFFLINE';
  const lines: string[] = [];
  await stallWatch({ hub, machineID: () => 'm-self', log: (l) => lines.push(l) })(run());
  assert.deepEqual(hub.ended, []);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /refused/);
});
