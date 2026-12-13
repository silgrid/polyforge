// alerts.test.ts — `pf fleet alerts` in-process against a fake station: the list (open, --all) through the station's
// /aihub proxy, AIHub's answer as is under --json; `alerts config` reads the settings and, with a flag, writes only
// what was set (a group by name resolved among the caller's groups, "" stops the messages); an AIHub without the
// routes is named; refused inside a workflow step, nothing sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation, type Seen } from '../verbs-file/helpers.ts';

const T = { timeout: 20_000 };

const open = JSON.stringify({
  alerts: [
    { id: 'alr_1', key: 'rate_limit:pi/glm-5.3', kind: 'rate_limit', subject: 'pi/glm-5.3', detail: '2 个作业在限流退避，已持续 6 分钟（alpha#3、alpha#4）', opened_at: '2026-12-07T08:00:00Z', opened_by: 'usr_a' },
    { id: 'alr_2', key: 'machine_lost:m-b', kind: 'machine_lost', subject: 'm-b', detail: '最后心跳在 12 分钟前', opened_at: '2026-12-07T07:50:00Z', opened_by: 'usr_a', cleared_at: '2026-12-07T07:58:00Z', cleared_by: 'usr_a' },
  ],
});
const settings = (o: Record<string, unknown> = {}) => JSON.stringify({ group_id: '', machine_lost_minutes: 10, rate_limit_minutes: 5, ...o });

test('fleet alerts: the open records through the station proxy, --all asks for the cleared too, --json as is', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/alerts': { status: 200, body: JSON.stringify({ alerts: [] }) },
    'GET /aihub/api/v1/alerts?state=all': { status: 200, body: open },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    assert.deepEqual(await runPf(['fleet', 'alerts'], env), { code: 0, stdout: 'no open alert\n', stderr: '' });
    assert.deepEqual(await runPf(['--json', 'fleet', 'alerts', '--all'], env), { code: 0, stdout: open + '\n', stderr: '' });
    const r = await runPf(['fleet', 'alerts', '--all'], env);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.match(lines[0]!, /^KIND +SUBJECT +OPENED +CLEARED +DETAIL$/);
    assert.match(lines[2]!, /^模型限流 +pi\/glm-5\.3 +2026-12-07T08:00:00Z +- +2 个作业在限流退避/);
    assert.match(lines[3]!, /^主机失联 +m-b +2026-12-07T07:50:00Z +2026-12-07T07:58:00Z +最后心跳在 12 分钟前$/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet alerts config: no flag only reads; a flag writes the set fields over the current ones', T, async () => {
  const sc = await scratch();
  const puts: string[] = [];
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/alerts/settings': { status: 200, body: settings({ group_id: 'conv_old', group_name: 'ops', updated_by: 'usr_a', updated_at: '2026-12-07T08:00:00Z' }) },
    'GET /aihub/api/v1/conversations': { status: 200, body: JSON.stringify({ conversations: [
      { id: 'conv_d', kind: 'direct', members: [], member_names: {}, created_at: '', last_seq: 0 },
      { id: 'conv_team', kind: 'group', name: '告警', members: [], member_names: {}, created_at: '', last_seq: 0 },
    ] }) },
    'PUT /aihub/api/v1/alerts/settings': (s: Seen) => {
      puts.push(s.body);
      return { status: 200, body: settings({ ...JSON.parse(s.body), group_name: '告警', updated_by: 'usr_a', updated_at: '2026-12-07T09:00:00Z' }) };
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    assert.deepEqual(await runPf(['fleet', 'alerts', 'config'], env), {
      code: 0, stderr: '',
      stdout: 'group:        ops (conv_old)\nmachine lost: 10 minutes\nrate limit:   5 minutes\nupdated:      2026-12-07T08:00:00Z by usr_a\n',
    });
    assert.deepEqual(puts, []);
    const r = await runPf(['fleet', 'alerts', 'config', '--group', '告警', '--rate-limit-minutes', '0'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(puts.map((b) => JSON.parse(b)), [{ group_id: 'conv_team', machine_lost_minutes: 10, rate_limit_minutes: 0 }]);
    assert.equal(r.stdout, 'group:        告警 (conv_team)\nmachine lost: 10 minutes\nrate limit:   off\nupdated:      2026-12-07T09:00:00Z by usr_a\n');
    await runPf(['fleet', 'alerts', 'config', '--group', ''], env);
    assert.deepEqual(JSON.parse(puts[1]!), { group_id: '', machine_lost_minutes: 10, rate_limit_minutes: 5 });
    const miss = await runPf(['fleet', 'alerts', 'config', '--group', 'nobody'], env);
    assert.deepEqual(miss, { code: 1, stdout: '', stderr: 'pf: fleet alerts config: no group named "nobody" among your conversations\n' });
    assert.equal(puts.length, 2, 'an unresolved group writes nothing');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet alerts: an AIHub without the routes is named; a stray argument sends nothing; refused inside a step', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const old = await runPf(['fleet', 'alerts'], env);
    assert.equal(old.code, 1);
    assert.equal(old.stderr, 'pf: HTTP-404: fleet alerts: this AIHub has no alerts (its alert route answered 404: it predates them) — upgrade the AIHub\n');
    const oldConfig = await runPf(['fleet', 'alerts', 'config'], env);
    assert.match(oldConfig.stderr, /^pf: HTTP-404: fleet alerts config: this AIHub has no alerts /);
    st.seen.length = 0;
    assert.deepEqual(await runPf(['fleet', 'alerts', 'x'], env), { code: 1, stdout: '', stderr: 'pf: fleet alerts: unexpected arguments [x]\n' });
    const step = { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' };
    const s = await runPf(['fleet', 'alerts'], step);
    assert.equal(s.code, 1);
    assert.match(s.stderr, /DAEMON-403: pf fleet refused inside a workflow step/);
    assert.deepEqual(st.seen.filter((x) => x.path.includes('/aihub/')), []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
