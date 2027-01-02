import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeStation, runPf, takeRequests, type Answer } from '../helpers.ts';

const T = { timeout: 20_000 };

test('step handoff, step plan, and step run validate arguments locally and forward exact tool payloads', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-step-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, 'report.md');
  const log = join(dir, 'run.log');
  writeFileSync(report, '---\nverdict: merge\n---\nReady\n');

  type Row = {
    argv: string[];
    reqs: { method: string; path: string; body: Record<string, unknown> }[];
    replies: Answer[];
    code: number;
    stdout: string;
    stderr: string;
  };
  let replies: Answer[] = [];
  const st = await fakeStation(req => {
    if (req.method !== 'POST' || !['/step/handoff', '/step/plan', '/step/run'].includes(req.path)) {
      return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${req.method} ${req.path}` }) };
    }
    const next = replies.shift();
    if (!next) return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected extra ${req.method} ${req.path}` }) };
    return next;
  });
  t.after(() => st.close());
  const env = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test', PF_DAEMON_SOCKET: st.socket };

  for (const [argv, stderr] of [
    [['step', 'handoff', '--body', `@${report}`], 'pf: Expected --status\n'],
    [['step', 'handoff', '--status', 'done'], 'pf: Expected --body\n'],
    [['step', 'handoff', '--status', 'done', 'extra'], 'pf: Unexpected handoff argument\n'],
    [['step', 'handoff', '--status', 'ask', '--body', 'inline'], 'pf: step handoff --body is @file (or - for stdin), not inline text\n'],
    [['step', 'handoff', '--status', 'fail', '--body', `@${join(dir, 'missing')}`], `pf: step handoff --body: open ${join(dir, 'missing')}: no such file or directory\n`],
    [['step', 'plan', 'extra'], 'pf: Unexpected plan argument\n'],
    [['step', 'plan', '--label', 'unit'], 'pf: Unknown option \'--label\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--label"\n'],
    [['step', 'plan', '--tier'], "pf: Option '--tier <value>' argument missing\n"],
    [['step', 'run', 'true'], 'pf: Expected -- <command>\n'],
    [['step', 'run', '--heavy', '--'], 'pf: Expected -- <command>\n'],
    [['step', 'run', 'arg', '--', 'true'], 'pf: Unexpected step run argument\n'],
    [['step', 'run', '--bad', '--', 'true'], 'pf: Unknown option \'--bad\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--bad"\n'],
    [['step', 'run', '--label', '--', 'true'], "pf: Option '--label <value>' argument missing\n"],
  ] as const) {
    assert.deepEqual(await runPf([...argv], env), { code: 1, stdout: '', stderr }, argv.join(' '));
  }
  assert.deepEqual(takeRequests(st), []);

  const begin = (extra: Record<string, unknown>) => ({
    method: 'POST', path: '/step/run', body: { phase: 'begin', cwd: process.cwd(), wait: 1_800_000, ...extra },
  });
  const end = (exit: number) => ({ method: 'POST', path: '/step/run', body: { phase: 'end', id: '1', exit } });
  const lease: Answer = { body: JSON.stringify({ id: '1', path: log, cwd: dir }) };

  const rows: Row[] = [
    {
      argv: ['step', 'handoff', '--status', 'done', '--body', `@${report}`],
      reqs: [{ method: 'POST', path: '/step/handoff', body: { status: 'done', body: '---\nverdict: merge\n---\nReady\n' } }],
      replies: [{ body: '{"status":"done","step":"build"}' }],
      code: 0, stdout: '{"status":"done","step":"build"}\n', stderr: '',
    },
    {
      argv: ['step', 'handoff', '--status', 'other', '--body', `@${report}`],
      reqs: [{ method: 'POST', path: '/step/handoff', body: { status: 'other', body: '---\nverdict: merge\n---\nReady\n' } }],
      replies: [{ status: 400, body: '{"code":"DAEMON-400","detail":"Invalid status or empty handoff"}' }],
      code: 1, stdout: '', stderr: 'pf: DAEMON-400: Invalid status or empty handoff\n',
    },
    {
      argv: ['step', 'plan', '--check-carries', '--repo', 'app', '--tier', 'light'],
      reqs: [{ method: 'POST', path: '/step/plan', body: { tier: 'light', repo: 'app', checkCarries: true } }],
      replies: [{ body: '{"commands":[]}' }],
      code: 0, stdout: '{"commands":[]}\n', stderr: '',
    },
    {
      argv: ['step', 'plan', '--repo', 'none'],
      reqs: [{ method: 'POST', path: '/step/plan', body: { repo: 'none', checkCarries: false } }],
      replies: [{ status: 500, body: '{"code":"DAEMON-500","detail":"Unknown repository: none"}' }],
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown repository: none\n',
    },
    {
      argv: ['step', 'plan', '--tier', 'bogus'],
      reqs: [{ method: 'POST', path: '/step/plan', body: { tier: 'bogus', checkCarries: false } }],
      replies: [{ status: 500, body: '{"code":"DAEMON-500","detail":"Unknown tier"}' }],
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown tier\n',
    },
    {
      argv: ['step', 'run', '--repo', 'app', '--expect', 'pass', '--label', 'fast', '--', 'true'],
      reqs: [begin({ repo: 'app', expect: 'pass', label: 'fast', argv: ['true'] }), end(0)],
      replies: [lease, { body: '{"id":"1","exit":0}' }],
      code: 0, stdout: '{"id":"1","exit":0}\n', stderr: '',
    },
    {
      argv: ['step', 'run', '--heavy', '--label', 'unit', '--unit', 'parser', '--expect', 'fail', '--', 'sh', '-c', 'exit 3'],
      reqs: [begin({ heavy: true, label: 'unit', unit: 'parser', expect: 'fail', argv: ['sh', '-c', 'exit 3'] }), end(3)],
      replies: [lease, { body: '{"id":"1","exit":3}' }],
      code: 3, stdout: '{"id":"1","exit":3}\n', stderr: '',
    },
    {
      argv: ['step', 'run', '--', './absent'],
      reqs: [begin({ argv: ['./absent'] }), end(127)],
      replies: [lease, { body: '{"id":"1","exit":127}' }],
      code: 127, stdout: '{"id":"1","exit":127}\n', stderr: '',
    },
    {
      argv: ['step', 'run', '--expect', 'invalid', '--', 'printf', 'forbidden'],
      reqs: [begin({ expect: 'invalid', argv: ['printf', 'forbidden'] })],
      replies: [{ status: 500, body: '{"code":"DAEMON-500","detail":"Invalid expectation"}' }],
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Invalid expectation\n',
    },
    {
      argv: ['step', 'run', '--repo', 'missing', '--', 'true'],
      reqs: [begin({ repo: 'missing', argv: ['true'] })],
      replies: [{ status: 500, body: '{"code":"DAEMON-500","detail":"Unknown repository: missing"}' }],
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown repository: missing\n',
    },
    {
      argv: ['step', 'run', '--label', 'review', '--', 'printf', 'receipt'],
      reqs: [begin({ label: 'review', argv: ['printf', 'receipt'] }), end(0)],
      replies: [lease, { status: 500, body: '{"code":"DAEMON-500","detail":"Unknown command"}' }],
      code: 2, stdout: '', stderr: 'pf: DAEMON-500: Unknown command\n',
    },
    {
      argv: ['step', 'run', '--', 'true'],
      reqs: [begin({ argv: ['true'] })],
      replies: [{ body: '{"waiting":"exclusive gate"}' }],
      code: 75, stdout: '{"waiting":"exclusive gate"}\n', stderr: 'pf step run: exclusive gate，原样再跑一次这条命令\n',
    },
  ];
  for (const row of rows) {
    replies = [...row.replies];
    assert.deepEqual(await runPf(row.argv, env), { code: row.code, stdout: row.stdout, stderr: row.stderr }, row.argv.join(' '));
    assert.deepEqual(takeRequests(st), row.reqs, row.argv.join(' '));
    assert.equal(replies.length, 0, row.argv.join(' '));
  }
});
