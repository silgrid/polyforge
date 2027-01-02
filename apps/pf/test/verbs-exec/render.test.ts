import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, noIndex, runPf, Sink } from '../helpers.ts';
import { renderStatus } from '../../src/verbs/exec/index.ts';
import { formatRFC3339, sortStrings } from '../../src/shared/response.ts';

test('task list: AGE is now − created_at truncated to the second, 0s for a zero or future created_at (TestTaskListAndShowRender run 1)', { timeout: 20_000 }, async () => {
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /task/list': { body: JSON.stringify({ tasks: [
      { id: 'task_0123456789abcdef', spec: { project: 'p' }, state: 'capped', created_at: '2026-01-01T00:00:00Z' },
      { id: 'task_b', spec: { project: 'q' }, state: 'running', created_at: '2026-12-04T09:59:59.400+00:00' },
      { id: 'task_c', spec: { project: 'q' }, state: 'running' },
      { id: 'task_d', spec: { project: 'q' }, state: 'running', created_at: '2027-01-01T00:00:00Z' },
    ] }) },
  });
  try {
    const now = new Date('2026-12-04T10:00:00.900Z');
    const r = await runPf(['task', 'list'], { PF_DAEMON_SOCKET: st.socket }, { now: () => now });
    assert.equal(r.stderr, '');
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'ID                     PROJECT  STATE    AGE\n' +
      '---------------------  -------  -------  ---------\n' +
      'task_0123456789abcdef  p        capped   8098h0m0s\n' +
      'task_b                 q        running  1s\n' +
      'task_c                 q        running  0s\n' +
      'task_d                 q        running  0s\n');
    assert.deepEqual(st.seen.map((r) => `${r.method} ${r.path}`), ['GET /profiles', 'GET /task/list']);
  } finally {
    await st.close();
  }
});

test('task show: created/ended in RFC 3339 (no fraction, Z for a zero offset), wall truncated to the second', { timeout: 20_000 }, async () => {
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /task/show/task_1': { body: JSON.stringify({ id: 'task_1', spec: { project: 'p', max_duration_ns: 2_400_000_000_000, max_tokens: 1000000 }, state: 'failed',
      created_at: '2026-12-04T08:00:00.123456+08:00', ended_at: '2026-12-04T00:05:00.5+00:00', wall_consumed_ns: 300_987_654_321, tokens_consumed: 1234, error: 'boom', report: '' }) },
  });
  try {
    const r = await runPf(['task', 'show', 'task_1'], { PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'id: task_1\nproject: p\nstate: failed\ncreated: 2026-12-04T08:00:00+08:00\nended: 2026-12-04T00:05:00Z\n' +
      'wall: 5m0s of 40m0s\ntokens: 1234 of 1000000\nerror: boom\n\n\n');
  } finally {
    await st.close();
  }
});

test('task show: capped task omits ended line, prints zero timestamps and truncated flag before report body', { timeout: 20_000 }, async () => {
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /task/show/task_capped': { body: JSON.stringify({
      id: 'task_capped', spec: { project: 'p', max_tokens: 10 }, state: 'capped',
      truncated: true, report: 'the report body',
    }) },
  });
  try {
    assert.deepEqual(await runPf(['task', 'show', 'task_capped'], { PF_DAEMON_SOCKET: st.socket }), {
      code: 0,
      stderr: '',
      stdout: 'id: task_capped\nproject: p\nstate: capped\ncreated: 0001-01-01T00:00:00Z\nwall: 0s of 0s\ntokens: 0 of 10\ntruncated: true\n\nthe report body\n',
    });
  } finally {
    await st.close();
  }
});

test('task show: a stuck attempt reads stuck:, a transient one failed:', { timeout: 20_000 }, async () => {
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /task/show/task_2': { body: JSON.stringify({ id: 'task_2', spec: { project: 'p', max_duration_ns: 2_400_000_000_000, max_tokens: 1000000 }, state: 'completed',
      created_at: '2026-12-04T00:00:00Z', ended_at: '2026-12-04T00:05:00Z', wall_consumed_ns: 300_000_000_000, tokens_consumed: 9, candidate: 'pi:m/second', report: 'the draft',
      attempts: [
        { candidate: 'pi:p/glm', cause: 'upstream_transient', evidence: 'pi failed: exit status 1: 503' },
        { candidate: 'pi:p/kimi', cause: 'model_hung', evidence: 'no token for 5m' },
        { candidate: 'pi:m/first', cause: 'harness_silent', evidence: 'no output for 10m0s' },
      ] }) },
  });
  try {
    assert.deepEqual(await runPf(['task', 'show', 'task_2'], { PF_DAEMON_SOCKET: st.socket }), {
      code: 0,
      stderr: '',
      stdout: 'id: task_2\nproject: p\nstate: completed\ncreated: 2026-12-04T00:00:00Z\nended: 2026-12-04T00:05:00Z\n' +
        'wall: 5m0s of 40m0s\ntokens: 9 of 1000000\ncandidate: pi:m/second\n' +
        'failed: pi:p/glm (upstream_transient): pi failed: exit status 1: 503\n' +
        'stuck: pi:p/kimi (model_hung): no token for 5m\n' +
        'stuck: pi:m/first (harness_silent): no output for 10m0s\n\nthe draft\n',
    });
  } finally {
    await st.close();
  }
});

test('renderStatus: CANDIDATE, RETRY, VERIFY and ORIGIN appear only while some job has one; display name, reload and tasks lines; no model-health line', { timeout: 10_000 }, () => {
  const w = new Sink();
  renderStatus(w, {
    machine_id: 'm1', display_name: 'box', workspaces: ['/b', '/a'], queue: { pending: 0, running: 2, max_concurrent: 4 },
    reload: { pending: ['a', 'b'], overridden: ['c'] },
    tasks: { running: 1, limit: 2, completed: 3, capped: 4, failed: 5, interrupted: 6 },
    jobs: [
      { work_item_id: 'wi_1', slug: 'p#1', status: 'running', candidate: 'pi:x', retry_in_sec: 61, retry_cause: 'upstream', verify_queue: { position: 2, reason: 'gate', since: 's' }, origin: { kind: 'chat' }, step_age_sec: 3725, last_work_ago_sec: 5 },
      { work_item_id: 'wi_2', status: 'queued', retry_in_sec: 7 },
    ],
  });
  assert.equal(w.text(), 'daemon: m1 (box)  max: 4  queue: 0 pending / 2 running\n' +
    'reload: pending restart: a, b; overridden by flag: c\n' +
    'tasks: 1/2 running (completed 3, capped 4, failed 5, interrupted 6)\n' +
    'workspaces: /a, /b\n\n' +
    'WORK ITEM  STATUS   SESSION  SPAWN  AGENT PID  STEP-AGE  LAST-WORK  CANDIDATE  RETRY                  VERIFY           ORIGIN\n' +
    '---------  -------  -------  -----  ---------  --------  ---------  ---------  ---------------------  ---------------  ------\n' +
    'p#1        running  -        -      -          62:05     00:05      pi:x       retry in 2m: upstream  queued #2: gate  chat\n' +
    'wi_2       queued   -        -      -          -         -          -          retry in 7s            -                -\n');
});

test('formatRFC3339, sortStrings: Go time.Format(RFC3339), sort.Strings', { timeout: 10_000 }, () => {
  assert.equal(formatRFC3339('2026-01-01T00:00:00.999999999Z'), '2026-01-01T00:00:00Z');
  assert.equal(formatRFC3339('2026-01-01T03:00:00-00:00'), '2026-01-01T03:00:00Z');
  assert.equal(formatRFC3339('2026-01-01T03:00:00+05:30'), '2026-01-01T03:00:00+05:30');
  assert.equal(formatRFC3339(undefined), '0001-01-01T00:00:00Z');
  assert.deepEqual(sortStrings(['b', 'é', 'a', '\u{1F600}', 'ｚ']), ['a', 'b', 'é', 'ｚ', '\u{1F600}']);
});
