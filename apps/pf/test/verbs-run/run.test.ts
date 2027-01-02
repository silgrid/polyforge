import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeStation, noIndex, runPf, takeRequests, type Answer } from '../helpers.ts';

const T = { timeout: 20_000 };

test('run decide forwards all decision actions and validates cursor and options locally', T, async t => {
  let reply: Answer = { body: '{"ledgerSeq":4}' };
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return noIndex;
    if (r.method === 'POST' && r.path === '/run/decide') return reply;
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  for (const [argv, stderr] of [
    [['run', 'decide', 'wi_demo', '--fail', '--why', 'x'], 'pf: Expected --expect\n'],
    [['run', 'decide', 'wi_demo', '--done', '--expect', 'build'], 'pf: Expected step@round\n'],
    [['run', 'decide', 'wi_demo', '--done', '--expect', 'build@-1'], 'pf: Expected step@round\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--why', 'x'], 'pf: Expected one decision\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done', '--fail'], 'pf: Expected one decision\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--next', 'review', '--rework', 'build'], 'pf: Expected one decision\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done', 'stray'], 'pf: Expected one decision\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done'], 'pf: Expected --why\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--park', '--why', 'stop'], 'pf: Expected --question\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done', '--why', 'ok', '--question', 'q'], 'pf: Unexpected --question\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done', '--why', 'ok', '--option', 'Yes'], 'pf: Unexpected --option\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--park', '--why', 'stop', '--question', 'q', '--option', ''], 'pf: Expected --option\n'],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--next'], "pf: Option '--next <value>' argument missing\n"],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--park', '--why', 'stop', '--per-owner'], "pf: Option '--per-owner <value>' argument missing\n"],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--done', '--why', 'ready', '--evidence'], "pf: Option '--evidence <value>' argument missing\n"],
    [['run', 'decide', 'wi_demo', '--expect', 'build@1', '--approve'], 'pf: Unknown option \'--approve\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--approve"\n'],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr }, argv.join(' '));
  }
  assert.deepEqual(takeRequests(st), []);

  for (const [argv, wantBody] of [
    [['run', 'decide', 'wi_demo', '--next', 'review', '--expect', 'build@1', '--why', 'ok', '--evidence', '1', '2', '3'],
      { wi: 'wi_demo', action: 'next', target: 'review', why: 'ok', expect: { step: 'build', round: 1 }, evidence: ['1', '2', '3'] }],
    [['run', 'decide', 'wi_demo', '--rework', 'build', '--expect', 'build@5', '--why', 'fix', '--per-owner', 'm1'],
      { wi: 'wi_demo', action: 'rework', target: 'build', why: 'fix', expect: { step: 'build', round: 5 }, perOwner: 'm1' }],
    [['run', 'decide', 'wi_demo', '--park', '--question', 'proceed?', '--option', 'Yes', '--option', 'No', '--expect', 'build@1', '--why', 'ask'],
      { wi: 'wi_demo', action: 'park', question: 'proceed?', options: [{ id: '1', label: 'Yes' }, { id: '2', label: 'No' }], why: 'ask', expect: { step: 'build', round: 1 } }],
    [['run', 'decide', 'wi_demo', '--done', '--expect', 'build@1', '--why', 'ready', '--evidence', '1', '--evidence', '2'],
      { wi: 'wi_demo', action: 'done', why: 'ready', expect: { step: 'build', round: 1 }, evidence: ['1', '2'] }],
    [['run', 'decide', 'wi_demo', '--fail', '--expect', 'build@1', '--why', 'broken', '--per-owner', 'm2'],
      { wi: 'wi_demo', action: 'fail', why: 'broken', expect: { step: 'build', round: 1 }, perOwner: 'm2' }],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 0, stdout: '{"ledgerSeq":4}\n', stderr: '' }, argv.join(' '));
    assert.deepEqual(takeRequests(st), [
      { method: 'GET', path: '/profiles' },
      { method: 'POST', path: '/run/decide', body: wantBody },
    ], argv.join(' '));
  }

  reply = { status: 500, body: '{"code":"DAEMON-500","detail":"Stale step@round"}' };
  assert.deepEqual(await pf('run', 'decide', 'wi_demo', '--done', '--why', 'ready', '--expect', 'build@0'), {
    code: 2, stdout: '', stderr: 'pf: DAEMON-500: Stale step@round\n',
  });
  assert.deepEqual(takeRequests(st), [
    { method: 'GET', path: '/profiles' },
    { method: 'POST', path: '/run/decide', body: { wi: 'wi_demo', action: 'done', why: 'ready', expect: { step: 'build', round: 0 } } },
  ]);
});

test('run subcommands and step agent start reject bad invocations locally before any request', T, async t => {
  const st = await fakeStation(r => {
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket });

  for (const [argv, stderr] of [
    [['run', 'start'], 'pf: run: expected show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red (see `pf help run`)\n'],
    [['run', 'unknown', 'one'], 'pf: run: expected show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red (see `pf help run`)\n'],
    [['run', 'stop', '--force'], 'pf: Expected work item\n'],
    [['run', 'show', 'one', 'two'], 'pf: Unknown tool or argument\n'],
    [['run', 'publish', 'one', '--heads', 'x'], 'pf: Unknown tool or argument\n'],
    [['run', 'wrap', 'one', '--force'], 'pf: Unknown tool or argument\n'],
    [['agent', 'start', '--role', 'step', 'w'], 'pf: Expected step name\n'],
    [['agent', 'start', '--role', 'step', 'w', 'a', 'b'], 'pf: Expected step name\n'],
    [['agent', 'start', '--role', 'step', 'w', 'a', '--model'], "pf: Option '--model <value>' argument missing\n"],
    [['run', 'check', 'w'], 'pf: Expected step name\n'],
    [['run', 'check', 'w', 'a', '--resume'], 'pf: Unknown option \'--resume\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--resume"\n'],
    [['run', 'evidence', 'w', 'label'], 'pf: Unexpected argument\n'],
    [['run', 'evidence', 'w', '--unit', 'unit'], 'pf: Unknown option \'--unit\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--unit"\n'],
    [['run', 'sync', 'w', '--continue=yes'], "pf: Option '--continue' does not take an argument\n"],
    [['run', 'merge', 'w', '--continue'], 'pf: Unknown option \'--continue\'. To specify a positional argument starting with a \'-\', place it at the end of the command after \'--\', as in \'-- "--continue"\n'],
    [['run', 'merge', 'w', '--heads'], "pf: Option '--heads <value>' argument missing\n"],
    [['run', 'landings'], 'pf: Expected project\n'],
    [['run', 'landings', 'a..b', '--project', 'demo'], 'pf: Unexpected project argument\n'],
    [['run', 'known-red', 'reopen', '--project', 'demo'], 'pf: Expected list, open or close\n'],
    [['run', 'known-red', 'list', 'close', '--project', 'demo'], 'pf: Expected list, open or close\n'],
    [['run', 'known-red', 'open', '--project', 'demo', '--data', '@missing.json'], "pf: ENOENT: no such file or directory, open 'missing.json'\n"],
    [['run', 'merge', 'w', '--heads', '@missing.json'], "pf: ENOENT: no such file or directory, open 'missing.json'\n"],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr }, argv.join(' '));
  }
  assert.deepEqual(takeRequests(st), []);
});

test('run lifecycle, evidence, repo ops, project queries, and step agent start forward exact POST bodies and pass through object or array responses', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-run-table-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctxFile = join(dir, 'ctx.md');
  const headsFile = join(dir, 'heads.json');
  const redFile = join(dir, 'red.json');
  writeFileSync(ctxFile, 'review now');
  writeFileSync(headsFile, '{"app":"aaaa"}');
  writeFileSync(redFile, '{"batch":"b1","source":"l2","tests":["unit"],"wi":"wi_demo"}');

  type Row = {
    argv: string[];
    env?: Record<string, string>;
    path: string;
    body: Record<string, unknown>;
    reply: Answer;
    code: number;
    stdout: string;
    stderr: string;
  };
  const rows: Row[] = [
    { argv: ['run', 'show', 'wi_demo'], path: '/run/show', body: { wi: 'wi_demo' }, reply: { body: '{"wi":"wi_demo","status":"active"}' }, code: 0, stdout: '{"wi":"wi_demo","status":"active"}\n', stderr: '' },
    { argv: ['run', 'show', 'wi_demo'], path: '/run/show', body: { wi: 'wi_demo' }, reply: { status: 500, body: '{"code":"DAEMON-500","detail":"Run not open: wi_demo"}' }, code: 2, stdout: '', stderr: 'pf: DAEMON-500: Run not open: wi_demo\n' },
    { argv: ['run', 'stop', 'wi_demo'], path: '/run/stop', body: { wi: 'wi_demo' }, reply: { body: '{"status":"done"}' }, code: 0, stdout: '{"status":"done"}\n', stderr: '' },
    { argv: ['run', 'wrap', 'wi_demo'], path: '/run/wrap', body: { wi: 'wi_demo' }, reply: { body: '{"conclusion":"ready"}' }, code: 0, stdout: '{"conclusion":"ready"}\n', stderr: '' },
    { argv: ['agent', 'start', '--role', 'step', 'wi_demo', 'build'], path: '/agent/start', body: { role: 'step', wi: 'wi_demo', step: 'build' }, reply: { body: '{"round":1}' }, code: 0, stdout: '{"round":1}\n', stderr: '' },
    { argv: ['agent', 'start', '--role', 'step', 'wi_demo', 'build', '--resume'], path: '/agent/start', body: { role: 'step', wi: 'wi_demo', step: 'build', resume: true }, reply: { body: '{"round":2}' }, code: 0, stdout: '{"round":2}\n', stderr: '' },
    { argv: ['agent', 'start', '--role', 'step', 'wi_demo', 'build', '--harness', 'pi', '--model', 'p/m', '--effort', 'high', '--context', `@${ctxFile}`], path: '/agent/start', body: { role: 'step', wi: 'wi_demo', step: 'build', harness: 'pi', model: 'p/m', effort: 'high', context: 'review now' }, reply: { body: '{"round":1}' }, code: 0, stdout: '{"round":1}\n', stderr: '' },
    { argv: ['run', 'check', 'wi_demo', 'review'], path: '/run/check', body: { wi: 'wi_demo', step: 'review' }, reply: { body: '[{"owe":"handoff:verdict","status":"ok"}]' }, code: 0, stdout: '[{"owe":"handoff:verdict","status":"ok"}]\n', stderr: '' },
    { argv: ['run', 'evidence', 'wi_demo'], path: '/run/evidence', body: { wi: 'wi_demo' }, reply: { body: '[{"id":"1","label":"unit"}]' }, code: 0, stdout: '[{"id":"1","label":"unit"}]\n', stderr: '' },
    { argv: ['run', 'evidence', 'wi_demo', '--step', 'review'], path: '/run/evidence', body: { wi: 'wi_demo', step: 'review' }, reply: { body: '[]' }, code: 0, stdout: '[]\n', stderr: '' },
    { argv: ['run', 'evidence', 'wi_demo', '--label', 'unit'], path: '/run/evidence', body: { wi: 'wi_demo', label: 'unit' }, reply: { body: '[{"id":"1"}]' }, code: 0, stdout: '[{"id":"1"}]\n', stderr: '' },
    { argv: ['run', 'evidence', 'wi_demo', '--head', 'bbbb'], path: '/run/evidence', body: { wi: 'wi_demo', head: 'bbbb' }, reply: { body: '[]' }, code: 0, stdout: '[]\n', stderr: '' },
    { argv: ['run', 'evidence', 'wi_demo', '--step', 'build', '--label', 'unit', '--head', 'abc'], path: '/run/evidence', body: { wi: 'wi_demo', step: 'build', label: 'unit', head: 'abc' }, reply: { body: '[{"id":"1"}]' }, code: 0, stdout: '[{"id":"1"}]\n', stderr: '' },
    { argv: ['run', 'sync', 'wi_demo'], path: '/run/sync', body: { wi: 'wi_demo' }, reply: { body: '{"status":"ff"}' }, code: 0, stdout: '{"status":"ff"}\n', stderr: '' },
    { argv: ['run', 'sync', 'wi_demo', '--continue'], path: '/run/sync', body: { wi: 'wi_demo', continue: true }, reply: { body: '{"status":"merged"}' }, code: 0, stdout: '{"status":"merged"}\n', stderr: '' },
    { argv: ['run', 'publish', 'wi_demo'], path: '/run/publish', body: { wi: 'wi_demo' }, reply: { body: '{"status":"unchanged"}' }, code: 0, stdout: '{"status":"unchanged"}\n', stderr: '' },
    { argv: ['run', 'merge', 'wi_demo'], path: '/run/merge', body: { wi: 'wi_demo' }, reply: { body: '{"status":"waiting"}' }, code: 0, stdout: '{"status":"waiting"}\n', stderr: '' },
    { argv: ['run', 'merge', 'wi_demo', '--heads', `@${headsFile}`, '--per-owner', 'm1'], path: '/run/merge', body: { wi: 'wi_demo', heads: { app: 'aaaa' }, perOwner: 'm1' }, reply: { body: '{"status":"merged"}' }, code: 0, stdout: '{"status":"merged"}\n', stderr: '' },
    { argv: ['run', 'landings'], env: { PF_BUTLER_PROJECT: 'demo' }, path: '/run/landings', body: { project: 'demo' }, reply: { body: '{"count":0,"landings":[]}' }, code: 0, stdout: '{"count":0,"landings":[]}\n', stderr: '' },
    { argv: ['run', 'landings', '--project', 'demo', '--from', 'v1'], path: '/run/landings', body: { project: 'demo', from: 'v1' }, reply: { body: '{"count":1,"landings":[]}' }, code: 0, stdout: '{"count":1,"landings":[]}\n', stderr: '' },
    { argv: ['run', 'landings', '--project', 'demo', '--to', 'HEAD'], path: '/run/landings', body: { project: 'demo', to: 'HEAD' }, reply: { body: '{"count":0,"landings":[]}' }, code: 0, stdout: '{"count":0,"landings":[]}\n', stderr: '' },
    { argv: ['run', 'landings', '--project', 'demo', '--from', 'v1', '--to', 'v2'], path: '/run/landings', body: { project: 'demo', from: 'v1', to: 'v2' }, reply: { body: '{"count":1,"landings":[]}' }, code: 0, stdout: '{"count":1,"landings":[]}\n', stderr: '' },
    { argv: ['run', 'known-red', '--project', 'demo'], path: '/run/known-red', body: { project: 'demo', action: 'list' }, reply: { body: '[{"batch":"b1","state":"open"}]' }, code: 0, stdout: '[{"batch":"b1","state":"open"}]\n', stderr: '' },
    { argv: ['run', 'known-red', 'list'], env: { PF_BUTLER_PROJECT: 'demo' }, path: '/run/known-red', body: { project: 'demo', action: 'list' }, reply: { body: '[]' }, code: 0, stdout: '[]\n', stderr: '' },
    { argv: ['run', 'known-red', 'open', '--project', 'demo', '--data', `@${redFile}`], path: '/run/known-red', body: { project: 'demo', action: 'open', data: { batch: 'b1', source: 'l2', tests: ['unit'], wi: 'wi_demo' } }, reply: { body: '[{"batch":"b1"}]' }, code: 0, stdout: '[{"batch":"b1"}]\n', stderr: '' },
    { argv: ['run', 'known-red', 'close', '--project', 'demo', '--data', '{"batch":"b2","state":"fixed","wi":"wi_demo"}'], path: '/run/known-red', body: { project: 'demo', action: 'close', data: { batch: 'b2', state: 'fixed', wi: 'wi_demo' } }, reply: { body: '[{"batch":"b1","state":"fixed"}]' }, code: 0, stdout: '[{"batch":"b1","state":"fixed"}]\n', stderr: '' },
  ];

  let current: Row | undefined;
  const st = await fakeStation(r => {
    if (r.method === 'GET' && r.path === '/profiles') return noIndex;
    if (current && r.method === 'POST' && r.path === current.path) return current.reply;
    return { status: 500, body: JSON.stringify({ code: 'UNEXPECTED', detail: `unexpected ${r.method} ${r.path}` }) };
  });
  t.after(() => st.close());

  for (const row of rows) {
    current = row;
    assert.deepEqual(await runPf(row.argv, { PF_DAEMON_SOCKET: st.socket, ...row.env }), { code: row.code, stdout: row.stdout, stderr: row.stderr }, row.argv.join(' '));
    assert.deepEqual(takeRequests(st), [
      { method: 'GET', path: '/profiles' },
      { method: 'POST', path: row.path, body: row.body },
    ], row.argv.join(' '));
  }
});
