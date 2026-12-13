import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, runPf } from '../verbs-step/station.ts';

test('retired commands refuse locally and are absent from help', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock };
  for (const name of ['params', 'config', 'init', 'cell', 'users', 'api-keys', 'machines', 'projects', 'backup', 'whoami']) {
    for (const argv of [[name], ['help', name]]) {
      const r = await runPf(argv, env);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.stderr + r.stdout, new RegExp(`unknown command "${name}"`));
    }
  }
  for (const [verb, ...subs] of [['ops', 'status', 'pull', 'max'], ['step', 'lock-check', 'heavy']] as const) {
    const help = await runPf(['help', verb], env);
    assert.equal(help.code, 0);
    for (const sub of subs) {
      assert.doesNotMatch(help.stdout + help.stderr, new RegExp(`pf ${verb} ${sub}\\b`));
      const r = await runPf([verb, sub], verb === 'step' ? { ...env, PF_WI_ID: 'wi', PF_DAEMON_ID: 'station' } : env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /unknown (action|subcommand)/);
    }
  }
  assert.deepEqual(st.seen, []);
});

test('ops envs uses the selected connection, while host status stays aggregate and preserves the raw JSON', async t => {
  const status = '{"jobs":[],"cells":[],"machine_id":"test"}';
  const st = await fakeStation(r => ({ body: r.url === '/status' ? status : '{"project":"demo","envs":[]}' }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock, PF_PROFILE: 'blue' };
  const list = await runPf(['ops', 'envs', '--project', 'demo'], env);
  assert.deepEqual(list, { code: 0, stdout: 'no environment declared in demo\n', stderr: '' });
  const json = await runPf(['--json', 'watch', '--host'], env);
  assert.deepEqual(json, { code: 0, stdout: status + '\n', stderr: '' });
  const human = await runPf(['watch', '--host'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^daemon: test /);
  assert.deepEqual(st.seen.map(r => [r.url, r.headers['x-pf-profile']]), [
    ['/ops/envs?project=demo', 'blue'], ['/status', undefined], ['/status', undefined],
  ]);
});

test('override reads effective params by step with sources, retaining models and override attribution', async t => {
  const ticket = { work_item: 'wi', posture: 'running' };
  const declared = [{ name: 'a', value: '', source: 'lane' }, { name: 'b', value: 'two', source: 'step override' }];
  const build = { id: 'build', effective: ['pi:test'], source: 'project', params: [{ name: 'b', value: 'two', by: 'op' }] };
  const st = await fakeStation(r => ({ body: JSON.stringify(r.url === '/profiles' ? { profiles: [], index: [] } : {
    ...ticket, steps: r.url.endsWith('/params') ? [{ id: 'sync', params: [] }, { id: 'build', params: declared }] : [build, { id: 'sync' }],
  }) }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock };
  const json = await runPf(['--json', 'override', 'wi'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { ...ticket, steps: [{ ...build, params: [declared[0], { ...declared[1], by: 'op' }] }, { id: 'sync', params: [] }] });
  const text = await runPf(['override', 'wi'], env);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /param b="two" \(by op\)/);
  assert.match(text.stdout, /next dispatch: pi:test \(project\)\n +param a="" \(lane\)\n +param b="two" \(step override\)\nstep sync/);
  const reads = ['GET /profiles', 'GET /jobs/wi/overrides', 'GET /jobs/wi/params'];
  assert.deepEqual(st.seen.map(r => `${r.method} ${r.url}`), [...reads, ...reads]);
});

test('override propagates a params refusal without printing partial results', async t => {
  const st = await fakeStation(r => r.url.endsWith('/params') ? { status: 409, body: '{"code":"DAEMON-409","detail":"not available"}' } : { body: '{}' });
  t.after(() => st.close());
  const r = await runPf(['override', 'wi'], { PF_DAEMON_SOCKET: st.sock });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /DAEMON-409.*not available/);
  assert.equal(r.stdout, '');
});
