import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fakeStation, runPf } from '../verbs-step/station.ts';

const step = { PF_WI_ID: 'w', PF_DAEMON_ID: 's', PF_STEP_TOKEN: 'step-test' };
const butler = { PF_ACTOR: 'butler', PF_BUTLER_PROJECT: 'demo', PF_PROFILE: 'blue', PF_BUTLER_TOKEN: 'butler-test' };

test('run tools carry the actor, project and decision cursor on the station socket', async t => {
  const st = await fakeStation(() => ({ body: '{"seq":4}' }));
  t.after(() => st.close());
  const env = { ...butler, PF_DAEMON_SOCKET: st.sock };
  const r = await runPf(['--json', 'run', 'decide', 'w', '--next', 'b', '--expect', 'a@2', '--why', 'ok', '--evidence', 'e'], env);
  assert.deepEqual(r, { code: 0, stdout: '{"seq":4}\n', stderr: '' });
  const req = st.seen[0]!;
  assert.equal(req.url, '/run/decide');
  assert.equal(req.headers.authorization, 'Bearer butler-test');
  assert.equal(req.headers['x-pf-profile'], undefined);
  assert.deepEqual(JSON.parse(req.body), { wi: 'w', action: 'next', target: 'b', expect: { step: 'a', round: 2 }, why: 'ok', evidence: ['e'] });
  assert.equal((await runPf(['run', 'landings'], env)).code, 0);
  assert.deepEqual(JSON.parse(st.seen[1]!.body), { project: 'demo' });
  assert.equal((await runPf(['--profile', 'blue', 'run', 'show', 'w'], { PF_DAEMON_SOCKET: st.sock })).code, 0);
  assert.equal(st.seen[2]!.headers['x-pf-profile'], 'blue');
  for (const actor of [step, { PF_DAEMON_ID: 's', PF_TASK_ID: 't' }, { PF_ACTOR: 'butler' }] as Record<string, string>[]) {
    const bad = await runPf(['run', 'show', 'w'], { ...actor, PF_DAEMON_SOCKET: st.sock });
    assert.match(bad.stderr, /DAEMON-403/);
  }
  assert.equal(st.seen.length, 3);
});

test('a refused completion prints the station lines as they are', async t => {
  const detail = '完成检查没过，缺 1 项\n- 缺 evidence:plan-light：最后一次跑在 3f2a91c，现在是 8c07d5e\n- 有 wrap_report';
  const st = await fakeStation(() => ({ status: 409, body: JSON.stringify({ code: 'DAEMON-409', detail }) }));
  t.after(() => st.close());
  const r = await runPf(['run', 'decide', 'w', '--done', '--expect', 'a@2', '--why', 'ok', '--per-owner', 'reply:q1'], { ...butler, PF_DAEMON_SOCKET: st.sock });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: DAEMON-409: ${detail}\n` });
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { wi: 'w', action: 'done', why: 'ok', expect: { step: 'a', round: 2 }, perOwner: 'reply:q1' });
});

test('step plan and command lease use only the dispatch identity and report the actual exit', async t => {
  const st = await fakeStation(r => ({ body: JSON.parse(r.body).phase === 'begin' ? JSON.stringify({ id: 'e', cwd: dirname(st.sock), path: st.sock + '.log' }) : '{}' }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.sock };
  assert.equal((await runPf(['step', 'plan', '--check-carries'], env)).code, 0);
  const r = await runPf(['step', 'run', '--heavy', '--', process.execPath, '-e', 'console.log(123);process.exit(3)'], env);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(readFileSync(st.sock + '.log', 'utf8'), '123\n');
  assert.deepEqual(st.seen.map(s => s.url), ['/step/plan', '/step/run', '/step/run']);
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { checkCarries: true });
  assert.equal(JSON.parse(st.seen[1]!.body).heavy, true);
  assert.deepEqual(JSON.parse(st.seen[2]!.body), { phase: 'end', id: 'e', exit: 3 });
  for (const s of st.seen) assert.equal(s.headers.authorization, 'Bearer step-test');
});

test('step run waits for its turn within its shell\'s bound and exits 75 when the turn does not come', async t => {
  let answer = '{"id":"1","waiting":"还在等全套门禁"}';
  const st = await fakeStation(() => ({ body: answer }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.sock, BASH_MAX_TIMEOUT_MS: '600000', PF_TOOL_WINDOW_MS: '900000' };
  const mark = st.sock + '.ran';
  const r = await runPf(['step', 'run', '--exclusive', '--', 'touch', mark], env);
  assert.deepEqual(r, { code: 75, stdout: answer + '\n', stderr: 'pf step run: 还在等全套门禁，原样再跑一次这条命令\n' });
  assert.equal(existsSync(mark), false);
  assert.deepEqual(st.seen.map(s => { const { cwd: _cwd, ...body } = JSON.parse(s.body); return body; }),
    [{ phase: 'begin', argv: ['touch', mark], exclusive: true, wait: 300_000 }], 'no end for a command that never began');
  answer = JSON.stringify({ id: '2', cwd: dirname(st.sock), path: st.sock + '.log' });
  assert.equal((await runPf(['step', 'run', '--', process.execPath, '-e', 'process.exit(75)'], { ...step, PF_DAEMON_SOCKET: st.sock })).stderr, '');
  assert.equal(JSON.parse(st.seen[1]!.body).wait, 1_800_000);
});

test('the begin of a step run lasts as long as its shell allows, not the default request timeout', async t => {
  const { createServer } = await import('node:net');
  const dir = mkdtempSync(join(tmpdir(), 'pf-begin-'));
  const server = createServer(socket => { socket.on('error', () => {}); });
  await new Promise<void>(resolve => server.listen(join(dir, 's.sock'), resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true }); });
  const r = await runPf(['step', 'run', '--', 'true'], { ...step, PF_DAEMON_SOCKET: join(dir, 's.sock'), BASH_MAX_TIMEOUT_MS: '400' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /deadline exceeded/);
});

test('mail routes questions to owner and permits a step to send only to its own butler', async t => {
  const st = await fakeStation(() => ({ body: '{"id":"mail"}' }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.sock };
  assert.equal((await runPf(['msg', 'send', '--to', 'owner', '--title', 'Go?', '--option', 'Yes', '--option', 'No', '--about-wi', 'w'], { ...butler, PF_DAEMON_SOCKET: st.sock })).code, 0);
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { to: 'owner', text: 'Go?', ref: { wi: 'w' }, options: [{ id: '1', label: 'Yes' }, { id: '2', label: 'No' }] });
  for (const to of ['owner', 'u', 'butler:blue/other']) assert.equal((await runPf(['msg', 'send', '--to', to, '--text', 'x'], env)).code, 1);
  assert.equal((await runPf(['msg', 'send', '--to', 'butler', '--text', 'x'], env)).code, 0);
  assert.deepEqual(st.seen.map(s => s.url), ['/msg/send', '/msg/send']);
  assert.equal(st.seen[1]!.headers.authorization, 'Bearer step-test');
  for (const action of [['inbox', '--unread'], ['ack', '--id', 'mail', '--reply', 'go']]) {
    const r = await runPf(['msg', ...action, '--project', 'demo'], { PF_DAEMON_SOCKET: st.sock, PF_PROFILE: 'blue' });
    assert.equal(r.code, 0, r.stderr);
  }
  assert.equal(st.seen[2]!.url, '/msg/inbox?project=demo&unread=true');
  assert.deepEqual(JSON.parse(st.seen[3]!.body), { project: 'demo', id: 'mail', reply: 'go' });
});

test('a letter to butler prints who really got it, or the typed address when the station does not say', async t => {
  let body = '{"id":"mail","to":"user:owner@localhost"}';
  const st = await fakeStation(() => ({ body }));
  t.after(() => st.close());
  const send = async () => (await runPf(['msg', 'send', '--to', 'butler', '--text', 'x'], { ...step, PF_DAEMON_SOCKET: st.sock })).stdout;
  assert.equal(await send(), 'sent mail to user:owner@localhost\n');
  body = '{"id":"mail"}';
  assert.equal(await send(), 'sent mail to butler\n');
});

test('host drain and watch use aggregate status; resume and cancel route to the local holder', async t => {
  const st = await fakeStation(r => ({ body: r.url.startsWith('/events') ? '[]' : '{"running":1,"idle":false}' }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock, PF_PROFILE: 'blue' };
  const pause = await runPf(['pause', '--host'], env);
  assert.match(pause.stdout, /still draining/);
  for (const cmd of [['watch', '--host'], ['resume', '--host'], ['resume', 'w'], ['cancel', 'w'], ['watch', '--events', '--topics', 'host', '--since', 'e:3', '--once']]) {
    const r = await runPf(['--json', ...cmd], env);
    assert.equal(r.code, 0, r.stderr);
  }
  assert.deepEqual(st.seen.map(r => r.url), ['/ops/pause', '/status', '/ops/resume', '/jobs/w/resume-paused', '/jobs/w/cancel', '/events?topics=host&since=e%3A3&wait=25s']);
  for (const r of st.seen.slice(0, 3)) assert.equal(r.headers['x-pf-profile'], undefined);
});

test('submit checks acceptance and analysis against the current header before requesting work', async t => {
  const ticket = { id: 'w', project: 'demo', status: 'ready', bundle_name: 'demo', content: '' };
  const st = await fakeStation(r => ({ body: JSON.stringify(r.url === '/status' ? { workflows_dir: dirname(st.sock), custom_workflows_dir: join(dirname(st.sock), 'custom-workflows') } : r.url.startsWith('/aihub/') ? ticket : { accepted: true }) }));
  t.after(() => st.close());
  const factory = dirname(st.sock);
  const dir = join(factory, 'demo');
  mkdirSync(dir);
  const header = (mode: string) => writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: demo\nsummary: test\nacceptance: ${mode}\nsteps: [{id: sync, run: tool:sync}]\n---\n`);
  const submit = () => runPf(['submit', 'w'], { PF_DAEMON_SOCKET: st.sock, PF_PROFILE: 'default' });
  header('required');
  assert.match((await submit()).stderr, /no acceptance section/);
  ticket.content = '## Acceptance\n\n- AC1 yes\n';
  assert.match((await submit()).stderr, /no analysis section/);
  assert.ok(!st.seen.some(r => r.method === 'POST'));
  header('none');
  const result = await submit();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(st.seen.at(-1)!.url, '/jobs/w/claim');
});

test('event watch advances the reset cursor before the next poll and reports station failure', async t => {
  const st = await fakeStation(r => r.url.includes('since=epoch%3A4') ? { status: 503, body: '{"code":"DAEMON-503","detail":"offline"}' } :
    { body: '[{"reset":true,"snapshot":{},"epoch":"epoch","seq":4}]' });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock };
  const r = await runPf(['watch', '--events'], env);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /offline/);
  assert.deepEqual(JSON.parse(r.stdout), { reset: true, snapshot: {}, epoch: 'epoch', seq: 4 });
  assert.equal(st.seen.length, 2);
  assert.equal((await runPf(['watch', '--host'], { ...env, ...step })).code, 1);
  assert.equal(st.seen.length, 2);
});

test('format validation reports a missing brief and accepts it after repair', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const dir = join(dirname(st.sock), 'demo');
  mkdirSync(dir);
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: demo\nsummary: test\nsteps: [{ id: a, run: session, brief: a.md }]\n---\n');
  const validate = () => runPf(['--json', 'workflows', 'validate', dir], { PF_DAEMON_SOCKET: st.sock });
  const bad = await validate();
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /a.md/);
  writeFileSync(join(dir, 'a.md'), 'ok');
  assert.equal((await validate()).code, 0);
});
