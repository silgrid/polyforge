import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../helpers.ts';
import { pf, startBench } from './bench.ts';

test('trial runs a lane directory with no host running: exit 0 when every path passes, 1 naming the step it stopped at', async t => {
  const b = await startBench();
  await b.close();
  t.after(() => rmSync(b.dir, { recursive: true, force: true }));
  const env = { PF_DAEMON_SOCKET: join(b.dir, 'gone.sock') };
  const dir = join(repoRoot, 'workflows', 'release');
  const ok = await pf(b, ['workflows', 'trial', dir], { env });
  assert.deepEqual([ok.code, ok.stderr], [0, '']);
  const [normal, rework, failed, empty, unchecked, rest] = ok.stdout.split('\n');
  assert.deepEqual([normal, rework, failed, empty, rest], [
    '通过    正常          release → verify → deploy',
    '不适用  返工          （这条工作流没有返工，失败就停票问人）',
    '通过    有一步失败    release → verify → ask',
    '通过    没东西可做    ask',
    '',
  ]);
  assert.match(unchecked!, /^没有查：说明文字、同步冲突、/);

  const own = join(b.dir, 'release');
  cpSync(dir, own, { recursive: true });
  writeFileSync(join(own, 'trial.yaml'), readFileSync(join(own, 'trial.yaml'), 'utf8').replace('normal: [release, verify, deploy]', 'normal: [release, deploy]'));
  const bad = await pf(b, ['workflows', 'trial', '.'], { env, cwd: own });
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /^没通过  正常          停在 deploy\n        真票的检查：缺 evidence:release-verify：/);
  assert.match(bad.stderr, /试跑没通过/);
  const json = await pf(b, ['--json', 'workflows', 'trial', own], { env });
  const report = JSON.parse(json.stdout);
  assert.deepEqual([json.code, report.ok, report.paths[0].at], [1, false, 'deploy']);

  rmSync(join(own, 'trial.yaml'));
  const none = await pf(b, ['workflows', 'trial', own], { env });
  assert.deepEqual([none.code, none.stdout, none.stderr], [1, '', 'pf: workflows trial: 还没有试跑数据：在工作流目录里写 trial.yaml\n']);
});

test('trial takes the name of a lane of the running host', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const dir = join(b.custom, 'mine');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: mine\nsummary: mine\nsteps: [{id: a, run: session, brief: a.md}, {id: b, run: session, brief: a.md}]\n---\n');
  writeFileSync(join(dir, 'a.md'), 'a');
  writeFileSync(join(dir, 'trial.yaml'), 'normal: [a]\nrework: 不返工\nfailed: [{a: {status: fail}}, ask]\nempty: [a]\n');
  const r = await pf(b, ['workflows', 'trial', 'mine']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /\n试跑另查的：没有一条路走到 b\n没有查：/);
  assert.match((await pf(b, ['workflows', 'trial'])).stderr, /workflows trial: name one lane/);
});
