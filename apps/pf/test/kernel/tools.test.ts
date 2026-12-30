import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fakeStation, inSession, runPf } from '../helpers.ts';

const step = { PF_WI_ID: 'w', PF_DAEMON_ID: 's', PF_STEP_TOKEN: 'step-test' };
const butler = { PF_ACTOR: 'butler', PF_BUTLER_PROJECT: 'demo', PF_PROFILE: 'blue', PF_BUTLER_TOKEN: 'butler-test' };

test('run tools carry the actor, project and decision cursor on the station socket', async t => {
  const st = await fakeStation(() => ({ body: '{"seq":4}' }));
  t.after(() => st.close());
  const env = { ...butler, PF_DAEMON_SOCKET: st.socket };
  const r = await runPf(['--json', 'run', 'decide', 'w', '--next', 'b', '--expect', 'a@2', '--why', 'ok', '--evidence', 'e'], env);
  assert.deepEqual(r, { code: 0, stdout: '{"seq":4}\n', stderr: '' });
  const req = st.seen[0]!;
  assert.equal(req.path, '/run/decide');
  assert.equal(req.headers.authorization, 'Bearer butler-test');
  assert.equal(req.headers['x-pf-profile'], undefined);
  assert.deepEqual(JSON.parse(req.body), { wi: 'w', action: 'next', target: 'b', expect: { step: 'a', round: 2 }, why: 'ok', evidence: ['e'] });
  assert.equal((await runPf(['run', 'landings'], env)).code, 0);
  assert.deepEqual(JSON.parse(st.seen[1]!.body), { project: 'demo' });
  assert.equal((await runPf(['--profile', 'blue', 'run', 'show', 'w'], { PF_DAEMON_SOCKET: st.socket })).code, 0);
  assert.equal(st.seen[2]!.headers['x-pf-profile'], 'blue');
  for (const actor of [step, { PF_DAEMON_ID: 's', PF_TASK_ID: 't' }, { PF_ACTOR: 'butler' }] as Record<string, string>[]) {
    const bad = await runPf(['run', 'show', 'w'], { ...actor, PF_DAEMON_SOCKET: st.socket });
    assert.match(bad.stderr, /DAEMON-403/);
  }
  assert.equal(st.seen.length, 3);
});

test('a park sends its options numbered from 1; an option without a park, or an empty one, is refused', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const env = { ...butler, PF_DAEMON_SOCKET: st.socket };
  const decide = (...args: string[]) => runPf(['run', 'decide', 'w', '--expect', 'a@2', '--why', 'ok', ...args], env);
  assert.equal((await decide('--park', '--question', 'Q', '--option', 'A', '--option', 'B')).code, 0);
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { wi: 'w', action: 'park', why: 'ok', expect: { step: 'a', round: 2 }, question: 'Q',
    options: [{ id: '1', label: 'A' }, { id: '2', label: 'B' }] });
  assert.match((await decide('--next', 'review', '--option', 'A')).stderr, /Unexpected --option/);
  assert.match((await decide('--park', '--question', 'Q', '--option', '')).stderr, /Expected --option/);
  assert.equal(st.seen.length, 1);
});

test('a refused completion prints the station lines as they are', async t => {
  const detail = '完成检查没过，缺 1 项\n- 缺 evidence:plan-light：最后一次跑在 3f2a91c，现在是 8c07d5e\n- 有 wrap_report';
  const st = await fakeStation(() => ({ status: 409, body: JSON.stringify({ code: 'DAEMON-409', detail }) }));
  t.after(() => st.close());
  const r = await runPf(['run', 'decide', 'w', '--done', '--expect', 'a@2', '--why', 'ok', '--per-owner', 'reply:q1'], { ...butler, PF_DAEMON_SOCKET: st.socket });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: DAEMON-409: ${detail}\n` });
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { wi: 'w', action: 'done', why: 'ok', expect: { step: 'a', round: 2 }, perOwner: 'reply:q1' });
});

test('step plan and command lease use only the dispatch identity and report the actual exit', async t => {
  const st = await fakeStation(r => ({ body: JSON.parse(r.body).phase === 'begin' ? JSON.stringify({ id: 'e', cwd: dirname(st.socket), path: st.socket + '.log' }) : '{}' }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.socket, PF_TEST_PASSED: 'parent' };
  assert.equal((await runPf(['step', 'plan', '--check-carries'], env)).code, 0);
  const r = await runPf(['step', 'run', '--heavy', '--label', 'test', '--unit', 'x', '--expect', 'fail', '--', process.execPath, '-e',
    'console.log(process.env.PF_TEST_PASSED); console.error(process.argv[1]); process.exitCode = 3', 'a b'], env);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(readFileSync(st.socket + '.log', 'utf8'), 'parent\na b\n');
  assert.deepEqual(st.seen.map(s => s.path), ['/step/plan', '/step/run', '/step/run']);
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { checkCarries: true });
  assert.equal(JSON.parse(st.seen[1]!.body).heavy, true);
  assert.deepEqual(JSON.parse(st.seen[2]!.body), { phase: 'end', id: 'e', exit: 3 });
  for (const s of st.seen) assert.equal(s.headers.authorization, 'Bearer step-test');
});

test('step run waits for its turn within its shell\'s bound and exits 75 when the turn does not come', async t => {
  let answer = '{"id":"1","waiting":"还在等全套门禁"}';
  const st = await fakeStation(() => ({ body: answer }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.socket, BASH_MAX_TIMEOUT_MS: '600000', PF_TOOL_WINDOW_MS: '900000' };
  const mark = st.socket + '.ran';
  const r = await runPf(['step', 'run', '--exclusive', '--', 'touch', mark], env);
  assert.deepEqual(r, { code: 75, stdout: answer + '\n', stderr: 'pf step run: 还在等全套门禁，原样再跑一次这条命令\n' });
  assert.equal(existsSync(mark), false);
  assert.deepEqual(st.seen.map(s => { const { cwd: _cwd, ...body } = JSON.parse(s.body); return body; }),
    [{ phase: 'begin', argv: ['touch', mark], exclusive: true, wait: 300_000 }], 'no end for a command that never began');
  answer = JSON.stringify({ id: '2', cwd: dirname(st.socket), path: st.socket + '.log' });
  assert.equal((await runPf(['step', 'run', '--', process.execPath, '-e', 'process.exit(75)'], { ...step, PF_DAEMON_SOCKET: st.socket })).stderr, '');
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
  assert.match(r.stderr, /: timed out waiting for this host's service\b/);
});

test('mail routes questions to owner and permits a step to send only to its own butler', async t => {
  const st = await fakeStation(r => ({ body: r.path.startsWith('/msg/inbox') ? '[]' : '{"id":"mail"}' }));
  t.after(() => st.close());
  const env = { ...step, PF_DAEMON_SOCKET: st.socket };
  assert.equal((await runPf(['msg', 'send', '--to', 'owner', '--title', 'Go?', '--option', 'Yes', '--option', 'No', '--about-wi', 'w'], { ...butler, PF_DAEMON_SOCKET: st.socket })).code, 0);
  assert.deepEqual(JSON.parse(st.seen[0]!.body), { to: 'owner', text: 'Go?', ref: { wi: 'w' }, options: [{ id: '1', label: 'Yes' }, { id: '2', label: 'No' }] });
  for (const to of ['owner', 'u', 'butler:blue/other']) assert.equal((await runPf(['msg', 'send', '--to', to, '--text', 'x'], env)).code, 1);
  assert.equal((await runPf(['msg', 'send', '--to', 'butler', '--text', 'x'], env)).code, 0);
  assert.deepEqual(st.seen.map(s => s.path), ['/msg/send', '/msg/send']);
  assert.equal(st.seen[1]!.headers.authorization, 'Bearer step-test');
  for (const action of [['inbox', '--unread'], ['ack', '--id', 'mail', '--reply', 'go']]) {
    const r = await runPf(['msg', ...action, '--project', 'demo'], { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' });
    assert.equal(r.code, 0, r.stderr);
  }
  assert.equal(st.seen[2]!.path, '/msg/inbox?project=demo&unread=true');
  assert.deepEqual(JSON.parse(st.seen[3]!.body), { project: 'demo', id: 'mail', reply: 'go' });
});

test('a letter to butler prints who really got it, or the typed address when the station does not say', async t => {
  let body = '{"id":"mail","to":"user:owner@localhost"}';
  const st = await fakeStation(() => ({ body }));
  t.after(() => st.close());
  const send = async () => (await runPf(['msg', 'send', '--to', 'butler', '--text', 'x'], { ...step, PF_DAEMON_SOCKET: st.socket })).stdout;
  assert.equal(await send(), 'sent mail to user:owner@localhost\n');
  body = '{"id":"mail"}';
  assert.equal(await send(), 'sent mail to butler\n');
});

test('host drain and watch use aggregate status; resume and cancel route to the local holder', async t => {
  let idle = false;
  const st = await fakeStation(r => ({ body: r.path.startsWith('/events') ? '[]' : JSON.stringify({ running: 1, idle }) }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const pause = await runPf(['pause', '--host'], env);
  assert.equal(pause.stdout, 'Host paused; a sync, publish or merge is still running.\n');
  idle = true;
  assert.equal((await runPf(['pause', '--host'], env)).stdout, 'Host paused; no sync, publish or merge is running.\n');
  for (const cmd of [['watch', '--host'], ['resume', '--host'], ['resume', 'w'], ['cancel', 'w'], ['watch', '--bus', '--topics', 'host', '--since', 'e:3', '--once']]) {
    const r = await runPf(['--json', ...cmd], env);
    assert.equal(r.code, 0, r.stderr);
  }
  assert.deepEqual(st.seen.map(r => r.path), ['/ops/pause', '/ops/pause', '/status', '/ops/resume', '/jobs/w/resume-paused', '/jobs/w/cancel', '/events?topics=host&since=e%3A3&wait=25s']);
  for (const r of st.seen.slice(0, 4)) assert.equal(r.headers['x-pf-profile'], undefined);
});

test('submit checks acceptance and analysis against the current header before requesting work', async t => {
  const ticket = { id: 'w', project: 'demo', status: 'ready', bundle_name: 'demo', content: '' };
  const st = await fakeStation(r => ({ body: JSON.stringify(r.path === '/status' ? { workflows_dir: dirname(st.socket), custom_workflows_dir: join(dirname(st.socket), 'custom-workflows') } : r.path.startsWith('/aihub/') ? ticket : { accepted: true }) }));
  t.after(() => st.close());
  const factory = dirname(st.socket);
  const dir = join(factory, 'demo');
  mkdirSync(dir);
  const header = (mode: string) => writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: demo\nsummary: test\nacceptance: ${mode}\nsteps: [{id: sync, run: tool:sync}]\n---\n`);
  const submit = () => runPf(['submit', 'w'], { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'default', ...inSession });
  header('required');
  assert.match((await submit()).stderr, /no acceptance section/);
  ticket.content = '## Acceptance\n\n- AC1 yes\n';
  assert.match((await submit()).stderr, /no analysis section/);
  assert.ok(!st.seen.some(r => r.method === 'POST'));
  header('none');
  const result = await submit();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(st.seen.at(-1)!.path, '/jobs/w/claim');
});

test('event watch advances the reset cursor before the next poll and reports station failure', async t => {
  const st = await fakeStation(r => r.path.includes('since=epoch%3A4') ? { status: 503, body: '{"code":"DAEMON-503","detail":"offline"}' } :
    { body: '[{"reset":true,"snapshot":{},"epoch":"epoch","seq":4}]' });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const r = await runPf(['watch', '--bus'], env);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /offline/);
  assert.deepEqual(JSON.parse(r.stdout), { reset: true, snapshot: {}, epoch: 'epoch', seq: 4 });
  assert.equal(st.seen.length, 2);
  assert.equal((await runPf(['watch', '--host'], { ...env, ...step })).code, 1);
  assert.equal(st.seen.length, 2);
});

test('watch --bus reads the event bus; --events needs a number', async t => {
  const events = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, at: '', kind: `k${i + 1}` }));
  const st = await fakeStation(r => ({ body: r.path.startsWith('/events') ? '[{"epoch":"e","seq":4}]' : JSON.stringify({ work_item: '12', events }) }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const bus = await runPf(['watch', '--bus', '--once'], env);
  assert.deepEqual([bus.code, bus.stdout, bus.stderr], [0, '{"epoch":"e","seq":4}\n', '']);
  assert.deepEqual(st.seen.map(r => r.path), ['/events?topics=host&wait=25s']);

  const shown = async (...argv: string[]) => {
    const r = await runPf(['watch', '12', ...argv], env);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.match(/ {2}#\d+/g)?.map(line => Number(line.trim().slice(1)));
  };
  assert.deepEqual(await shown('--events', '5'), [8, 9, 10, 11, 12]);
  assert.deepEqual(await shown('--once'), [5, 6, 7, 8, 9, 10, 11, 12]);

  const asked = st.seen.length;
  for (const argv of [['--events'], ['--events', '--once'], ['12', '--once', '--events']]) {
    const r = await runPf(['watch', ...argv], env);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.stderr, /-events/);
  }
  const lone = await runPf(['watch', '--topics', 'host', '--once'], env);
  assert.deepEqual([lone.code, lone.stderr], [1, 'pf: watch: --topics and --since require --bus\n']);
  const ticket = await runPf(['watch', '12', '--bus', '--once'], env);
  assert.deepEqual([ticket.code, ticket.stderr], [1, 'pf: watch: host and event watch take no work item\n']);
  assert.equal(st.seen.length, asked, 'a refused command asks the station nothing');
});

test('msg inbox prints one line per letter', async t => {
  const body = JSON.stringify([
    { id: 'm1', from: 'owner', to: 'butler', status: 'read', text: 'go\non' },
    { id: 'm2', from: 'session:s', to: 'owner', text: 'done' },
  ]);
  const st = await fakeStation(() => ({ body }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const r = await runPf(['msg', 'inbox', '--project', 'demo'], env);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, 'm1  owner -> butler  [read]  go on\nm2  session:s -> owner  [pending]  done\n', '']);
  assert.equal((await runPf(['--json', 'msg', 'inbox', '--project', 'demo'], env)).stdout, body + '\n');
});
