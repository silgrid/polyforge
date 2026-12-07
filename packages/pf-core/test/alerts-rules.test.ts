// alerts-rules.test.ts — the alert conditions (src/alerts): a machine silent past the setting with work in hand opens
// machine_lost, one without work or long gone does not, its next heartbeat clears it; a model throttled at every look
// for the setting's minutes opens rate_limit, a look without it starts the window again, ten quiet minutes clear it;
// 0 minutes turns a kind off; an open record is never opened again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { api } from '../src/contract/index.ts';
import { evaluateAlerts, newAlertMemory, RateLimitQuietMs, type AlertInputs } from '../src/alerts/index.ts';

const T = { timeout: 10_000 };
const settings = (o: Partial<api.AlertSettings> = {}): api.AlertSettings => ({ group_id: 'conv_g', machine_lost_minutes: 10, rate_limit_minutes: 5, ...o });
const machine = (id: string, age: number, held: string[]): api.MachineStatus =>
  ({ id, live_wi_ids: held, last_heartbeat_at: '', heartbeat_age_seconds: age, stale: age > 300 });
const live = (machines: { id: string; stale?: boolean; jobs: Partial<api.FleetLiveJob>[] }[]): api.FleetLive => ({
  as_of: '', stale_after_seconds: 120, drop_after_seconds: 300, admin_view: true,
  machines: machines.map((m) => ({
    machine_id: m.id, received_at: '', as_of: '', age_seconds: 5, stale: m.stale ?? false,
    jobs: m.jobs.map((j) => ({ wi: 'wi_x', state: 'running', throttled: false, project: 'p', slug: 'p#1', ...j })),
  })),
});
const record = (kind: string, subject: string): api.Alert =>
  ({ id: `alr_${subject}`, key: `${kind}:${subject}`, kind, subject, detail: '', opened_at: '', opened_by: 'usr_a' });
const inputs = (o: Partial<AlertInputs>): AlertInputs => ({ settings: settings(), machines: [], live: live([]), open: [], nowMs: 0, ...o });

test('machine_lost: silent past the minutes with work in hand opens; idle, recent or a week gone does not', T, () => {
  const plan = evaluateAlerts(inputs({
    machines: [
      machine('m-lost', 11 * 60, ['wi_1', 'wi_2']),
      machine('m-idle', 3600, []),
      machine('m-fresh', 9 * 60, ['wi_3']),
      machine('m-ancient', 8 * 24 * 3600, ['wi_4']),
    ],
  }), newAlertMemory());
  assert.deepEqual(plan.clear, []);
  assert.deepEqual(plan.open, [{
    kind: 'machine_lost', subject: 'm-lost', detail: '最后心跳在 11 分钟前，当时手上有 2 张票（wi_1、wi_2）',
    message: '【告警】主机 m-lost 失联：最后心跳在 11 分钟前，当时手上有 2 张票（wi_1、wi_2）。',
  }]);
});

test('machine_lost: an open record is not opened again; a fresh heartbeat or a vanished machine clears it; 0 is off', T, () => {
  const open = [record('machine_lost', 'm-a'), record('machine_lost', 'm-b'), record('machine_lost', 'm-c')];
  const plan = evaluateAlerts(inputs({
    open,
    machines: [machine('m-a', 20 * 60, ['wi_1']), machine('m-b', 30, ['wi_1'])],
  }), newAlertMemory());
  assert.deepEqual(plan.open, []);
  assert.deepEqual(plan.clear.map((c) => [c.alert.subject, c.message]), [
    ['m-b', '【已恢复】主机 m-b 恢复心跳。'],
    ['m-c', '【已恢复】主机 m-c 已不在 AIHub 的机器表里。'],
  ]);
  const off = evaluateAlerts(inputs({ settings: settings({ machine_lost_minutes: 0 }), machines: [machine('m-x', 99 * 60, ['wi_1'])] }), newAlertMemory());
  assert.deepEqual(off.open, []);
});

test('machine_lost: more than five work items are named five and counted', T, () => {
  const held = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7'];
  const plan = evaluateAlerts(inputs({ machines: [machine('m', 600, held)] }), newAlertMemory());
  assert.equal(plan.open[0]!.detail, '最后心跳在 10 分钟前，当时手上有 7 张票（w1、w2、w3、w4、w5 等 7 张）');
});

test('rate_limit: throttled at every look for the minutes opens; a missed look restarts; stale machines say nothing', T, () => {
  const mem = newAlertMemory();
  const throttled = live([
    { id: 'm1', jobs: [{ harness: 'pi', model: 'glm-5.3', throttled: true, slug: 'p#1' }, { harness: 'claude', model: 'opus', slug: 'p#2' }] },
    { id: 'm2', stale: true, jobs: [{ harness: 'claude', model: 'opus', throttled: true, slug: 'p#3' }] },
  ]);
  const min = 60_000;
  for (const t of [0, 1, 2, 3, 4]) assert.deepEqual(evaluateAlerts(inputs({ live: throttled, nowMs: t * min }), mem).open, [], `minute ${t}`);
  // a look without the throttling: the window starts again
  assert.deepEqual(evaluateAlerts(inputs({ live: live([]), nowMs: 4.5 * min }), mem).open, []);
  for (const t of [5, 6, 7, 8, 9]) assert.deepEqual(evaluateAlerts(inputs({ live: throttled, nowMs: t * min }), mem).open, [], `minute ${t}`);
  const plan = evaluateAlerts(inputs({ live: throttled, nowMs: 10 * min }), mem);
  assert.deepEqual(plan.open, [{
    kind: 'rate_limit', subject: 'pi/glm-5.3', detail: '1 个作业在限流退避，已持续 5 分钟（p#1）',
    message: '【告警】模型 pi/glm-5.3 持续限流：1 个作业在限流退避，已持续 5 分钟（p#1）。',
  }]);
  const off = newAlertMemory();
  for (const t of [0, 10, 20]) assert.deepEqual(evaluateAlerts(inputs({ settings: settings({ rate_limit_minutes: 0 }), live: throttled, nowMs: t * min }), off).open, []);
});

test('rate_limit: a job without its model is named by its harness, or as 未知模型', T, () => {
  const mem = newAlertMemory();
  const throttled = live([{ id: 'm1', jobs: [{ harness: 'pi', throttled: true }, { throttled: true, slug: 'p#2' }] }]);
  evaluateAlerts(inputs({ live: throttled, nowMs: 0 }), mem);
  const plan = evaluateAlerts(inputs({ live: throttled, nowMs: 5 * 60_000 }), mem);
  assert.deepEqual(plan.open.map((o) => o.subject), ['pi', '未知模型']);
});

test('rate_limit: an open record clears after ten quiet minutes; throttling again restarts the quiet', T, () => {
  const mem = newAlertMemory();
  const open = [record('rate_limit', 'pi/glm-5.3')];
  const throttled = live([{ id: 'm1', jobs: [{ harness: 'pi', model: 'glm-5.3', throttled: true }] }]);
  assert.deepEqual(evaluateAlerts(inputs({ open, live: throttled, nowMs: 0 }), mem), { open: [], clear: [] });
  assert.deepEqual(evaluateAlerts(inputs({ open, nowMs: 1000 }), mem).clear, []);
  assert.deepEqual(evaluateAlerts(inputs({ open, live: throttled, nowMs: RateLimitQuietMs }), mem).clear, []);
  assert.deepEqual(evaluateAlerts(inputs({ open, nowMs: RateLimitQuietMs + 1000 }), mem).clear, []);
  assert.deepEqual(evaluateAlerts(inputs({ open, nowMs: 2 * RateLimitQuietMs }), mem).clear, []);
  const plan = evaluateAlerts(inputs({ open, nowMs: 2 * RateLimitQuietMs + 1000 }), mem);
  assert.deepEqual(plan.clear.map((c) => c.message), ['【已恢复】模型 pi/glm-5.3 已 10 分钟没有限流。']);
  // once the record is gone the memory lets it go
  evaluateAlerts(inputs({ nowMs: 2 * RateLimitQuietMs + 2000 }), mem);
  assert.equal(mem.quiet.size, 0);
  assert.equal(mem.throttled.size, 0);
});
