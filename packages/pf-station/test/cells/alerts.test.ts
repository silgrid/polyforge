// alerts.test.ts — the Cell's alert patrol (cells/alerts.ts) against a fake AIHub: a look reads the settings, the
// machines, the live view and the open records, opens and clears what the conditions say with the team message on the
// request; a key that is not an admin's (AUTH-403) or an AIHub without the routes (plain-text 404) pauses the patrol
// for an hour with one log line; any other failure is logged once per streak and changes nothing; looks never overlap.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { api } from '@polyforge/pf-core/contract';
import { AihubError } from '@polyforge/pf-core/aihub';
import { AlertPatrol, AlertPauseMs, type AlertHub } from '../../src/cells/alerts.ts';

const T = { timeout: 10_000 };

interface Fake extends AlertHub {
  calls: string[];
  settings: api.AlertSettings;
  machines: api.MachineStatus[];
  live: api.FleetLive;
  open: api.Alert[];
  fail: Partial<Record<string, unknown>>;
}

function fakeHub(): Fake {
  const f: Fake = {
    calls: [],
    settings: { group_id: 'conv_g', machine_lost_minutes: 10, rate_limit_minutes: 5 },
    machines: [],
    live: { as_of: '', stale_after_seconds: 120, drop_after_seconds: 300, admin_view: true, machines: [] },
    open: [],
    fail: {},
    async alertSettings() { return step(f, 'settings', f.settings); },
    async listMachines() { return step(f, 'machines', { count: f.machines.length, machines: f.machines, stale_after_seconds: 300 }); },
    async fleetLive() { return step(f, 'live', f.live); },
    async alerts() { return step(f, 'alerts', { alerts: f.open }); },
    async openAlert(req) {
      const a: api.Alert = { id: `alr_${req.subject}`, key: `${req.kind}:${req.subject}`, kind: req.kind, subject: req.subject, detail: req.detail, opened_at: '', opened_by: 'usr_a' };
      return step(f, `open ${a.key} ${req.message ?? ''}`, { alert: a, changed: true, message_id: 'msg_1' });
    },
    async clearAlert(id, req) {
      const a = f.open.find((x) => x.id === id)!;
      return step(f, `clear ${a.key} ${req.message ?? ''}`, { alert: { ...a, cleared_at: 'now' }, changed: true });
    },
  };
  return f;
}

function step<T>(f: Fake, call: string, answer: T): T {
  f.calls.push(call);
  const name = call.split(' ')[0]!;
  if (name in f.fail) throw f.fail[name];
  return answer;
}

function patrol(hub: AlertHub, now: { ms: number }) {
  const logs: string[] = [];
  const p = new AlertPatrol(hub, (s) => logs.push(s), () => now.ms);
  return { p, logs };
}

test('a look opens a lost machine with its message and clears a machine back', T, async () => {
  const hub = fakeHub();
  hub.machines = [
    { id: 'm-lost', live_wi_ids: ['wi_1'], last_heartbeat_at: '', heartbeat_age_seconds: 900, stale: true },
    { id: 'm-back', live_wi_ids: [], last_heartbeat_at: '', heartbeat_age_seconds: 20, stale: false },
  ];
  hub.open = [{ id: 'alr_m-back', key: 'machine_lost:m-back', kind: 'machine_lost', subject: 'm-back', detail: '', opened_at: '', opened_by: 'usr_a' }];
  const { p, logs } = patrol(hub, { ms: 0 });
  await p.look();
  assert.deepEqual(hub.calls, [
    'settings', 'machines', 'live', 'alerts',
    'open machine_lost:m-lost 【告警】主机 m-lost 失联：最后心跳在 15 分钟前，当时手上有 1 张票（wi_1）。',
    'clear machine_lost:m-back 【已恢复】主机 m-back 恢复心跳。',
  ]);
  assert.deepEqual(logs, [
    'daemon: alert opened machine_lost:m-lost (team message msg_1)',
    'daemon: alert cleared machine_lost:m-back',
  ]);
});

test('a look with both kinds off reads only the settings', T, async () => {
  const hub = fakeHub();
  hub.settings = { group_id: '', machine_lost_minutes: 0, rate_limit_minutes: 0 };
  const { p } = patrol(hub, { ms: 0 });
  await p.look();
  assert.deepEqual(hub.calls, ['settings']);
});

for (const [name, at, err, line] of [
  ['a key that is not an admin\'s', 'machines', new AihubError('AUTH-403', 'admin role required'),
    'daemon: alert patrol paused for 1h: this host\'s AIHub key is not an admin\'s (only admins\' hosts patrol)'],
  ['an AIHub without the alert routes', 'settings', new AihubError('HTTP-404', '404 page not found'),
    'daemon: alert patrol paused for 1h: this AIHub has no alert routes (it predates them)'],
] as const) {
  test(`${name} pauses the patrol for an hour with one log line`, T, async () => {
    const hub = fakeHub();
    hub.fail[at] = err;
    const now = { ms: 1_000 };
    const { p, logs } = patrol(hub, now);
    await p.look();
    const calls = hub.calls.length;
    now.ms += AlertPauseMs - 1;
    await p.look();
    assert.equal(hub.calls.length, calls, 'no AIHub call while paused');
    assert.deepEqual(logs, [line]);
    delete hub.fail[at];
    now.ms += 1;
    await p.look();
    assert.ok(hub.calls.length > calls, 'the patrol looks again after the hour');
  });
}

test('another failure is logged once per streak, changes nothing, and the recovery is logged', T, async () => {
  const hub = fakeHub();
  hub.fail.live = new Error('connect ECONNREFUSED');
  const { p, logs } = patrol(hub, { ms: 0 });
  await p.look();
  await p.look();
  assert.deepEqual(logs, ['daemon: alert patrol: look failed (connect ECONNREFUSED); retrying every minute']);
  assert.ok(!hub.calls.some((c) => c.startsWith('open') || c.startsWith('clear')));
  delete hub.fail.live;
  await p.look();
  assert.deepEqual(logs.slice(1), ['daemon: alert patrol recovered after 2 failed looks']);
});

test('an open that another host won posts nothing and logs nothing; looks never overlap', T, async () => {
  const hub = fakeHub();
  hub.machines = [{ id: 'm', live_wi_ids: ['wi_1'], last_heartbeat_at: '', heartbeat_age_seconds: 900, stale: true }];
  hub.openAlert = async (req) => {
    hub.calls.push('open');
    await new Promise((r) => setTimeout(r, 20));
    return { alert: { id: 'alr_x', key: `${req.kind}:${req.subject}`, kind: req.kind, subject: req.subject, detail: '', opened_at: '', opened_by: 'usr_b' }, changed: false };
  };
  const { p, logs } = patrol(hub, { ms: 0 });
  await Promise.all([p.look(), p.look()]);
  assert.equal(hub.calls.filter((c) => c === 'open').length, 1);
  assert.deepEqual(logs, []);
});

test('a message the AIHub skipped is logged with its reason', T, async () => {
  const hub = fakeHub();
  hub.machines = [{ id: 'm', live_wi_ids: ['wi_1'], last_heartbeat_at: '', heartbeat_age_seconds: 900, stale: true }];
  hub.openAlert = async (req) => ({
    alert: { id: 'alr_x', key: `${req.kind}:${req.subject}`, kind: req.kind, subject: req.subject, detail: '', opened_at: '', opened_by: 'usr_a' },
    changed: true, message_skipped: 'not_member',
  });
  const { p, logs } = patrol(hub, { ms: 0 });
  await p.look();
  assert.deepEqual(logs, ['daemon: alert opened machine_lost:m (no team message: not_member)']);
});
