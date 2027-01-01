import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commands } from '../../src/kernel/command.ts';
import { fakeStation, runPf } from '../helpers.ts';

test('help is one text, on stdout, and asks nobody', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'run.log');
  const st = await fakeStation(() => ({ body: JSON.stringify({ id: '1', path: log, cwd: dir }) }));
  t.after(() => st.close());
  const station = { PF_DAEMON_SOCKET: st.socket }, step = { ...station, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test' };
  const task = { ...station, PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test' };
  const helpOf = async (name: string) => {
    const help = await runPf(['help', name], station);
    assert.deepEqual([help.code, help.stderr], [0, ''], name);
    assert.match(help.stdout, /^usage: pf /);
    return help;
  };
  const own = commands.filter(({ name }) => name !== 'aihub').flatMap(({ name }) => [[name, '--help'], [name, '-h']]);
  const deeper = [['agent', 'self'], ['agent', 'list'], ['msg', 'group', 'leave'], ['task', 'cancel'], ['file', 'dep', 'add'], ['step', 'plan'],
    ['workflow', 'list']].map(words => [...words, '--help']);
  for (const argv of [...own, ...deeper]) {
    const help = await helpOf(argv[0]!);
    for (const env of [station, step, task]) assert.deepEqual(await runPf(argv, env), help, argv.join(' '));
  }
  assert.deepEqual(await runPf(['agent', 'list', '--all', '--help'], station), await helpOf('agent'));
  assert.match((await helpOf('submit')).stdout, /\n {2}-approve\n/);
  for (const argv of [['--help'], ['-h'], ['help', '--help']]) assert.deepEqual(await runPf(argv, station), await runPf(['help'], station), argv.join(' '));
  assert.deepEqual(st.seen, []);

  await runPf(['msg', 'reply', 'm1', '--text', '--help'], station);
  assert.deepEqual(st.seen.map(({ method, path, body }) => [method, path, JSON.parse(body)]), [['POST', '/msg/local/reply', { id: 'm1', text: '--help' }]]);
  const ran = await runPf(['step', 'run', '--', process.execPath, '-e', 'process.stdout.write(process.argv[1])', '--', '--help'], step, { cwd: dir });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(readFileSync(log, 'utf8'), '--help');
  const wrong = await runPf(['submit', '--bogus', '--help'], station);
  assert.deepEqual([wrong.code, wrong.stdout], [2, '']);
  assert.match(wrong.stderr, /^flag provided but not defined: -bogus\n/);
});

test('workflow listing says why it has no lanes when the station cannot supply the lane directories', async t => {
  let status = '{}';
  const st = await fakeStation(() => ({ body: status }));
  t.after(() => st.close());
  for (const [reachable, body] of [[true, '{}'], [true, '{"workflows_dir":"/lanes"}'], [false, '']] as const) {
    status = body;
    const env = { PF_DAEMON_SOCKET: reachable ? st.socket : join(dirname(st.socket), 'offline.sock'), PF_PROFILE: 'default' };
    const r = await runPf(['workflow'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const { reason, ...listing } = JSON.parse(r.stdout);
    assert.deepEqual(listing, { format: 1, lanes: [], daemon_reachable: reachable });
    assert.match(reason, reachable ? /no workflows dir/ : /not reachable/);
    const show = await runPf(['workflow', 'show', 'demo'], env);
    assert.equal(show.code, 1);
    assert.match(show.stderr, /no lane set — .*start the station/);
  }
});

test('workflow show rejects invalid directories and arguments before resolving any lane set', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const reject = async (args: string[], reason: string) => {
    const r = await runPf(['workflow', 'show', ...args], { PF_DAEMON_SOCKET: st.socket }, { cwd: dirname(st.socket) });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: workflow show: ${reason}\n` });
    assert.deepEqual(st.seen, []);
  };
  for (const lane of ['./missing', '.missing', st.socket]) await reject([lane], `${lane} is not a lane directory`);
  for (const args of [[], ['a', 'b']]) await reject(args, `name one lane (a lane name or a lane directory), got ${args.length} argument(s)`);
});
