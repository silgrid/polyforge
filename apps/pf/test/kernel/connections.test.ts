import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { configFile } from '@polyforge/settings';
import { cannedWI, fakeStation, inSession, runPf, type Answer, type Seen } from '../helpers.ts';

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

test('explicit --profile routes msg contacts and merged queue to that Cell mapping and refuses an unbound Cell', async t => {
  const index: { profile: string; workspace: string; projects: string[] }[] = [];
  const st = await fakeStation((req): Answer => {
    if (req.path === '/profiles') return { body: JSON.stringify({ profiles: [], index }) };
    if (req.path === '/status') return { body: '{}' };
    const p = req.headers['x-pf-profile'];
    if (req.path === '/aihub/api/v1/projects/aproj/members' && p === 'alpha') {
      return { body: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}' };
    }
    if (req.path === '/aihub/api/v1/projects/dproj/members' && p === 'default') {
      return { body: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}' };
    }
    if (req.path === '/aihub/api/v1/work-items?project=aproj' && p === 'alpha') {
      return { body: '{"items":[{"id":"wi_aproj","slug":"aproj-1","project":"aproj","status":"queued","goal":"g-a"}]}' };
    }
    if (req.path === '/aihub/api/v1/work-items?project=dproj' && p === 'default') {
      return { body: '{"items":[{"id":"wi_dproj","slug":"dproj-1","project":"dproj","status":"queued","goal":"g-d"}]}' };
    }
    return { status: 404, body: '404 page not found\n' };
  });
  t.after(() => st.close());
  const root = dirname(st.socket);
  const w1 = join(root, 'w1');
  const w2 = join(root, 'w2');
  mkdirSync(w1, { recursive: true });
  mkdirSync(w2, { recursive: true });
  index.push({ profile: 'default', workspace: w1, projects: ['dproj'] }, { profile: 'alpha', workspace: w2, projects: ['aproj'] });
  const cfgPath = join(root, 'config.toml');
  const cfg = configFile(cfgPath);
  await cfg.update('host', { socket: st.socket }, cfg.read('host'));
  for (const hub of ['default', 'alpha', 'beta']) await cfg.update({ hub }, { server: `https://${hub}.invalid` }, cfg.read({ hub }));
  await cfg.update({ workspace: w1 }, { name: 'w1', project: { dproj: { hub: 'default' } } }, cfg.read({ workspace: w1 }));
  await cfg.update({ workspace: w2 }, { name: 'w2', project: { aproj: { hub: 'alpha' } } }, cfg.read({ workspace: w2 }));

  const aContacts = await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'msg', 'contacts'], {});
  assert.deepEqual(aContacts, { code: 0, stdout: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}\n', stderr: '' });
  const dContacts = await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'msg', 'contacts'], {});
  assert.deepEqual(dContacts, { code: 0, stdout: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}\n', stderr: '' });

  const aQueue = await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'queue'], {});
  assert.equal(aQueue.code, 0, aQueue.stderr);
  assert.equal(JSON.parse(aQueue.stdout).items[0].id, 'wi_aproj');

  const cwdQueue = await runPf(['--config', cfgPath, '--json', 'queue'], {}, { cwd: w2 });
  assert.equal(cwdQueue.code, 0, cwdQueue.stderr);
  assert.equal(JSON.parse(cwdQueue.stdout).items[0].id, 'wi_aproj');

  const overrideQueue = await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'queue'], {}, { cwd: w2 });
  assert.equal(overrideQueue.code, 0, overrideQueue.stderr);
  assert.equal(JSON.parse(overrideQueue.stdout).items[0].id, 'wi_dproj');

  st.seen.length = 0;
  const unbound = await runPf(['--config', cfgPath, '--profile', 'beta', 'queue'], {});
  assert.deepEqual(unbound, {
    code: 1,
    stdout: '',
    stderr: 'pf: queue: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
  });
  assert.deepEqual(st.seen, []);
});

test('unbound Cell allows any named --project through to AIHub and refuses omitted --project, while bound Cell refuses unmapped projects', async t => {
  const st = await fakeStation((req): Answer => {
    if (req.path === '/profiles') return { body: '{"profiles":[],"index":[]}' };
    if (req.path.includes('denied') || req.body.includes('"denied"')) {
      return { status: 404, body: '{"code":"CORE-404","detail":"project denied not found"}' };
    }
    if (req.path.startsWith('/aihub/api/v1/memories/search')) return { body: '{"items":[],"total":0}' };
    if (req.path === '/aihub/api/v1/memories') return { body: '{"id":"mem_u1","type":"fact.note","visibility":"project"}' };
    if (req.path === '/aihub/api/v1/work-items' && req.method === 'POST') return { body: cannedWI };
    return { status: 404, body: '404' };
  });
  t.after(() => st.close());
  const root = dirname(st.socket);
  const unboundCfg = join(root, 'unbound.toml');
  const uc = configFile(unboundCfg);
  await uc.update('host', { socket: st.socket }, uc.read('host'));
  await uc.update({ hub: 'default' }, { server: 'https://default.invalid' }, uc.read({ hub: 'default' }));

  const named: readonly [string[], RegExp][] = [
    [['recall', '--project', 'anyproj', 'probe'], /^0 hit\(s\)\n/],
    [['remember', '--project', 'anyproj', '--type', 'fact.note', 'probe'], /^stored mem_u1 \(type fact\.note, visibility project\)\n$/],
    [['file', 'create', '--project', 'anyproj', '--goal', 'g'], /pf-42 \(wi_abc\)/],
  ];
  for (const [argv, want] of named) {
    const ok = await runPf(['--config', unboundCfg, ...argv], {});
    assert.equal(ok.code, 0, `${argv[0]}: ${ok.stderr}`);
    assert.match(ok.stdout, want, argv[0]);
    const denied = await runPf(['--config', unboundCfg, ...argv.map(a => a === 'anyproj' ? 'denied' : a)], {});
    assert.deepEqual(denied, { code: 1, stdout: '', stderr: 'pf: CORE-404: project denied not found\n' }, `${argv[0]} denied`);
  }

  const omitted: readonly [string[], string][] = [
    [['recall', 'probe'], 'recall'],
    [['remember', '--type', 'fact.note', 'probe'], 'remember'],
    [['file', 'create', '--goal', 'g'], 'file create'],
    [['queue'], 'queue'],
  ];
  for (const [argv, label] of omitted) {
    st.seen.length = 0;
    const r = await runPf(['--config', unboundCfg, ...argv], {});
    assert.deepEqual(r, {
      code: 1,
      stdout: '',
      stderr: `pf: ${label}: --project is required — this Cell is unbound (no [workspace] mapping is configured in unbound.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n`,
    }, label);
    assert.deepEqual(st.seen.filter(s => s.path.startsWith('/aihub/')), []);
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
    assert.deepEqual(await runPf(['--config', boundCfg, ...argv], {}), {
      code: 1,
      stdout: '',
      stderr: `pf: ${label}: 这个 AIHub 在这台主机上没有绑项目 anyproj：核对名字，或去「设置 › 工作空间」绑定。这个 AIHub 在本机绑了：polyforge\n`,
    }, label);
    assert.deepEqual(st.seen.filter(s => s.path.startsWith('/aihub/')), []);
  }
});

test('shared workspace merges msg contacts, task list, and queue across Cells with a CELL column and narrows with --project', async t => {
  const st = await fakeStation((req): Answer => {
    const p = String(req.headers['x-pf-profile'] ?? '');
    if (req.path === '/profiles') return { body: JSON.stringify({ profiles: null, index }) };
    if (req.path === '/status') return { body: '{}' };
    if (req.path.endsWith('/members')) {
      return { body: JSON.stringify({ contacts: [{ id: 'u1', display_name: `${p} user` }] }) };
    }
    if (req.path === '/task/list') {
      return { body: JSON.stringify({ tasks: [{ id: `task_${p}`, spec: { project: `p-${p}` }, state: 'running' }] }) };
    }
    if (req.path.startsWith('/aihub/api/v1/projects/')) return { body: '{"status":"active"}' };
    const m = req.path.match(/^\/aihub\/api\/v1\/work-items\?project=(.+)$/);
    if (m) {
      const proj = m[1]!;
      return { body: JSON.stringify({ items: [{ id: `wi_${proj}`, slug: `${proj}#1`, project: proj, status: 'queued', goal: `g-${p}` }] }) };
    }
    return { status: 404, body: '404' };
  });
  t.after(() => st.close());
  const root = dirname(st.socket);
  const shared = join(root, 'shared');
  const extra = join(root, 'extra');
  mkdirSync(shared, { recursive: true });
  mkdirSync(extra, { recursive: true });
  const index = [
    { profile: 'alpha', workspace: shared, projects: ['a1', 'a2'] },
    { profile: 'alpha', workspace: extra, projects: ['a3'] },
    { profile: 'beta', workspace: shared, projects: ['b1'] },
  ];
  const cfgPath = join(root, 'config.toml');
  const cfg = configFile(cfgPath);
  await cfg.update('host', { socket: st.socket }, cfg.read('host'));
  for (const hub of ['alpha', 'beta']) await cfg.update({ hub }, { server: `https://${hub}.invalid` }, cfg.read({ hub }));
  await cfg.update({ workspace: shared }, { name: 'shared', project: { a1: { hub: 'alpha' }, a2: { hub: 'alpha' }, b1: { hub: 'beta' } } }, cfg.read({ workspace: shared }));
  await cfg.update({ workspace: extra }, { name: 'extra', project: { a3: { hub: 'alpha' } } }, cfg.read({ workspace: extra }));
  const invoke = (...args: string[]) => runPf(['--config', cfgPath, ...args], {}, { cwd: shared });

  assert.deepEqual(await invoke('msg', 'contacts'), {
    code: 0, stdout: 'CELL   ID  NAME\n-----  --  ----------\nalpha  u1  alpha user\nbeta   u1  beta user\n', stderr: '',
  });
  assert.deepEqual(JSON.parse((await invoke('--json', 'msg', 'contacts')).stdout), {
    contacts: [{ id: 'u1', display_name: 'alpha user', cell: 'alpha' }, { id: 'u1', display_name: 'beta user', cell: 'beta' }],
  });

  const tasks = await invoke('task', 'list');
  assert.equal(tasks.code, 0, tasks.stderr);
  assert.match(tasks.stdout, /^CELL {3}ID {10}PROJECT {2}STATE {4}AGE\n/);
  assert.match(tasks.stdout, /\nalpha  task_alpha  p-alpha  running  /);
  assert.match(tasks.stdout, /\nbeta {3}task_beta {3}p-beta {3}running  /);
  assert.deepEqual(JSON.parse((await invoke('--json', 'task', 'list')).stdout).tasks.map((row: { id: string; cell: string }) => [row.id, row.cell]),
    [['task_alpha', 'alpha'], ['task_beta', 'beta']]);

  const q = await invoke('queue');
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /^4 work item\(s\) across Cells alpha, beta\nCELL   SLUG  PROJECT  STATUS/);
  assert.match(q.stdout, /\nalpha  a1#1  a1/);
  assert.match(q.stdout, /\nbeta   b1#1  b1/);
  const qj = JSON.parse((await invoke('--json', 'queue')).stdout);
  assert.equal(qj.total, 4);
  assert.deepEqual(qj.items.map((it: { slug: string; cell: string }) => [it.slug, it.cell]),
    [['a1#1', 'alpha'], ['a2#1', 'alpha'], ['a3#1', 'alpha'], ['b1#1', 'beta']]);

  const narrow = await invoke('queue', '--project', 'b1');
  assert.equal(narrow.code, 0, narrow.stderr);
  assert.match(narrow.stdout, /^1 work item\(s\)\nSLUG  PROJECT  STATUS/);
  assert.doesNotMatch(narrow.stdout, /CELL/);
});

test('explicit --profile bypasses an unreadable index while omitted --profile fails closed, and shared cwd disambiguates or refuses', async t => {
  let indexReply: Answer = { status: 500, body: '{"code":"DAEMON-500","detail":"index unreadable"}' };
  const st = await fakeStation((req): Answer => {
    if (req.path === '/profiles') return indexReply;
    if (req.path === '/workflow/status') return { body: '{"runs":[]}' };
    if (req.path === '/aihub/api/v1/work-items' && req.method === 'POST') return { body: '{}' };
    return { body: '{}' };
  });
  t.after(() => st.close());
  const root = dirname(st.socket);
  const shared = join(root, 'shared');
  mkdirSync(shared, { recursive: true });
  const cfgPath = join(root, 'config.toml');
  const cfg = configFile(cfgPath);
  await cfg.update('host', { socket: st.socket }, cfg.read('host'));
  for (const hub of ['alpha', 'beta']) await cfg.update({ hub }, { server: `https://${hub}.invalid` }, cfg.read({ hub }));

  const closed = await runPf(['--config', cfgPath, 'submit', 'wi_x'], inSession);
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /^pf: DAEMON-410: .*GET \/profiles: DAEMON-500: index unreadable/);

  st.seen.length = 0;
  const bypassed = await runPf(['--config', cfgPath, '--profile', 'alpha', 'submit', 'wi_x'], inSession);
  assert.equal(bypassed.code, 0, bypassed.stderr);
  assert.equal(st.seen.some(r => r.path === '/profiles'), false);
  assert.ok(st.seen.some(r => r.path === '/jobs/wi_x/claim' && r.headers['x-pf-profile'] === 'alpha'));

  indexReply = { body: JSON.stringify({ profiles: null, index: [{ profile: 'alpha', workspace: shared, projects: ['a1', 'a2'] }, { profile: 'beta', workspace: shared, projects: ['b1'] }] }) };
  const ambig = await runPf(['--config', cfgPath, 'watch', 'wi_x', '--once'], {}, { cwd: shared });
  assert.equal(ambig.code, 1);
  assert.match(ambig.stderr, /^pf: DAEMON-400: .*is a workspace of 2 Cells .*names no project/);

  const multiCreate = await runPf(['--config', cfgPath, 'file', 'create', '--goal', 'g'], {}, { cwd: shared });
  assert.equal(multiCreate.code, 1);
  assert.match(multiCreate.stderr, /^pf: file create: --project is required — the working directory .*is a workspace of 2 Cells mapping 3 project\(s\) there/);

  indexReply = { body: JSON.stringify({ profiles: null, index: [{ profile: 'alpha', workspace: shared, projects: ['only'] }, { profile: 'beta', workspace: shared, projects: [] }] }) };
  st.seen.length = 0;
  const inferred = await runPf(['--config', cfgPath, 'file', 'create', '--goal', 'g'], {}, { cwd: shared });
  assert.equal(inferred.code, 0, inferred.stderr);
  const posted = st.seen.find(r => r.method === 'POST' && r.path === '/aihub/api/v1/work-items');
  assert.ok(posted);
  assert.equal(posted.headers['x-pf-profile'], 'alpha');
  assert.deepEqual(JSON.parse(posted.body), { project: 'only', goal: 'g' });
});
