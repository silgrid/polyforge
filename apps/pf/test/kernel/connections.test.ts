import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { configFile } from '@polyforge/settings';
import { cannedWI, fakeStation, runPf, type Answer, type Seen } from '../helpers.ts';

async function configured(socket: string) {
  const root = dirname(socket);
  const path = join(root, 'config.toml');
  const file = configFile(path);
  await file.update('host', { socket }, file.read('host'));
  for (const hub of ['default', 'blue']) {
    const key = { hub };
    await file.update(key, { server: `https://${hub}.invalid`, user_id: `user-${hub}`, api_key: 'test-only' }, file.read(key));
  }
  const ws = { workspace: root };
  await file.update(ws, { name: 'demo', project: { app: { hub: 'blue' }, other: { hub: 'default' } } }, file.read(ws));
  return { path, file, ws };
}

test('one config routes the index and the selected project to the same socket and attributes origin to its hub user', async t => {
  const st = await fakeStation(req => ({ body: req.path === '/profiles' ? JSON.stringify({ index: [
    { profile: 'default', workspace: dirname(st.socket), projects: ['other'] },
    { profile: 'blue', workspace: dirname(st.socket), projects: ['app'] },
  ] }) : '{}' }));
  t.after(() => st.close());
  const { path } = await configured(st.socket);
  const r = await runPf(['--config', path, 'resume', 'app#1'], {}, { cwd: dirname(st.socket) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(st.seen.length, 2);
  assert.equal(st.seen[0]!.path, '/profiles');
  assert.equal(st.seen[0]!.headers['x-pf-profile'], undefined);
  const sent = st.seen[1]!;
  assert.equal(sent.headers['x-pf-profile'], 'blue');
  assert.equal(sent.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(sent.body), { origin: { owner: 'user-blue' } });
  assert.ok(!JSON.stringify([st.seen, r]).includes('test-only'));
});

test('project errors from the station reach the CLI while a broken hub mapping refuses before dispatch', async t => {
  const st = await fakeStation(() => ({ status: 414, body: '{"code":"DAEMON-414","detail":"bad project policy"}' }));
  t.after(() => st.close());
  const { path, file } = await configured(st.socket);
  const original = readFileSync(path, 'utf8');
  const invoke = () => runPf(['--json', '--config', path, '--profile', 'blue', 'resume', 'app#1'], {});
  const policy = await invoke();
  assert.equal(policy.code, 1);
  assert.deepEqual(JSON.parse(policy.stderr), { code: 'DAEMON-414', detail: 'bad project policy' });
  assert.equal(st.seen[0]!.headers['x-pf-profile'], 'blue');
  writeFileSync(path, original.replace(/hub\s*=\s*"blue"/, 'hub = "missing"'));
  assert.throws(() => file.read(), /unknown hub/);
  const mapping = await invoke();
  assert.equal(mapping.code, 1);
  assert.match(mapping.stderr, /unknown hub/);
  assert.equal(st.seen.length, 1);
});

test('explicit socket, hub and nominal user override their environment and configured values', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const { path, file } = await configured(st.socket);
  await file.update('host', { socket: st.socket + '.unused' }, file.read('host'));
  const base = ['--config', path];
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue', PF_USER_ID: 'env-user' };
  const a = await runPf([...base, 'resume', 'wi_1'], env);
  const b = await runPf([...base, '--profile', 'default', '--user', 'flag-user', '--socket', st.socket, 'resume', 'wi_1'],
    { ...env, PF_DAEMON_SOCKET: st.socket + '.unused' });
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(st.seen.map(req => [req.headers['x-pf-profile'], JSON.parse(req.body).origin.owner]),
    [['blue', 'env-user'], ['default', 'flag-user']]);
});

test('placement is scoped to the selected hub; missing connections and connection overrides send no requests', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const { path } = await configured(st.socket);
  const invoke = (flags: string[], env = {}) => runPf(['--config', path, ...flags, 'file', 'create', '--project', 'other', '--goal', 'demo'], env);
  assert.match((await invoke(['--profile', 'blue'])).stderr, /在本机绑了：app/);
  assert.match((await invoke(['--profile', 'absent'])).stderr, /DAEMON-404: .*absent/);
  for (const name of ['server', 'api-key']) {
    const r = await invoke([`--${name}`, 'unused']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /refused: .*nothing was sent/);
    assert.doesNotMatch(r.stderr, /unused/);
  }
  const inherited = await invoke([], { PF_SERVER: 'unused', PF_API_KEY: 'unused' });
  assert.match(inherited.stderr, /PF_SERVER, PF_API_KEY refused/);
  assert.doesNotMatch(inherited.stderr, /unused/);
  assert.deepEqual(st.seen, []);
});

test('a routed verb is refused while the index is down; the lane list needs no index', async t => {
  const st = await fakeStation(() => ({ status: 503, body: '{"code":"DAEMON-503","detail":"offline"}' }));
  t.after(() => st.close());
  const { path, ws } = await configured(st.socket);
  const invoke = (...args: string[]) => runPf(['--json', '--config', path, ...args], {}, { cwd: ws.workspace });
  const routed = await invoke('resume', 'app#1');
  assert.equal(routed.code, 1);
  assert.equal(JSON.parse(routed.stderr).code, 'DAEMON-410');
  assert.deepEqual(st.seen.map(req => req.path), ['/profiles']);
  const list = await invoke('workflows', 'list');
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(st.seen.map(req => req.path), ['/profiles', '/status']);
});

type Bound = { name: string; projects: Record<string, string>; disabled?: true };

async function host(t: TestContext, workspaces: Bound[], answer: (req: Seen) => unknown = () => ({ items: [], id: 'wi_1', slug: 'web-3', status: 'ready', project: 'web' })) {
  const index: { profile: string; workspace: string; projects: string[] }[] = [];
  const st = await fakeStation(req => ({ body: JSON.stringify(req.path === '/profiles' ? { index } : answer(req)) }));
  t.after(() => st.close());
  const root = dirname(st.socket), path = join(root, 'config.toml'), file = configFile(path);
  await file.update('host', { socket: st.socket }, file.read('host'));
  for (const hub of ['default', 'hub1', 'hub2']) await file.update({ hub }, { server: `https://${hub}.invalid` }, file.read({ hub }));
  for (const { name, projects, disabled } of workspaces) {
    const workspace = join(root, name);
    mkdirSync(workspace);
    await file.update({ workspace }, { name, ...(disabled && { disabled }),
      project: Object.fromEntries(Object.entries(projects).map(([project, hub]) => [project, { hub }])) }, file.read({ workspace }));
    if (!disabled) for (const profile of new Set(Object.values(projects))) index.push({ profile, workspace, projects: Object.keys(projects).filter(name => projects[name] === profile) });
  }
  return async (dir: string, ...args: string[]) => {
    st.seen.length = 0;
    const { code, stdout, stderr } = await runPf(['--config', path, ...args], {}, { cwd: join(root, dir) });
    return { code, stdout, stderr, hubs: [...new Set(st.seen.filter(req => !['/profiles', '/status'].includes(req.path)).map(req => req.headers['x-pf-profile']))] };
  };
}

const gmi: Bound = { name: 'gmi-ws', projects: { web: 'hub2', api2: 'hub1' } };

test('a named project picks its AIHub from any directory', async t => {
  const pf = await host(t, [gmi, { name: 'one', projects: { api: 'hub1', both: 'hub1' } }, { name: 'two', projects: { both: 'hub2' } }, { name: 'empty', projects: {} },
    { name: 'off', projects: { old: 'hub1' }, disabled: true }, { name: 'mine', projects: { misc: 'default' } }]);
  const notice = '项目 web 在 AIHub hub2（工作空间 gmi-ws）\n';
  for (const args of [['file', 'show', 'web#3'], ['cancel', 'web#3'], ['queue', '--project', 'web'], ['remember', '--project', 'web', '--type', 'fact.note', 'x'],
    ['file', 'create', '--project', 'web', '--goal', 'g']]) {
    const home = await pf('gmi-ws', ...args), json = await pf('gmi-ws', '--json', ...args);
    assert.deepEqual([home.code, home.hubs], [0, ['hub2']], home.stderr);
    assert.ok(!home.stderr.includes('项目 web 在'));
    for (const dir of ['one', 'empty', 'off', '.']) {
      assert.deepEqual(await pf(dir, ...args), { ...home, stderr: notice + home.stderr }, `${dir}: ${args.join(' ')}`);
      assert.deepEqual(await pf(dir, '--json', ...args), json, `${dir}: ${args.join(' ')} --json`);
    }
  }
  const from = async (dir: string, ...args: string[]) => {
    const { code, hubs, stderr } = await pf(dir, ...args);
    return [code, hubs, stderr];
  };
  assert.deepEqual(await from('off', 'cancel', 'old#1'), [0, ['hub1'], '项目 old 在 AIHub hub1（工作空间 off）\n']);
  assert.deepEqual(await from('one', 'cancel', 'misc#1'), [0, ['default'], '项目 misc 在 AIHub default（工作空间 mine）\n']);
  assert.deepEqual(await from('.', 'cancel', 'misc#1'), [0, ['default'], '']);
  assert.deepEqual(await from('one', 'cancel', 'api2#1'), [0, ['hub1'], '']);
  assert.deepEqual(await from('one', '--profile', 'hub1', 'cancel', 'web#3'), [0, ['hub1'], '']);

  assert.deepEqual(await from('two', 'cancel', 'both#1'), [0, ['hub2'], '']);
  const twice = 'pf: DAEMON-400: 项目 both 在 hub1、hub2 都绑了，这个目录没有绑它，什么都没发：加 --profile hub1 或 --profile hub2\n';
  for (const args of [['cancel', 'both#1'], ['queue', '--project', 'both']]) for (const dir of ['.', 'gmi-ws', 'mine']) assert.deepEqual(await from(dir, ...args), [1, [], twice], dir);

  assert.deepEqual(await from('one', 'cancel', 'nope#1'), [0, ['hub1'], '']);
  assert.deepEqual(await from('.', 'cancel', 'nope#1'), [0, ['default'], '']);
  for (const args of [['cancel', 'nope#1'], ['queue', '--project', 'nope']]) {
    const { code, hubs, stderr } = await pf('gmi-ws', ...args);
    assert.deepEqual([code, hubs], [1, []]);
    assert.match(stderr, /project "nope" picks none of them.*nothing was sent/);
  }

  const note = (project: string) => from('one', 'remember', '--project', project, '--type', 'fact.note', 'x');
  assert.deepEqual(await note('typo'), [1, [],
    'pf: remember: 这个 AIHub 在这台主机上没有绑项目 typo：核对名字，或去「设置 › 工作空间」绑定。这个 AIHub 在本机绑了：api2、api、both\n']);
  assert.deepEqual(await note('old'), [1, [],
    'pf: remember: 项目 old 的工作空间「off」停用了：去「设置 › 工作空间」启用。这个 AIHub 在本机绑了：api2、api、both\n']);
});

test('mail and project tools go by the project they name', async t => {
  const pf = await host(t, [gmi], req => req.method === 'GET' && req.path.startsWith('/msg/') ? [] : {});
  for (const args of [['msg', 'inbox', '--project', 'web'], ['msg', 'ack', '--id', 'm1', '--project', 'web'], ['msg', 'send', '--to', 'butler', '--text', 'hi', '--about-wi', 'web#3'],
    ['msg', 'send', '--to', 'butler', '--text', 'hi', '--project', 'web'], ['run', 'landings', '--project', 'web']]) {
    const { code, hubs, stderr } = await pf('gmi-ws', ...args);
    assert.deepEqual([code, hubs], [0, ['hub2']], `${args.join(' ')}: ${stderr}`);
  }
});

test('agent self lists the projects of its workspace', async t => {
  const self = { kind: 'session', role: 'session', address: 'agent:x@localhost' };
  const pf = await host(t, [gmi], () => self);
  const line = 'session session agent:x@localhost\n';
  assert.equal((await pf('gmi-ws', 'agent', 'self')).stdout, `${line}AIHub hub1: api2\nAIHub hub2: web\n`);
  assert.equal((await pf('.', 'agent', 'self')).stdout, line);
  assert.deepEqual(JSON.parse((await pf('gmi-ws', '--json', 'agent', 'self')).stdout), self);
});

test('agent list names the AIHub of this host\'s rows when there are several', async t => {
  const row = { role: 'step', address: 'agent:x@localhost', member: 'build', workspace: 'gmi-ws', state: 'idle', own: true, lastActiveAt: 'now' };
  const pf = await host(t, [gmi], () => ({ aihubs: ['hub1', 'hub2'], agents: [{ ...row, scope: { wi: 'wi_1', cell: 'hub2' } }, { ...row, role: 'session', scope: {} }] }));
  assert.equal((await pf('gmi-ws', 'agent', 'list')).stdout,
    'wi_1  step  agent:x@localhost  build  -  gmi-ws  idle  我  本机  now  hub2\n-  session  agent:x@localhost  build  -  gmi-ws  idle  我  本机  now  -\n');
});

test('combined --server and --api-key overrides are refused with the host AIHub settings hint and zero requests', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const r = await runPf(['--server', 'http://127.0.0.1:1', '--api-key', 'k_flag', 'file', 'show', 'wi_abc'], { PF_DAEMON_SOCKET: st.socket });
  assert.deepEqual(r, {
    code: 1,
    stdout: '',
    stderr: "pf: --server, --api-key refused: a Cell's AIHub server and api key come from its config file and every business call goes through the daemon to that Cell — configure the Cell in the host page's 设置 › AIHub instead, unset --server, --api-key, and retry; nothing was sent\n",
  });
  assert.deepEqual(st.seen, []);
});

test('unbound Cell forwards exact named --project requests to AIHub and refuses omitted --project, while bound Cell refuses unmapped projects', async t => {
  const unexpected: string[] = [];
  let routes: Record<string, Answer> = {};
  const st = await fakeStation((req): Answer => {
    const key = `${req.method} ${req.path}`;
    if (key === 'GET /profiles') return { body: '{"profiles":[],"index":[]}' };
    const hit = routes[key];
    if (!hit) {
      unexpected.push(key);
      return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: key }) };
    }
    return hit;
  });
  t.after(() => st.close());
  const root = dirname(st.socket);
  const unboundCfg = join(root, 'unbound.toml');
  const uc = configFile(unboundCfg);
  await uc.update('host', { socket: st.socket }, uc.read('host'));
  await uc.update({ hub: 'default' }, { server: 'https://default.invalid' }, uc.read({ hub: 'default' }));

  const named: readonly {
    argv: string[];
    method: string;
    path: string;
    body?: Record<string, unknown>;
    okReply: Answer;
    okOut: string;
    deniedPath: string;
    deniedBody?: Record<string, unknown>;
  }[] = [
    {
      argv: ['recall', '--project', 'anyproj', 'probe'],
      method: 'GET',
      path: '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=anyproj&q=probe',
      okReply: { body: '{"items":[],"total":0}' },
      okOut: '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n',
      deniedPath: '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=denied&q=probe',
    },
    {
      argv: ['remember', '--project', 'anyproj', '--type', 'fact.note', 'probe'],
      method: 'POST',
      path: '/aihub/api/v1/memories',
      body: { content: 'probe', project: 'anyproj', type: 'fact.note', visibility: 'project' },
      okReply: { body: '{"id":"mem_u1","type":"fact.note","visibility":"project"}' },
      okOut: 'stored mem_u1 (type fact.note, visibility project)\n',
      deniedPath: '/aihub/api/v1/memories',
      deniedBody: { content: 'probe', project: 'denied', type: 'fact.note', visibility: 'project' },
    },
    {
      argv: ['file', 'create', '--project', 'anyproj', '--goal', 'g'],
      method: 'POST',
      path: '/aihub/api/v1/work-items',
      body: { project: 'anyproj', goal: 'g' },
      okReply: { body: cannedWI },
      okOut: '\npf-42 (wi_abc)\n  status:   ready (priority normal)\n  project:  polyforge\n  goal:     the goal\n  labels:   a\n  bundle:   -\n  created:  2026-10-01T00:00:00Z\n',
      deniedPath: '/aihub/api/v1/work-items',
      deniedBody: { project: 'denied', goal: 'g' },
    },
  ];
  for (const c of named) {
    st.seen.length = 0;
    unexpected.length = 0;
    routes = { [`${c.method} ${c.path}`]: c.okReply };
    const ok = await runPf(['--config', unboundCfg, ...c.argv], {});
    assert.deepEqual(unexpected, [], `${c.argv[0]} ok unexpected`);
    assert.deepEqual(ok, { code: 0, stdout: c.okOut, stderr: '' }, c.argv[0]);
    const sent = st.seen.find(r => `${r.method} ${r.path}` === `${c.method} ${c.path}`);
    assert.ok(sent, `${c.argv[0]} ok sent`);
    assert.equal(sent.headers['x-pf-profile'], 'default');
    if (c.body) assert.deepEqual(JSON.parse(sent.body), c.body, `${c.argv[0]} ok body`);

    st.seen.length = 0;
    unexpected.length = 0;
    routes = { [`${c.method} ${c.deniedPath}`]: { status: 404, body: '{"code":"CORE-404","detail":"project denied not found"}' } };
    const denied = await runPf(['--config', unboundCfg, ...c.argv.map(a => a === 'anyproj' ? 'denied' : a)], {});
    assert.deepEqual(unexpected, [], `${c.argv[0]} denied unexpected`);
    assert.deepEqual(denied, { code: 1, stdout: '', stderr: 'pf: CORE-404: project denied not found\n' }, `${c.argv[0]} denied`);
    const deniedSent = st.seen.find(r => `${r.method} ${r.path}` === `${c.method} ${c.deniedPath}`);
    assert.ok(deniedSent, `${c.argv[0]} denied sent`);
    if (c.deniedBody) assert.deepEqual(JSON.parse(deniedSent.body), c.deniedBody, `${c.argv[0]} denied body`);
  }

  routes = {};
  const omitted: readonly [string[], string][] = [
    [['recall', 'probe'], 'recall'],
    [['remember', '--type', 'fact.note', 'probe'], 'remember'],
    [['file', 'create', '--goal', 'g'], 'file create'],
    [['queue'], 'queue'],
  ];
  for (const [argv, label] of omitted) {
    st.seen.length = 0;
    unexpected.length = 0;
    const r = await runPf(['--config', unboundCfg, ...argv], {});
    assert.deepEqual(unexpected, [], label);
    assert.deepEqual(r, {
      code: 1,
      stdout: '',
      stderr: `pf: ${label}: --project is required — this Cell is unbound (no [workspace] mapping is configured in unbound.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n`,
    }, label);
    assert.deepEqual(st.seen.map(s => `${s.method} ${s.path}`), ['GET /profiles'], label);
  }

  const boundCfg = join(root, 'bound.toml');
  const bc = configFile(boundCfg);
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  await bc.update('host', { socket: st.socket }, bc.read('host'));
  await bc.update({ hub: 'default' }, { server: 'https://default.invalid' }, bc.read({ hub: 'default' }));
  await bc.update({ workspace: ws }, { name: 'ws', project: { polyforge: { hub: 'default' } } }, bc.read({ workspace: ws }));
  for (const [argv, label] of [
    [['recall', '--project', 'anyproj', 'probe'], 'recall'],
    [['remember', '--project', 'anyproj', '--type', 'fact.note', 'probe'], 'remember'],
    [['file', 'create', '--project', 'anyproj', '--goal', 'g'], 'file create'],
  ] as const) {
    st.seen.length = 0;
    unexpected.length = 0;
    assert.deepEqual(await runPf(['--config', boundCfg, ...argv], {}), {
      code: 1,
      stdout: '',
      stderr: `pf: ${label}: 这个 AIHub 在这台主机上没有绑项目 anyproj：核对名字，或去「设置 › 工作空间」绑定。这个 AIHub 在本机绑了：polyforge\n`,
    }, label);
    assert.deepEqual(unexpected, [], label);
    assert.deepEqual(st.seen.map(s => `${s.method} ${s.path}`), ['GET /profiles'], label);
  }
});
