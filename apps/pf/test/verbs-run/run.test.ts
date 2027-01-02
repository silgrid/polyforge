import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeStation, noIndex, runPf, type Answer } from '../helpers.ts';

const T = { timeout: 20_000 };

test('run decide forwards all decision actions and validates cursor and options locally', T, async t => {
  let reply: Answer = { body: '{"ledgerSeq":4}' };
  const st = await fakeStation(r => r.path === '/profiles' ? noIndex : reply);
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
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 1, stdout: '', stderr });
  }
  assert.equal(st.seen.length, 0);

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
    assert.deepEqual(await pf(...argv), { code: 0, stdout: '{"ledgerSeq":4}\n', stderr: '' });
    assert.equal(st.seen.at(-1)!.path, '/run/decide');
    assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), wantBody);
  }

  reply = { status: 500, body: '{"code":"DAEMON-500","detail":"Stale step@round"}' };
  assert.deepEqual(await pf('run', 'decide', 'wi_demo', '--done', '--why', 'ready', '--expect', 'build@0'), {
    code: 2, stdout: '', stderr: 'pf: DAEMON-500: Stale step@round\n',
  });
});

test('run lifecycle, check, evidence, and step agent start forward requests and relay daemon errors', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-run-life-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'ctx.md'), 'review now');
  let reply: Answer = { body: '{"ok":true}' };
  const st = await fakeStation(r => r.path === '/profiles' ? noIndex : reply);
  t.after(() => st.close());
  const pf = (...argv: string[]) => runPf(argv, { PF_DAEMON_SOCKET: st.socket }, { cwd: dir });

  for (const [argv, path, body] of [
    [['run', 'show', 'wi_demo'], '/run/show', { wi: 'wi_demo' }],
    [['run', 'stop', 'wi_demo'], '/run/stop', { wi: 'wi_demo' }],
    [['run', 'wrap', 'wi_demo'], '/run/wrap', { wi: 'wi_demo' }],
    [['run', 'check', 'wi_demo', 'review'], '/run/check', { wi: 'wi_demo', step: 'review' }],
    [['run', 'evidence', 'wi_demo', '--step', 'build', '--label', 'unit', '--head', 'abc'], '/run/evidence', { wi: 'wi_demo', step: 'build', label: 'unit', head: 'abc' }],
    [['agent', 'start', '--role', 'step', 'wi_demo', 'build', '--harness', 'pi', '--model', 'p/m', '--effort', 'high', '--resume', '--context', `@${join(dir, 'ctx.md')}`],
      '/agent/start', { role: 'step', wi: 'wi_demo', step: 'build', harness: 'pi', model: 'p/m', effort: 'high', resume: true, context: 'review now' }],
  ] as const) {
    assert.deepEqual(await pf(...argv), { code: 0, stdout: '{"ok":true}\n', stderr: '' });
    assert.equal(st.seen.at(-1)!.path, path);
    assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), body);
  }

  reply = { status: 500, body: '{"code":"DAEMON-500","detail":"Run not open: wi_demo"}' };
  assert.deepEqual(await pf('run', 'show', 'wi_demo'), { code: 2, stdout: '', stderr: 'pf: DAEMON-500: Run not open: wi_demo\n' });
});

test('run sync, publish, merge, landings, and known-red read @file payloads and reject bad invocations locally', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-run-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'heads.json'), '{"app":"aaaa"}');
  writeFileSync(join(dir, 'red.json'), '{"batch":"b1","source":"l2","tests":["unit"],"wi":"wi_demo"}');
  const st = await fakeStation(r => r.path === '/profiles' ? noIndex : { body: '{"status":"ok"}' });
  t.after(() => st.close());
  const pf = (argv: string[], extra: Record<string, string> = {}) => runPf(argv, { PF_DAEMON_SOCKET: st.socket, ...extra }, { cwd: dir });

  for (const [argv, stderr] of [
    [['run', 'start'], 'pf: run: expected show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red (see `pf help run`)\n'],
    [['run', 'unknown', 'one'], 'pf: run: expected show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red (see `pf help run`)\n'],
    [['run', 'stop', '--force'], 'pf: Expected work item\n'],
    [['run', 'show', 'one', 'two'], 'pf: Unknown tool or argument\n'],
    [['run', 'publish', 'one', '--heads', 'x'], 'pf: Unknown tool or argument\n'],
    [['run', 'wrap', 'one', '--force'], 'pf: Unknown tool or argument\n'],
    [['run', 'check', 'w'], 'pf: Expected step name\n'],
    [['run', 'evidence', 'w', 'label'], 'pf: Unexpected argument\n'],
    [['run', 'landings'], 'pf: Expected project\n'],
    [['run', 'landings', 'a..b', '--project', 'demo'], 'pf: Unexpected project argument\n'],
    [['run', 'known-red', 'reopen', '--project', 'demo'], 'pf: Expected list, open or close\n'],
    [['run', 'known-red', 'list', 'close', '--project', 'demo'], 'pf: Expected list, open or close\n'],
    [['run', 'known-red', 'open', '--project', 'demo', '--data', '@missing.json'], "pf: ENOENT: no such file or directory, open 'missing.json'\n"],
    [['run', 'merge', 'w', '--heads', '@missing.json'], "pf: ENOENT: no such file or directory, open 'missing.json'\n"],
  ] as const) {
    assert.deepEqual(await pf([...argv]), { code: 1, stdout: '', stderr });
  }
  assert.equal(st.seen.length, 0);

  for (const [argv, env, path, body] of [
    [['run', 'sync', 'wi_demo', '--continue'], {}, '/run/sync', { wi: 'wi_demo', continue: true }],
    [['run', 'publish', 'wi_demo'], {}, '/run/publish', { wi: 'wi_demo' }],
    [['run', 'merge', 'wi_demo', '--heads', `@${join(dir, 'heads.json')}`, '--per-owner', 'm1'], {}, '/run/merge', { wi: 'wi_demo', heads: { app: 'aaaa' }, perOwner: 'm1' }],
    [['run', 'landings'], { PF_BUTLER_PROJECT: 'demo' }, '/run/landings', { project: 'demo' }],
    [['run', 'landings', '--project', 'demo', '--from', 'v1', '--to', 'v2'], {}, '/run/landings', { project: 'demo', from: 'v1', to: 'v2' }],
    [['run', 'known-red', '--project', 'demo'], {}, '/run/known-red', { project: 'demo', action: 'list' }],
    [['run', 'known-red', 'open', '--project', 'demo', '--data', `@${join(dir, 'red.json')}`], {}, '/run/known-red', { project: 'demo', action: 'open', data: { batch: 'b1', source: 'l2', tests: ['unit'], wi: 'wi_demo' } }],
    [['run', 'known-red', 'close', '--project', 'demo', '--data', '{"batch":"b2","state":"fixed","wi":"wi_demo"}'], {}, '/run/known-red', { project: 'demo', action: 'close', data: { batch: 'b2', state: 'fixed', wi: 'wi_demo' } }],
  ] as const) {
    assert.deepEqual(await pf([...argv], env), { code: 0, stdout: '{"status":"ok"}\n', stderr: '' });
    assert.equal(st.seen.at(-1)!.path, path);
    assert.deepEqual(JSON.parse(st.seen.at(-1)!.body), body);
  }
});
