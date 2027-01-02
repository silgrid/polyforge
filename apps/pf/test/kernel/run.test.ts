import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeLine } from '@polyforge/contract/host';
import { versionJSON } from '../../src/kernel/index.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPf, fakeStation, scratch, takeRequests, type Answer } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

const DEAD = deadSocketPath();
const STEP = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test', PF_DAEMON_SOCKET: DEAD };
const stepRefused = (verb: string) =>
  `pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)`;

test('run: the station socket missing → the DAEMON-410 envelope under --json, exit 1, nothing sent', { timeout: 10_000 }, async () => {
  const r = await runPf(['--json', 'pause', 'wi_x'], { PF_DAEMON_SOCKET: DEAD });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(
    r.stderr,
    envelopeLine({
      code: 'DAEMON-410',
      detail: `the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${DEAD}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it`,
    }),
  );
});

test('run: inside a step every data/management verb, doctor, and --profile are refused before any wire call', { timeout: 10_000 }, async () => {
  for (const argv of [['recall', '--project', 'polyforge', 'x'], ['file', 'create', '--goal', 'g'], ['workflow', 'list'], ['doctor'], ['run', 'show', 'wi_st'], ['fleet', 'live']]) {
    const r = await runPf(argv, STEP);
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: DAEMON-403: ${stepRefused(argv[0]!)}\n` }, argv.join(' '));
  }
  for (const action of ['start', 'stop']) assert.doesNotMatch((await runPf(['agent', action, 'x'], STEP)).stderr, /refused inside a workflow step/);
  assert.match((await runPf(['agent', 'draft', 'x'], STEP)).stderr, /refused inside a workflow step/);
  const j = await runPf(['--json', 'queue'], STEP);
  assert.deepEqual(j, { code: 1, stdout: '', stderr: envelopeLine({ code: 'DAEMON-403', detail: stepRefused('queue') }) });
  const p = await runPf(['--profile', 'alpha', 'version'], STEP);
  assert.deepEqual(p, { code: 1, stdout: '', stderr: 'pf: DAEMON-403: --profile alpha refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records\n' });
  const one = await runPf(['workflow', 'list'], { PF_WI_ID: 'wi_st', PF_DAEMON_ID: '' });
  assert.notEqual(one.stderr.includes('refused inside a workflow step'), true);

  const noToken = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: DEAD };
  for (const argv of [['wrap', 'wi_st'], ['pause', '--host'], ['pause', 'wi_st'], ['msg', 'send', '--to', 'butler', '--text', 'hi'], ['agent', 'start', '--text', 'hi'], ['step', 'note', 'list']]) {
    const r = await runPf(argv, noToken);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, /^pf: DAEMON-403: .*PF_STEP_TOKEN/, argv.join(' '));
  }
});

test('run: a task agent runs its reads only', { timeout: 10_000 }, async () => {
  const env = { PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: DEAD };
  const r = await runPf(['file', 'show', 'wi_x'], env);
  assert.deepEqual(r, {
    code: 1,
    stdout: '',
    stderr: 'pf: DAEMON-403: pf file show wi_x refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`) and watch snapshots (`pf watch <wi> --once`) only (PF_TASK_ID=task_1 is set — unset it if this is not a task)\n',
  });
  for (const argv of [['task', 'list'], ['fleet', 'live'], ['queue', '--readable']]) assert.match((await runPf(argv, env)).stderr, /refused inside a task agent/);
  const v = await runPf(['version'], env);
  assert.deepEqual(v, { code: 0, stdout: 'dev\n', stderr: '' });
});

test('run: a global flag before aihub is refused with the right spelling; its help stays', { timeout: 10_000 }, async () => {
  for (const argv of [['--json', 'aihub', 'migrate', '--check'], ['--json', 'aihub', '--data-dir', '/x'], ['--profile', 'alpha', 'aihub']]) {
    assert.deepEqual(await runPf(argv, {}), {
      code: 1, stdout: '',
      stderr: 'pf: aihub: put `aihub` first — `pf aihub …`, with no global flag before it; nothing was run (see `pf help aihub`)\n',
    }, argv.join(' '));
  }
  const help = await runPf(['help', 'aihub'], {});
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^usage: pf aihub \[--flag value\]/);
  assert.match(help.stdout, /^ {2}-backup-keep int$/m);
});

test('run: the version face (--version, version, --json, arity)', { timeout: 10_000 }, async () => {
  assert.deepEqual(await runPf(['--version'], {}), { code: 0, stdout: 'dev\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', '--version'], {}), { code: 0, stdout: versionJSON() + '\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', 'version'], {}), { code: 0, stdout: '{"version":"dev","capabilities":["cells-v1","config-host-cell-v1"],"contract":{"min":1,"max":1}}\n', stderr: '' });
  assert.deepEqual(await runPf(['version', 'x', 'y'], {}), { code: 1, stdout: '', stderr: 'pf: version: unexpected arguments [x y]\n' });
});

test('--json reads the same before and after the command, and stays with what follows --', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), POLYFORGE_DATA_DIR: join(dir, 'data'), PF_DAEMON_SOCKET: DEAD };
  const now = () => new Date('2026-12-01T00:00:00Z');
  for (const argv of [['doctor'], ['version'], ['fleet', 'live'], ['memory', 'show', 'mem_x'], ['task', 'list'], ['watch', 'wi_x', '--once']]) {
    const before = await runPf(['--json', ...argv], env, { cwd: dir, now });
    assert.doesNotThrow(() => JSON.parse(before.stdout || before.stderr), argv.join(' '));
    assert.deepEqual(await runPf([...argv, '--json'], env, { cwd: dir, now }), before, argv.join(' '));
  }
  const log = join(dir, 'run.log');
  const station = await fakeStation(() => ({ body: JSON.stringify({ id: '1', path: log, cwd: dir }) }));
  t.after(() => station.close());
  const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  const ran = await runPf(['step', 'run', '--', process.execPath, '-e', print, 'x', '--json'],
    { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test', PF_DAEMON_SOCKET: station.socket }, { cwd: dir });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(readFileSync(log, 'utf8'), '["x","--json"]');
});

test('--profile reads the same before and after the command, and stays with what follows --', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'run.log');
  const station = await fakeStation(() => ({ body: JSON.stringify({ id: '1', path: log, cwd: dir }) }));
  t.after(() => station.close());
  const run = async (argv: string[], env = {}) => {
    station.seen.length = 0;
    const { code, stderr } = await runPf(argv, { PF_DAEMON_SOCKET: station.socket, ...env }, { cwd: dir });
    return { code, stderr, sent: station.seen.map(req => [req.path, req.headers['x-pf-profile']]) };
  };
  const before = await run(['--profile', 'hub2', 'resume', 'wi_x']);
  assert.deepEqual(before, { code: 0, stderr: '', sent: [['/jobs/wi_x/resume-paused', 'hub2']] });
  for (const argv of [['--profile=hub2', 'resume', 'wi_x'], ['resume', 'wi_x', '--profile', 'hub2'], ['resume', '--profile=hub2', 'wi_x'], ['resume', '--profile', 'hub2', 'wi_x']]) {
    assert.deepEqual(await run(argv), before, argv.join(' '));
  }
  const bare = await run(['resume', 'wi_x', '--profile']);
  assert.deepEqual([bare.code, bare.sent], [2, []]);
  assert.match(bare.stderr, /^flag needs an argument: -profile\n/);

  const task = { PF_TASK_ID: 'task_1', PF_TASK_TOKEN: 'tok', PF_DAEMON_ID: 'm' };
  const refused = await run(['--profile', 'hub2', 'recall', '--project', 'p', 'q'], task);
  assert.deepEqual([refused.code, refused.sent], [1, []]);
  assert.match(refused.stderr, /--profile hub2 refused inside a workflow step or task/);
  assert.deepEqual(await run(['recall', '--project', 'p', 'q', '--profile', 'hub2'], task), refused);

  const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  const ran = await run(['step', 'run', '--', process.execPath, '-e', print, 'x', '--profile', 'hub2'], { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'pfst_test' });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(readFileSync(log, 'utf8'), '["x","--profile","hub2"]');
});

test('resume requires a single ticket or --host alone', async () => {
  for (const [args, said] of [[[], 'resume: expected exactly one work item id or --host'], [['wi_abc', 'wi_def'], 'resume: expected exactly one work item id or --host'],
    [['--host', 'wi_abc'], 'resume --host: takes no work item']] as const) {
    assert.deepEqual(await runPf(['resume', ...args], {}), { code: 1, stdout: '', stderr: `pf: ${said}\n` });
  }
});

test('a missing or unknown sub-command is told what there is', async () => {
  const run = 'run: expected show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red (see `pf help run`)';
  const file = 'create|edit|comment|show|jira|dep|review|analysis|followup|note';
  const removed = ['release', 'object'].join('-');
  for (const [args, said] of [[['run'], run], [['run', 'bogus'], run], [['run', removed], run],
    [['file'], `file: expected ${file} (see \`pf help file\`)`], [['file', 'bogus'], `file: unknown action "bogus" (expected ${file})`],
    [['file', 'release'], `file: unknown action "release" (expected ${file})`]] as const) {
    assert.deepEqual(await runPf([...args], {}), { code: 1, stdout: '', stderr: `pf: ${said}\n` });
  }
  for (const args of [['file', 'create', '--after-cutoff'], ['file', 'edit', 'wi_1', '--after-cutoff']]) {
    const r = await runPf(args, {});
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.stderr, /flag provided but not defined: -after-cutoff/);
  }
  for (const topic of [[], ['file'], ['file', '--full'], ['run']]) {
    const r = await runPf(['help', ...topic], {});
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.includes(removed), false, topic.join(' '));
    assert.doesNotMatch(r.stdout, /file release|--after-cutoff/);
  }
});

test('task list refuses what it does not know', async () => {
  for (const rest of [['--status', 'x'], ['-json'], ['bogus']]) {
    assert.deepEqual(await runPf(['task', 'list', ...rest], {}), { code: 1, stdout: '', stderr: 'pf: task list: takes no arguments\n' });
  }
});

test('bare invocation, unknown flags, and usage errors print independent command groups and global flags', { timeout: 10_000 }, async () => {
  const bare = await runPf([], {});
  const help = await runPf(['help'], {});
  const bogus = await runPf(['--bogus'], {});
  assert.equal(bare.code, 2);
  assert.equal(bare.stdout, '');
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.equal(bogus.code, 2);
  assert.equal(bogus.stdout, '');
  assert.equal(bare.stderr, help.stdout);
  assert.equal(bogus.stderr, 'flag provided but not defined: -bogus\n' + bare.stderr);
  assert.match(bare.stderr, /^pf — polyforge client CLI\n\nWhat you can do:\n/);

  const headings = [
    "Data-plane verbs (via the daemon to the Cell's aihub):\n",
    'Execution-plane verbs (local daemon UDS face):\n',
    'Workflows:\n',
    'Diagnostics:\n',
    'Process:\n',
    'Topics (pf help <topic>):\n',
    'Global flags (before the command; --json and --profile also after it):\n',
  ];
  const sectionOf = (i: number): string => {
    const start = bare.stderr.indexOf(headings[i]!);
    assert.ok(start >= 0, headings[i]);
    const from = start + headings[i]!.length;
    const end = i + 1 < headings.length ? bare.stderr.indexOf(headings[i + 1]!, from) : bare.stderr.length;
    assert.ok(end > from, headings[i]);
    return bare.stderr.slice(from, end);
  };
  const namesIn = (body: string) => body.trimEnd().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/)[0]!);

  assert.deepEqual(namesIn(sectionOf(0)), ['file', 'queue', 'cancel', 'recall', 'remember', 'memory', 'fleet', 'feedback', 'msg', 'agent']);
  assert.deepEqual(namesIn(sectionOf(1)), ['submit', 'answer', 'pause', 'resume', 'run', 'wrap', 'override', 'ops', 'watch', 'task', 'event', 'step']);
  assert.deepEqual(namesIn(sectionOf(2)), ['workflow']);
  assert.deepEqual(namesIn(sectionOf(3)), ['doctor', 'version']);
  assert.deepEqual(namesIn(sectionOf(4)), ['aihub']);
  assert.deepEqual(namesIn(sectionOf(5)), ['extensions']);

  const flagsBody = sectionOf(6);
  for (const flagLine of [
    '  --json          machine-readable output (server JSON as-is)',
    '  --config PATH   config file (default ~/.config/polyforge/config.toml)',
    '  --socket PATH   daemon unix socket (env PF_DAEMON_SOCKET)',
    '  --user ID       caller identity (env PF_USER_ID)',
    '  --profile NAME  the Cell a Cell-scoped command targets',
    '  --version      print version and exit',
  ]) assert.ok(flagsBody.includes(flagLine), flagLine);

  const cases: readonly [string[], number, string][] = [
    [['no-such-verb'], 2, 'pf: unknown command "no-such-verb" (see `pf help`)\n'],
    [['cancel'], 1, 'pf: cancel: expected exactly one work item id\n'],
    [['cancel', '--no-such-flag', 'x'], 2, 'flag provided but not defined: -no-such-flag\nUsage of pf cancel:\n'],
    [['ops', 'no-such-action'], 1, 'pf: ops: unknown action "no-such-action"\n'],
  ];
  for (const [argv, code, stderr] of cases) {
    assert.deepEqual(await runPf(argv, {}), { code, stdout: '', stderr }, argv.join(' '));
  }
});

test('error responses map 4xx to exit 1, 5xx to exit 2, degrade bare HTTP errors, and re-emit JSON envelopes', { timeout: 30_000 }, async t => {
  let routes: Record<string, Answer> = {};
  const st = await fakeStation((req) => routes[`${req.method} ${req.path}`] ?? { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: `${req.method} ${req.path}` }) });
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket };
  const profiles: Answer = { body: '{"profiles":[],"index":[]}' };

  const matrix: readonly [number, string, number][] = [
    [400, 'CORE-400', 1], [401, 'CORE-401', 1], [403, 'CORE-403', 1], [404, 'CORE-404', 1], [409, 'CORE-409', 1], [413, 'CORE-413', 1],
    [403, 'MEM-403', 1], [404, 'MEM-404', 1], [401, 'AUTH-401', 1], [409, 'GIT-409', 1],
    [400, 'DAEMON-400', 1], [404, 'DAEMON-404', 1], [409, 'DAEMON-409', 1], [409, 'CAP-409', 1],
    [500, 'CORE-500', 2], [503, 'CORE-503', 2], [500, 'MEM-500', 2],
    [500, 'DAEMON-500', 2], [503, 'DAEMON-503', 2], [507, 'DAEMON-507', 2], [511, 'DAEMON-511', 2], [500, 'GIT-500', 2],
  ];
  for (const [status, code, exit] of matrix) {
    routes = { 'GET /profiles': profiles, 'POST /jobs/wi_x/cancel': { status, body: JSON.stringify({ code, detail: 'wire detail' }) } };
    assert.deepEqual(await runPf(['cancel', 'wi_x'], env), { code: exit, stdout: '', stderr: `pf: ${code}: wire detail\n` }, code);
    assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_x/cancel' }], code);
  }

  const bare: readonly [string[], string, string, number, string, number, string][] = [
    [['cancel', 'wi_x'], 'POST', '/jobs/wi_x/cancel', 502, '<html>bad gateway</html>', 2, 'pf: HTTP-502: <html>bad gateway</html>\n'],
    [['cancel', 'wi_x'], 'POST', '/jobs/wi_x/cancel', 504, 'gateway timeout', 2, 'pf: HTTP-504: gateway timeout\n'],
    [['cancel', 'wi_x'], 'POST', '/jobs/wi_x/cancel', 404, 'not found page', 1, 'pf: HTTP-404: not found page\n'],
    [['cancel', 'wi_x'], 'POST', '/jobs/wi_x/cancel', 401, 'unauthorized', 1, 'pf: HTTP-401: unauthorized\n'],
    [['watch', 'wi_x', '--once'], 'GET', '/jobs/wi_x/watch?after=0', 502, 'proxy garbage', 2, 'pf: HTTP-502: proxy garbage\n'],
  ];
  for (const [argv, method, path, status, body, exit, stderr] of bare) {
    routes = { 'GET /profiles': profiles, [`${method} ${path}`]: { status, body } };
    assert.deepEqual(await runPf(argv, env), { code: exit, stdout: '', stderr }, `${argv[0]} ${status}`);
    assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method, path }], `${argv[0]} ${status}`);
  }

  routes = { 'GET /profiles': profiles, 'POST /jobs/wi_x/cancel': { status: 409, body: '{"code":"CORE-409","detail":"already claimed"}' } };
  assert.deepEqual(await runPf(['--json', 'cancel', 'wi_x'], env), {
    code: 1, stdout: '', stderr: '{"code":"CORE-409","detail":"already claimed"}\n',
  });
  assert.deepEqual(takeRequests(st), [{ method: 'GET', path: '/profiles' }, { method: 'POST', path: '/jobs/wi_x/cancel' }]);

  const down = await runPf(['pause', 'wi_x'], { PF_DAEMON_SOCKET: DEAD });
  assert.equal(down.code, 1);
  assert.equal(down.stdout, '');
  assert.match(down.stderr, /^pf: DAEMON-410: .*dial unix /);
});

test('removed owner commands waive and rewind exit 2 as unknown commands', { timeout: 10_000 }, async () => {
  for (const name of ['waive', 'rewind']) {
    assert.deepEqual(await runPf([name, 'wi_x', '--to', 'plan', '--step', 'check', '--reason', 'x'], {}), {
      code: 2, stdout: '', stderr: `pf: unknown command "${name}" (see \`pf help\`)\n`,
    }, name);
  }
});

test('doctor rejects unknown and retired flags with exit 2 and prints usage', { timeout: 10_000 }, async () => {
  for (const flag of ['--bogus', '--prune-git-dirs']) {
    const r = await runPf(['doctor', flag], {});
    assert.equal(r.code, 2, flag);
    assert.equal(r.stdout, '', flag);
    assert.match(r.stderr, new RegExp(`^flag provided but not defined: ${flag.slice(1)}\\nUsage of pf doctor:\\n`), flag);
  }
});

test('task agent routes recall through the task daemon endpoint without reading profiles and refuses remember and queue', { timeout: 15_000 }, async t => {
  const ws = await scratch();
  t.after(ws.cleanup);
  const st = await fakeStation((req) => (req.path.startsWith('/task/memories/search') ? { body: '{"items":[]}' } : { status: 500, body: '{}' }));
  t.after(() => st.close());
  const env = { ...ws.env, PF_TASK_ID: 'task_0123456789abcdef', PF_DAEMON_ID: 'd', PF_DAEMON_SOCKET: st.socket };

  const ok = await runPf(['recall', '--project', 'p', '--any', 'x'], env);
  assert.deepEqual(ok, {
    code: 0,
    stdout: '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n',
    stderr: '',
  });
  assert.deepEqual(st.seen.map((r) => `${r.method} ${r.path}`), ['GET /task/memories/search?limit=20&match=any&project=p&q=x&tags=&type=']);

  st.seen.length = 0;
  for (const argv of [['remember', '--project', 'p'], ['queue']]) {
    assert.deepEqual(await runPf(argv, env), {
      code: 1,
      stdout: '',
      stderr: `pf: DAEMON-403: pf ${argv.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) and watch snapshots (\`pf watch <wi> --once\`) only (PF_TASK_ID=task_0123456789abcdef is set — unset it if this is not a task)\n`,
    }, argv.join(' '));
  }
  assert.deepEqual(st.seen, []);
});

test('task agent refuses task cancel, file create, and submit with zero wire requests', { timeout: 15_000 }, async t => {
  const st = await fakeStation(() => ({ status: 500, body: '{}' }));
  t.after(() => st.close());
  const env = { PF_TASK_ID: 'task_0123456789abcdef', PF_DAEMON_ID: 'm-w72-cli', PF_DAEMON_SOCKET: st.socket };

  for (const argv of [['task', 'cancel', 'task_0123456789abcdef'], ['file', 'create', '--project', 'e2e', '--goal', 'x'], ['submit', 'wi_x']]) {
    assert.deepEqual(await runPf(argv, env), {
      code: 1,
      stdout: '',
      stderr: `pf: DAEMON-403: pf ${argv.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) and watch snapshots (\`pf watch <wi> --once\`) only (PF_TASK_ID=task_0123456789abcdef is set — unset it if this is not a task)\n`,
    }, argv.join(' '));
  }
  assert.deepEqual(st.seen, []);
});
