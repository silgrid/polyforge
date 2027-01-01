import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pf, startBench } from './bench.ts';

function writeSampleLane(dir: string) {
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), [
    '---',
    'format: 1',
    'lane: ship',
    'summary: sample shipping lane',
    'acceptance: none',
    'done: [{evidence: cut}, {evidence: verify}]',
    'steps:',
    '  - {id: cut, run: session, brief: steps/cut.md, hub: {verbs: [get]}, owes: [{evidence: cut}]}',
    '  - {id: verify, run: session, brief: steps/verify.md, owes: [{evidence: verify}]}',
    '  - {id: deploy, run: session, brief: steps/deploy.md}',
    '---',
    '# ship',
    '',
  ].join('\n'));
  for (const step of ['cut', 'verify', 'deploy']) writeFileSync(join(dir, 'steps', `${step}.md`), `run ${step}\n`);
  writeFileSync(join(dir, 'trial.yaml'), [
    'normal: [cut, verify, deploy]',
    'rework: 这条工作流没有返工，失败就停票问人',
    'failed: [cut, {verify: {status: fail}}, ask]',
    'empty: [ask]',
    '',
  ].join('\n'));
}

test('trial runs a lane directory with no host running: exit 0 when every path passes, 1 naming the step it stopped at', async t => {
  const b = await startBench();
  await b.close();
  t.after(() => rmSync(b.dir, { recursive: true, force: true }));
  const env = { PF_DAEMON_SOCKET: join(b.dir, 'gone.sock') };
  const dir = join(b.dir, 'src', 'ship');
  writeSampleLane(dir);
  const ok = await pf(b, ['workflow', 'trial', dir], { env });
  assert.deepEqual([ok.code, ok.stderr], [0, '']);
  const [normal, rework, failed, empty, unchecked, rest] = ok.stdout.split('\n');
  assert.deepEqual([normal, rework, failed, empty, rest], [
    '通过    正常          cut → verify → deploy',
    '不适用  返工          （这条工作流没有返工，失败就停票问人）',
    '通过    有一步失败    cut → verify → ask',
    '通过    没东西可做    ask',
    '',
  ]);
  assert.match(unchecked!, /^没有查：说明文字、同步冲突、/);

  const own = join(b.dir, 'ship');
  cpSync(dir, own, { recursive: true });
  writeFileSync(join(own, 'trial.yaml'), readFileSync(join(own, 'trial.yaml'), 'utf8').replace('normal: [cut, verify, deploy]', 'normal: [cut, deploy]'));
  const bad = await pf(b, ['workflow', 'trial', '.'], { env, cwd: own });
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /^没通过  正常          停在 deploy\n        真工单的检查：缺 evidence:verify：/);
  assert.match(bad.stderr, /试跑没通过/);
  const json = await pf(b, ['--json', 'workflow', 'trial', own], { env });
  const report = JSON.parse(json.stdout);
  assert.deepEqual([json.code, report.ok, report.paths[0].at], [1, false, 'deploy']);

  rmSync(join(own, 'trial.yaml'));
  const none = await pf(b, ['workflow', 'trial', own], { env });
  assert.deepEqual([none.code, none.stdout, none.stderr], [1, '', 'pf: workflow trial: 还没有试跑数据：在工作流目录里写 trial.yaml\n']);
});

test('trial takes the name of a lane of the running host and uses non-ticket wording when no ticket is needed', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const dir = join(b.custom, 'mine');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: mine\nsummary: mine\ndone: [{file: artifacts/out.md}]\nsteps: [{id: a, run: session, brief: a.md}, {id: b, run: session, brief: a.md, owes: [{file: artifacts/out.md}]}]\n---\n');
  writeFileSync(join(dir, 'a.md'), 'a');
  writeFileSync(join(dir, 'trial.yaml'), 'normal: [a]\nrework: 不退回\nfailed: [{a: {status: fail}}, ask]\nempty: [a]\n');
  const r = await pf(b, ['workflow', 'trial', 'mine']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /不适用  退回重写      （不退回）/);
  assert.match(r.stdout, /        正式运行的检查：缺 file:artifacts\/out\.md：没有这个文件/);
  assert.match(r.stdout, /\n试跑另查的：没有一条路走到 b\n没有查：说明文字、排队、项目里跳过的步骤、权限、时限\n$/);
  assert.doesNotMatch(r.stdout, /工单|返工|合并|PR|同步冲突/);
  assert.match((await pf(b, ['workflow', 'trial'])).stderr, /workflow trial: name one lane/);
});
