// render.test.ts — the C5 renderers and the runs the replay cannot judge
// (polyforge#286 dev.29 C5): `pf task list`'s AGE column against an
// injected clock (TestTaskListAndShowRender run 1, skipped by the replay as
// clock-dependent), the conditional `pf ops status` columns, fmt's %.1f tie
// rule, time.RFC3339 and the task show durations.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPf } from '../kernel/helpers.ts';
import { renderStatus } from '../../src/verbs/exec/index.ts';
import { fixed1, formatRFC3339, goV, sortStrings } from '../../src/verbs/exec/shared.ts';

class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** A fake station on a unix socket: answers "METHOD path" from a table (404 otherwise). */
async function station(dir: string, table: Record<string, string>): Promise<{ sock: string; server: Server; seen: string[] }> {
  const sock = join(dir, 'pf.sock');
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const key = `${req.method} ${req.url}`;
    seen.push(key);
    const body = table[key];
    res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(body ?? '404 page not found\n');
  });
  await new Promise<void>((ok) => server.listen(sock, ok));
  return { sock, server, seen };
}

/** One in-process pf run at a fixed clock (the kernel's shared runner: process.env swapped, isolation asserted). */
function pf(argv: string[], env: Record<string, string>, now: Date): Promise<{ code: number; stdout: string; stderr: string }> {
  return runPf(argv, env, { cwd: env.HOME!, now: () => now });
}

test('task list: AGE is now − created_at truncated to the second, 0s for a zero or future created_at (TestTaskListAndShowRender run 1)', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c5-age-'));
  const st = await station(dir, {
    'GET /profiles': '{"profiles":[],"index":[]}',
    'GET /task/list': JSON.stringify({ tasks: [
      { id: 'task_0123456789abcdef', spec: { project: 'p' }, state: 'capped', created_at: '2026-01-01T00:00:00Z' },
      { id: 'task_b', spec: { project: 'q' }, state: 'running', created_at: '2026-12-04T09:59:59.400+00:00' },
      { id: 'task_c', spec: { project: 'q' }, state: 'running' },
      { id: 'task_d', spec: { project: 'q' }, state: 'running', created_at: '2027-01-01T00:00:00Z' },
    ] }),
  });
  try {
    const now = new Date('2026-12-04T10:00:00.900Z');
    const r = await pf(['task', 'list'], { PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: st.sock }, now);
    assert.equal(r.stderr, '');
    assert.equal(r.code, 0);
    // 2026-01-01 → 2026-12-04T10:00:00.9: 337 days 10 h → 8098h0m0s
    assert.equal(r.stdout, 'ID                     PROJECT  STATE    AGE\n' +
      '---------------------  -------  -------  ---------\n' +
      'task_0123456789abcdef  p        capped   8098h0m0s\n' +
      'task_b                 q        running  1s\n' +
      'task_c                 q        running  0s\n' +
      'task_d                 q        running  0s\n');
    assert.deepEqual(st.seen, ['GET /profiles', 'GET /task/list']);
  } finally {
    st.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task show: created/ended in RFC 3339 (no fraction, Z for a zero offset), wall truncated to the second', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c5-show-'));
  const st = await station(dir, {
    'GET /profiles': '{"profiles":[],"index":[]}',
    'GET /task/show/task_1': JSON.stringify({ id: 'task_1', spec: { project: 'p', max_duration_ns: 2_400_000_000_000, max_tokens: 1000000 }, state: 'failed',
      created_at: '2026-12-04T08:00:00.123456+08:00', ended_at: '2026-12-04T00:05:00.5+00:00', wall_consumed_ns: 300_987_654_321, tokens_consumed: 1234, error: 'boom', report: '' }),
  });
  try {
    const r = await pf(['task', 'show', 'task_1'], { PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: st.sock }, new Date());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'id: task_1\nproject: p\nstate: failed\ncreated: 2026-12-04T08:00:00+08:00\nended: 2026-12-04T00:05:00Z\n' +
      'wall: 5m0s of 40m0s\ntokens: 1234 of 1000000\nerror: boom\n\n\n');
  } finally {
    st.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task show: a stuck attempt reads stuck:, a transient one failed: (G9FIX)', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c5-show-'));
  const st = await station(dir, {
    'GET /profiles': '{"profiles":[],"index":[]}',
    'GET /task/show/task_2': JSON.stringify({ id: 'task_2', spec: { project: 'p', max_duration_ns: 2_400_000_000_000, max_tokens: 1000000 }, state: 'completed',
      created_at: '2026-12-04T00:00:00Z', ended_at: '2026-12-04T00:05:00Z', wall_consumed_ns: 300_000_000_000, tokens_consumed: 9, report: 'r',
      attempts: [
        { candidate: 'pi:p/glm', cause: 'upstream_transient', evidence: 'pi failed: exit status 1: 503' },
        { candidate: 'pi:p/kimi', cause: 'model_hung', evidence: 'no token for 5m' },
      ] }),
  });
  try {
    const r = await pf(['task', 'show', 'task_2'], { PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: st.sock }, new Date());
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes('failed: pi:p/glm (upstream_transient): pi failed: exit status 1: 503\n'), r.stdout);
    assert.ok(r.stdout.includes('stuck: pi:p/kimi (model_hung): no token for 5m\n'), r.stdout);
  } finally {
    st.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderStatus: CANDIDATE, RETRY, VERIFY and ORIGIN appear only while some job has one; display name, reload and tasks lines', { timeout: 10_000 }, () => {
  const w = new Sink();
  renderStatus(w, {
    machine_id: 'm1', display_name: 'box', auto: true, workspaces: ['/b', '/a'], queue: { pending: 0, running: 2, max_concurrent: 4 },
    model_health: { window: { duration: '1h', from: 'f', to: 't' }, warnings: [{ model: 'glm', effort: 'high', step: 'fix', rule: 'r', model_deaths: 1, dispatches: 16, rate: 0.0625 }] },
    reload: { pending: ['a', 'b'], overridden: ['c'] },
    tasks: { running: 1, limit: 2, completed: 3, capped: 4, failed: 5, interrupted: 6 },
    jobs: [
      { work_item_id: 'wi_1', slug: 'p#1', status: 'running', candidate: 'pi:x', retry_in_sec: 61, retry_cause: 'upstream', verify_queue: { position: 2, reason: 'gate', since: 's' }, origin: { kind: 'chat' }, step_age_sec: 3725, last_work_ago_sec: 5 },
      { work_item_id: 'wi_2', status: 'queued', retry_in_sec: 7 },
    ],
  });
  assert.equal(w.text(), 'daemon: m1 (box)  auto: on  max: 4  queue: 0 pending / 2 running\n' +
    'model health: WARN glm:high step fix — 1 model death(s) / 16 dispatch(es), 6.2% (r)\n' +
    'model health: see `pf ops models` for the full profile\n' +
    'reload: pending restart: a, b; overridden by flag: c\n' +
    'tasks: 1/2 running (completed 3, capped 4, failed 5, interrupted 6)\n' +
    'workspaces: /a, /b\n\n' +
    'WORK ITEM  STATUS   SESSION  SPAWN  AGENT PID  QUESTION  STEP-AGE  LAST-WORK  CANDIDATE  RETRY                  VERIFY           ORIGIN\n' +
    '---------  -------  -------  -----  ---------  --------  --------  ---------  ---------  ---------------------  ---------------  ------\n' +
    'p#1        running  -        -      -          -         62:05     00:05      pi:x       retry in 2m: upstream  queued #2: gate  chat\n' +
    'wi_2       queued   -        -      -          -         -         -          -          retry in 7s            -                -\n');
});

test('fixed1 is fmt %.1f: an exact tie rounds to even (6.25 → 6.2, 0.75 → 0.8), everything else as toFixed', { timeout: 10_000 }, () => {
  assert.deepEqual([6.25, 0.75, 0.25, 33.33333, 12.5, 0, 100, 2.35].map(fixed1), ['6.2', '0.8', '0.2', '33.3', '12.5', '0.0', '100.0', '2.4']);
});

test('formatRFC3339, goV, sortStrings: Go time.Format(RFC3339), fmt %v, sort.Strings', { timeout: 10_000 }, () => {
  assert.equal(formatRFC3339('2026-01-01T00:00:00.999999999Z'), '2026-01-01T00:00:00Z');
  assert.equal(formatRFC3339('2026-01-01T03:00:00-00:00'), '2026-01-01T03:00:00Z');
  assert.equal(formatRFC3339('2026-01-01T03:00:00+05:30'), '2026-01-01T03:00:00+05:30');
  assert.equal(formatRFC3339(undefined), '0001-01-01T00:00:00Z');
  assert.deepEqual([goV('m-a'), goV(undefined), goV(null), goV(3), goV(1e21), goV(true)], ['m-a', '<nil>', '<nil>', '3', '1e+21', 'true']);
  assert.deepEqual(sortStrings(['b', 'é', 'a', '\u{1F600}', 'ｚ']), ['a', 'b', 'é', 'ｚ', '\u{1F600}']);
});

test('task analysis-write: an unreadable @file is Go\'s *PathError (open/read), refused before any request', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c5-aw-'));
  const st = await station(dir, {});
  try {
    const env = { PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: st.sock };
    const empty = await pf(['task', 'analysis-write', '--content', '@'], env, new Date());
    assert.deepEqual([empty.code, empty.stderr], [1, 'pf: task analysis-write: open : no such file or directory\n']);
    const asDir = await pf(['task', 'analysis-write', '--content', '@' + dir], env, new Date());
    assert.deepEqual([asDir.code, asDir.stderr], [1, `pf: task analysis-write: read ${dir}: is a directory\n`]);
    const missing = await pf(['task', 'analysis-write', '--content', '@' + join(dir, 'nope.md')], env, new Date());
    assert.deepEqual([missing.code, missing.stderr], [1, `pf: task analysis-write: open ${join(dir, 'nope.md')}: no such file or directory\n`]);
    assert.deepEqual(st.seen, []);
  } finally {
    st.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
