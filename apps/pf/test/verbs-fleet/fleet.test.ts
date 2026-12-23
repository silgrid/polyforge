// fleet.test.ts — `pf fleet live` in-process against a fake station (ARCH-TELEMETRY §4.3,
// §6 acceptance 6): one GET /api/v1/fleet/live through the station's /aihub proxy with the filters passed, the
// answer as is under --json, the admin and member tables; --mine refused locally when it is not one of the four values
// and refused when the answer does not echo it (an older AIHub ignores it); an AIHub without the route is named; and
// the verb is refused inside a workflow step and a task agent, nothing sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeLine } from '@polyforge/contract/host';
import { noIndex, runPf, scratch, startStation, type Seen } from '../verbs-file/helpers.ts';
import { shortAge } from '../../src/verbs/fleet/index.ts';

const T = { timeout: 20_000 };
const route = (s: Seen): string => `${s.method} ${s.path}`;

const ago = (now: Date, s: number) => new Date(now.getTime() - s * 1000).toISOString();
const job = (o: Record<string, unknown>) => ({ wi: 'wi_1', state: 'running', throttled: false, project: 'alpha', slug: 'alpha#3', ...o });
const adminAnswer = (now: Date) => JSON.stringify({
  as_of: now.toISOString(),
  stale_after_seconds: 120,
  drop_after_seconds: 300,
  admin_view: true,
  machines: [
    {
      machine_id: 'm-a', operator_id: 'usr_lin', received_at: ago(now, 10), as_of: ago(now, 10), age_seconds: 10, stale: false,
      slots: { max: 6, busy: 4, pending: 2, tasks_max: 2, tasks_busy: 1 }, drain: '',
      jobs: [
        job({ step: 'implement', round: 2, spawn_n: 7, harness: 'claude', model: 'claude-opus-5-5', effort: 'high', step_started_at: ago(now, 725), throttled: true }),
        job({ wi: 'wi_2', slug: 'alpha#4', state: 'paused', step: 'review', harness: 'pi', model: 'glm-5.3', step_started_at: ago(now, 30) }),
      ],
    },
    { machine_id: 'm-b', operator_id: 'usr_wu', received_at: ago(now, 150), as_of: ago(now, 150), age_seconds: 150, stale: true,
      slots: { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 }, drain: 'upgrade', jobs: [] },
  ],
});
const memberAnswer = (now: Date, mine?: string) => JSON.stringify({
  as_of: now.toISOString(),
  ...(mine ? { mine } : {}),
  stale_after_seconds: 120,
  drop_after_seconds: 300,
  admin_view: false,
  machines: [{ machine_id: 'm-a', received_at: ago(now, 5), as_of: ago(now, 5), age_seconds: 5, stale: false, jobs: [job({ step: 'build', harness: 'pi' })] }],
});

test('fleet live --json: one GET /fleet/live through the station proxy, the filters passed, AIHub\'s answer as is', T, async () => {
  const now = new Date();
  const sc = await scratch();
  const path = '/aihub/api/v1/fleet/live?machine=m-a&mine=reported&project=alpha';
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, [`GET ${path}`]: { status: 200, body: memberAnswer(now, 'reported') } });
  try {
    const r = await runPf(['--json', 'fleet', 'live', '--project', 'alpha', '--mine', 'reported', '--machine', 'm-a'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.deepEqual(r, { code: 0, stdout: memberAnswer(now, 'reported') + '\n', stderr: '' });
    assert.deepEqual(st.seen.map(route).filter((k) => k.includes('/aihub/')), [`GET ${path}`]);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet live: the admin view — the machine table (slots, pending, tasks, drain, stale) and one row per job', T, async () => {
  const now = new Date();
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'GET /aihub/api/v1/fleet/live': { status: 200, body: adminAnswer(now) } });
  try {
    const r = await runPf(['fleet', 'live'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { now: () => now });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], `fleet live as of ${now.toISOString()}: 2 machine(s), 2 job(s) (admin view: every reporting machine with its slots)`);
    assert.match(lines[2]!, /^MACHINE +OPERATOR +SLOTS +PENDING +TASKS +DRAIN +AGE$/);
    assert.match(lines[4]!, /^m-a +usr_lin +4\/6 +2 +1\/2 +- +10s$/);
    assert.match(lines[5]!, /^m-b +usr_wu +0\/4 +0 +0\/2 +upgrade +2m \(stale\)$/);
    assert.match(lines[7]!, /^WORK ITEM +PROJECT +MACHINE +STATE +STEP +MODEL +STEP AGE +NOTE$/);
    assert.match(lines[9]!, /^alpha#3 +alpha +m-a +running +implement \(round 2\) +claude:claude-opus-5-5:high +12m +throttled$/);
    assert.match(lines[10]!, /^alpha#4 +alpha +m-a +paused +review +pi:glm-5.3 +30s$/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet live: a member\'s view names what it leaves out; no job is said so', T, async () => {
  const now = new Date();
  const sc = await scratch();
  const empty = JSON.stringify({ as_of: now.toISOString(), stale_after_seconds: 120, drop_after_seconds: 300, admin_view: false, machines: [] });
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/fleet/live?mine=any': { status: 200, body: memberAnswer(now, 'any') },
    'GET /aihub/api/v1/fleet/live': { status: 200, body: empty },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['fleet', 'live', '--mine', 'any'], env);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], `fleet live as of ${now.toISOString()}: 1 machine(s), 1 job(s), mine=any (only the machines running work items this key may read; slots are shown to an AIHub admin)`);
    assert.ok(!r.stdout.includes('OPERATOR'), 'no machine table outside the admin view');
    assert.match(lines[4]!, /^alpha#3 +alpha +m-a +running +build +pi +- *$/);
    const e = await runPf(['fleet', 'live'], env);
    assert.equal(e.code, 0, e.stderr);
    assert.ok(e.stdout.endsWith('\nno job running on a reporting machine\n'), e.stdout);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet live --mine: an answer without the echo (an older AIHub ignores mine) is refused, never shown unfiltered', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'GET /aihub/api/v1/fleet/live?mine=ran': { status: 200, body: memberAnswer(new Date()) } });
  try {
    for (const argv of [['fleet', 'live', '--mine', 'ran'], ['--json', 'fleet', 'live', '--mine', 'ran']]) {
      const r = await runPf(argv, { ...sc.env, PF_DAEMON_SOCKET: st.socket });
      assert.equal(r.code, 1, argv.join(' '));
      assert.equal(r.stdout, '');
      const text = 'fleet live --mine: this AIHub does not filter by "mine" (its answer does not echo mine=ran: it predates it) — upgrade the AIHub, or run without --mine';
      assert.equal(r.stderr, `pf: ${text}\n`, 'a plain refusal: the same line under --json');
    }
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet live: an AIHub without the view (CORE-404) is named; a bad --mine, an unknown action or a stray argument send nothing', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/fleet/live': { status: 404, body: '{"code":"CORE-404","detail":"no such route"}' },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const old = await runPf(['fleet', 'live'], env);
    assert.deepEqual(old, {
      code: 1,
      stdout: '',
      stderr: 'pf: CORE-404: fleet live: this AIHub has no live fleet view (GET /api/v1/fleet/live answered "no such route": the AIHub predates it) — upgrade the AIHub\n',
    });
    st.seen.length = 0;
    assert.deepEqual(await runPf(['fleet', 'live', '--mine', 'mine'], env), {
      code: 1, stdout: '', stderr: 'pf: fleet live: --mine "mine" is not one of any|reported|assigned|ran\n',
    });
    assert.deepEqual(await runPf(['fleet'], env), { code: 1, stdout: '', stderr: 'pf: fleet: expected live or alerts\n' });
    assert.deepEqual(await runPf(['fleet', 'usage'], env), { code: 1, stdout: '', stderr: 'pf: fleet: unknown action "usage" (expected live or alerts)\n' });
    assert.deepEqual(await runPf(['fleet', 'live', 'm-a'], env), { code: 1, stdout: '', stderr: 'pf: fleet live: unexpected arguments [m-a]\n' });
    assert.deepEqual(st.seen.filter((s) => s.path.includes('/aihub/')), [], 'nothing reached AIHub');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('fleet live: refused inside a workflow step and a task agent (a data-plane verb), nothing sent', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'GET /aihub/api/v1/fleet/live': { status: 200, body: adminAnswer(new Date()) } });
  try {
    const step = { ...sc.env, PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' };
    const s = await runPf(['--json', 'fleet', 'live'], step);
    assert.equal(s.code, 1);
    assert.equal(s.stdout, '');
    assert.equal(s.stderr, envelopeLine({
      code: 'DAEMON-403',
      detail: 'pf fleet refused inside a workflow step: step agents hold no aihub access — a step\'s one entry is `pf step` (`pf step recall`, `pf step memory show`, `pf step remember`, `pf step hub`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)',
    }));
    const task = { ...sc.env, PF_DAEMON_SOCKET: st.socket, PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test', PF_TASK_TOKEN: 'tok' };
    const t = await runPf(['fleet', 'live'], task);
    assert.equal(t.code, 1);
    assert.match(t.stderr, /^pf: DAEMON-403: pf fleet live refused inside a task agent: /);
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('shortAge: seconds, minutes, hours with minutes', T, () => {
  assert.deepEqual([0, 59, 60, 725, 3599, 3600, 3725, -3].map(shortAge), ['0s', '59s', '1m', '12m', '59m', '1h00m', '1h02m', '0s']);
});
