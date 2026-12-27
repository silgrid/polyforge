import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, runPf } from '../helpers.ts';

test('ops envs uses the selected connection, while host status stays aggregate and preserves the raw JSON', async t => {
  const status = '{"jobs":[],"cells":[],"machine_id":"test"}';
  const st = await fakeStation(r => ({ body: r.path === '/status' ? status : '{"project":"demo","envs":[]}' }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const list = await runPf(['ops', 'envs', '--project', 'demo'], env);
  assert.deepEqual(list, { code: 0, stdout: 'no environment declared in demo\n', stderr: '' });
  const json = await runPf(['--json', 'watch', '--host'], env);
  assert.deepEqual(json, { code: 0, stdout: status + '\n', stderr: '' });
  const human = await runPf(['watch', '--host'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^daemon: test /);
  assert.deepEqual(st.seen.map(r => [r.path, r.headers['x-pf-profile']]), [
    ['/ops/envs?project=demo', 'blue'], ['/status', undefined], ['/status', undefined],
  ]);
});

test('override reads effective params by step with sources, retaining models and override attribution', async t => {
  const ticket = { work_item: 'wi', posture: 'running' };
  const declared = [{ name: 'a', value: '', source: 'lane' }, { name: 'b', value: 'two', source: 'step override' }];
  const build = { id: 'build', effective: ['pi:test'], source: 'project', params: [{ name: 'b', value: 'two', by: 'op' }] };
  const st = await fakeStation(r => ({ body: JSON.stringify(r.path === '/profiles' ? { profiles: [], index: [] } : {
    ...ticket, steps: r.path.endsWith('/params') ? [{ id: 'sync', params: [] }, { id: 'build', params: declared }] : [build, { id: 'sync' }],
  }) }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const json = await runPf(['--json', 'override', 'wi'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { ...ticket, steps: [{ ...build, params: [declared[0], { ...declared[1], by: 'op' }] }, { id: 'sync', params: [] }] });
  const text = await runPf(['override', 'wi'], env);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /param b="two" \(by op\)/);
  assert.match(text.stdout, /next dispatch: pi:test \(project\)\n +param a="" \(lane\)\n +param b="two" \(step override\)\nstep sync/);
  const reads = ['GET /profiles', 'GET /jobs/wi/overrides', 'GET /jobs/wi/params'];
  assert.deepEqual(st.seen.map(r => `${r.method} ${r.path}`), [...reads, ...reads]);
});

test('override propagates a params refusal without printing partial results', async t => {
  const st = await fakeStation(r => r.path.endsWith('/params') ? { status: 409, body: '{"code":"DAEMON-409","detail":"not available"}' } : { body: '{}' });
  t.after(() => st.close());
  const r = await runPf(['override', 'wi'], { PF_DAEMON_SOCKET: st.socket });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /DAEMON-409.*not available/);
  assert.equal(r.stdout, '');
});
