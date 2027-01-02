import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { configFile } from '@polyforge/settings';
import { fakeStation, inSession, runPf, type Answer, type Seen } from '../helpers.ts';

type RouteTable = Record<string, Answer | ((req: Seen) => Answer)>;

async function strictStation(routes: () => RouteTable) {
  const unexpected: string[] = [];
  const st = await fakeStation((req) => {
    const key = `${req.method} ${req.path}`;
    const hit = routes()[key];
    if (!hit) {
      unexpected.push(key);
      return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: key }) };
    }
    return typeof hit === 'function' ? hit(req) : hit;
  });
  return { st, unexpected };
}

test('explicit --profile routes msg contacts, merged queue, and submit acceptance check to that Cell and refuses unbound queue', async t => {
  let routes: RouteTable = {};
  const { st, unexpected } = await strictStation(() => routes);
  t.after(() => st.close());

  const root = dirname(st.socket);
  const w1 = join(root, 'w1');
  const w2 = join(root, 'w2');
  const factoryWf = join(root, 'workflows');
  const customWf = join(root, 'custom-workflows');
  for (const d of [w1, w2, factoryWf, join(customWf, 'devuser', 'steps')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(customWf, 'devuser', 'steps', 'work.md'), 'work\n');
  writeFileSync(
    join(customWf, 'devuser', 'LANE.md'),
    '---\nformat: 1\nlane: devuser\nsummary: custom no acceptance\nacceptance: none\nsteps:\n  - {id: work, run: session, brief: steps/work.md}\n---\n',
  );
  const index = [
    { profile: 'default', workspace: w1, projects: ['dproj'] },
    { profile: 'alpha', workspace: w2, projects: ['aproj'] },
  ];
  const statusBody = JSON.stringify({ machine_id: 'm-w18', workflows_dir: factoryWf, custom_workflows_dir: customWf, jobs: [] });
  const cfgPath = join(root, 'config.toml');
  const cfg = configFile(cfgPath);
  await cfg.update('host', { socket: st.socket }, cfg.read('host'));
  await cfg.update({ hub: 'default' }, { server: 'https://default.invalid', user_id: 'u-d' }, cfg.read({ hub: 'default' }));
  await cfg.update({ hub: 'alpha' }, { server: 'https://alpha.invalid', user_id: 'u-a' }, cfg.read({ hub: 'alpha' }));
  await cfg.update({ hub: 'beta' }, { server: 'https://beta.invalid' }, cfg.read({ hub: 'beta' }));
  await cfg.update({ workspace: w1 }, { name: 'w1', project: { dproj: { hub: 'default' } } }, cfg.read({ workspace: w1 }));
  await cfg.update({ workspace: w2 }, { name: 'w2', project: { aproj: { hub: 'alpha' } } }, cfg.read({ workspace: w2 }));

  routes = {
    'GET /aihub/api/v1/projects/aproj/members': req => {
      assert.equal(req.headers['x-pf-profile'], 'alpha');
      return { body: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}' };
    },
  };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'msg', 'contacts'], {}), {
    code: 0, stdout: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}\n', stderr: '',
  });
  assert.deepEqual(unexpected, []);

  st.seen.length = 0;
  routes = {
    'GET /aihub/api/v1/projects/dproj/members': req => {
      assert.equal(req.headers['x-pf-profile'], 'default');
      return { body: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}' };
    },
  };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'msg', 'contacts'], {}), {
    code: 0, stdout: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}\n', stderr: '',
  });
  assert.deepEqual(unexpected, []);

  routes = {
    'GET /profiles': { body: JSON.stringify({ profiles: [], index }) },
    'GET /status': { body: statusBody },
    'GET /aihub/api/v1/projects/aproj': { status: 404, body: '404' },
    'GET /aihub/api/v1/projects/dproj': { status: 404, body: '404' },
    'GET /aihub/api/v1/work-items?project=aproj': req => {
      assert.equal(req.headers['x-pf-profile'], 'alpha');
      return { body: '{"items":[{"id":"wi_aproj","slug":"aproj-1","project":"aproj","status":"queued","goal":"g-a"}]}' };
    },
    'GET /aihub/api/v1/work-items?project=dproj': req => {
      assert.equal(req.headers['x-pf-profile'], 'default');
      return { body: '{"items":[{"id":"wi_dproj","slug":"dproj-1","project":"dproj","status":"queued","goal":"g-d"}]}' };
    },
  };
  assert.equal(JSON.parse((await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'queue'], {})).stdout).items[0].id, 'wi_aproj');
  assert.equal(JSON.parse((await runPf(['--config', cfgPath, '--json', 'queue'], {}, { cwd: w2 })).stdout).items[0].id, 'wi_aproj');
  assert.equal(JSON.parse((await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'queue'], {}, { cwd: w2 })).stdout).items[0].id, 'wi_dproj');
  assert.deepEqual(unexpected, []);

  st.seen.length = 0;
  routes = {};
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'beta', 'queue'], {}), {
    code: 1,
    stdout: '',
    stderr: 'pf: queue: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
  });
  assert.equal(st.seen.length, 0);

  st.seen.length = 0;
  routes = {
    'GET /workflow/status': { body: '{"runs":[]}' },
    'GET /status': { body: statusBody },
    'GET /aihub/api/v1/work-items/wi_aproj': req => {
      assert.equal(req.headers['x-pf-profile'], 'alpha');
      return {
        body: JSON.stringify({
          id: 'wi_aproj', slug: 'aproj-1', project: 'aproj', status: 'queued',
          bundle_name: 'devuser', content: 'no acceptance here', goal: 'w18 submit',
        }),
      };
    },
    'POST /jobs/wi_aproj/claim': req => {
      assert.equal(req.headers['x-pf-profile'], 'alpha');
      return { body: '{"accepted":true}' };
    },
  };
  const submitted = await runPf(['--config', cfgPath, '--profile', 'alpha', 'submit', 'wi_aproj'], inSession);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(submitted, { code: 0, stdout: 'submitted aproj-1 (accepted by the local daemon)\n', stderr: '' });
  const claim = st.seen.find(r => r.method === 'POST' && r.path === '/jobs/wi_aproj/claim');
  assert.ok(claim);
  assert.deepEqual(JSON.parse(claim.body), { origin: { owner: 'u-a' }, priority: 'normal' });
});

test('shared workspace queries exact per-Cell project sets for msg contacts, task list, and queue, and narrows to one Cell with --project', async t => {
  let routes: RouteTable = {};
  const { st, unexpected } = await strictStation(() => routes);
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

  routes = {
    'GET /profiles': { body: JSON.stringify({ profiles: null, index }) },
    'GET /status': { body: '{}' },
    'GET /aihub/api/v1/projects/a1/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/a2/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/a3/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/b1/members': { body: '{"contacts":[{"id":"u1","display_name":"beta user"}]}' },
    'GET /task/list': req => {
      const p = String(req.headers['x-pf-profile'] ?? '');
      return { body: JSON.stringify({ tasks: [{ id: `task_${p}`, spec: { project: `p-${p}` }, state: 'running' }] }) };
    },
    'GET /aihub/api/v1/projects/a1': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/a2': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/a3': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/b1': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/work-items?project=a1': { body: '{"items":[{"id":"wi_a1","slug":"a1#1","project":"a1","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=a2': { body: '{"items":[{"id":"wi_a2","slug":"a2#1","project":"a2","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=a3': { body: '{"items":[{"id":"wi_a3","slug":"a3#1","project":"a3","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=b1': { body: '{"items":[{"id":"wi_b1","slug":"b1#1","project":"b1","status":"queued","goal":"g-beta"}]}' },
  };
  const invoke = (...args: string[]) => runPf(['--config', cfgPath, ...args], {}, { cwd: shared });
  const cellCalls = (prefix: string) => st.seen
    .filter(r => r.path.startsWith(prefix))
    .map(r => `${r.headers['x-pf-profile'] ?? ''} ${r.method} ${r.path}`)
    .sort();

  st.seen.length = 0;
  assert.deepEqual(await invoke('msg', 'contacts'), {
    code: 0, stdout: 'CELL   ID  NAME\n-----  --  ----------\nalpha  u1  alpha user\nbeta   u1  beta user\n', stderr: '',
  });
  assert.deepEqual(cellCalls('/aihub/api/v1/projects/'), [
    'alpha GET /aihub/api/v1/projects/a1/members',
    'alpha GET /aihub/api/v1/projects/a2/members',
    'alpha GET /aihub/api/v1/projects/a3/members',
    'beta GET /aihub/api/v1/projects/b1/members',
  ]);
  assert.deepEqual(JSON.parse((await invoke('--json', 'msg', 'contacts')).stdout), {
    contacts: [{ id: 'u1', display_name: 'alpha user', cell: 'alpha' }, { id: 'u1', display_name: 'beta user', cell: 'beta' }],
  });

  st.seen.length = 0;
  const tasks = await invoke('task', 'list');
  assert.equal(tasks.code, 0, tasks.stderr);
  assert.match(tasks.stdout, /^CELL {3}ID {10}PROJECT {2}STATE {4}AGE\n/);
  assert.deepEqual(cellCalls('/task/list'), ['alpha GET /task/list', 'beta GET /task/list']);
  assert.deepEqual(JSON.parse((await invoke('--json', 'task', 'list')).stdout).tasks.map((r: { id: string; cell: string }) => [r.id, r.cell]),
    [['task_alpha', 'alpha'], ['task_beta', 'beta']]);

  st.seen.length = 0;
  const q = await invoke('queue');
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /^4 work item\(s\) across Cells alpha, beta\nCELL   SLUG  PROJECT  STATUS/);
  assert.deepEqual(cellCalls('/aihub/api/v1/work-items'), [
    'alpha GET /aihub/api/v1/work-items?project=a1',
    'alpha GET /aihub/api/v1/work-items?project=a2',
    'alpha GET /aihub/api/v1/work-items?project=a3',
    'beta GET /aihub/api/v1/work-items?project=b1',
  ]);
  const qj = JSON.parse((await invoke('--json', 'queue')).stdout);
  assert.equal(qj.total, 4);
  assert.deepEqual(qj.items.map((it: { slug: string; cell: string }) => [it.slug, it.cell]),
    [['a1#1', 'alpha'], ['a2#1', 'alpha'], ['a3#1', 'alpha'], ['b1#1', 'beta']]);

  st.seen.length = 0;
  const narrow = await invoke('queue', '--project', 'b1');
  assert.equal(narrow.code, 0, narrow.stderr);
  assert.match(narrow.stdout, /^1 work item\(s\)\nSLUG  PROJECT  STATUS/);
  assert.doesNotMatch(narrow.stdout, /CELL/);
  assert.deepEqual(cellCalls('/aihub/'), ['beta GET /aihub/api/v1/work-items?project=b1']);
  assert.deepEqual(unexpected, []);
});

test('shared cwd routes every verb by named project or ref, refuses ambiguity, and lets --profile override', async t => {
  let routes: RouteTable = {};
  const { st, unexpected } = await strictStation(() => routes);
  t.after(() => st.close());

  const root = dirname(st.socket);
  const shared = join(root, 'shared');
  const extra = join(root, 'extra');
  mkdirSync(shared, { recursive: true });
  mkdirSync(extra, { recursive: true });
  const sharedIndex = [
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

  const routed: readonly { argv: string[]; cell: string; target: string; body?: Record<string, unknown>; extra?: RouteTable; reply?: Answer; out?: string }[] = [
    { argv: ['submit', 'a1#3'], cell: 'alpha', target: 'POST /jobs/a1%233/claim', body: { priority: 'normal' }, extra: { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /aihub/api/v1/work-items/a1%233': { body: '{}' } }, out: '{}\n' },
    { argv: ['watch', 'b1#2', '--once'], cell: 'beta', target: 'GET /jobs/b1%232/watch?after=0', extra: { 'GET /aihub/api/v1/work-items/b1%232/notes': { status: 503, body: '{"code":"DAEMON-503","detail":"down"}' } } },
    { argv: ['cancel', 'a2-7'], cell: 'alpha', target: 'POST /jobs/a2-7/cancel', out: 'cancelled  (status )\n' },
    { argv: ['answer', 'b1#5', '--text', 'ok', '--by', 'u'], cell: 'beta', target: 'POST /jobs/b1%235/answer', body: { answer_text: 'ok', answered_by: 'u' } },
    { argv: ['pause', 'a1#3'], cell: 'alpha', target: 'POST /jobs/a1%233/pause', reply: { body: '{"outcome":"sealed","status":"paused","work_item_id":"wi_a3"}' }, out: 'pause requested for a1#3 (parked until resumed)\n' },
    { argv: ['resume', 'b1#3'], cell: 'beta', target: 'POST /jobs/b1%233/resume-paused', reply: { body: '{"outcome":"session_attached","resumed":true,"work_item_id":"wi_b3"}' }, out: 'resumed b1#3\n' },
    { argv: ['wrap', 'a2#9'], cell: 'alpha', target: 'POST /jobs/a2%239/wrap', body: { reason: 'wrap' }, out: 'wrap requested for a2#9\n' },
    { argv: ['override', 'b1#3'], cell: 'beta', target: 'GET /jobs/b1%233/overrides', extra: { 'GET /jobs/b1%233/params': { body: '{}' } }, out: 'work item:  \nposture:    \n' },
    { argv: ['override', 'a1#3'], cell: 'alpha', target: 'GET /jobs/a1%233/overrides', extra: { 'GET /jobs/a1%233/params': { body: '{}' } }, out: 'work item:  \nposture:    \n' },
    { argv: ['file', 'show', 'b1#1'], cell: 'beta', target: 'GET /aihub/api/v1/work-items/b1%231', extra: { 'GET /aihub/api/v1/work-items/b1%231/dependencies': { body: '{}' } } },
    { argv: ['file', 'edit', 'a1#1', '--goal', 'g'], cell: 'alpha', target: 'PATCH /aihub/api/v1/work-items/a1%231', body: { goal: 'g' } },
    { argv: ['queue', '--project', 'b1'], cell: 'beta', target: 'GET /aihub/api/v1/work-items?project=b1', extra: { 'GET /status': { body: '{}' } } },
    { argv: ['queue', '--project', 'a3'], cell: 'alpha', target: 'GET /aihub/api/v1/work-items?project=a3', extra: { 'GET /status': { body: '{}' } } },
    { argv: ['recall', '--project', 'a1', 'needle'], cell: 'alpha', target: 'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=a1&q=needle' },
    { argv: ['remember', '--project', 'b1', '--type', 'fact.x', 'body'], cell: 'beta', target: 'POST /aihub/api/v1/memories', body: { content: 'body', project: 'b1', type: 'fact.x', visibility: 'project' } },
    { argv: ['file', 'create', '--project', 'a2', '--goal', 'g'], cell: 'alpha', target: 'POST /aihub/api/v1/work-items', body: { project: 'a2', goal: 'g' } },
    { argv: ['ops', 'end-session', 'b1#4', '--reason', 'stuck'], cell: 'beta', target: 'POST /aihub/api/v1/work-items/b1%234/force-end-session', body: { reason: 'stuck' }, extra: { 'GET /aihub/api/v1/work-items/b1%234': { body: '{}' } } },
  ];
  for (const row of routed) {
    st.seen.length = 0;
    unexpected.length = 0;
    routes = { 'GET /profiles': { body: JSON.stringify({ profiles: null, index: sharedIndex }) }, ...row.extra, [row.target]: row.reply ?? { body: '{}' } };
    const r = await runPf(['--config', cfgPath, ...row.argv], inSession, { cwd: shared });
    assert.deepEqual(unexpected, [], `${row.argv.join(' ')} unexpected`);
    assert.equal(r.code, 0, `${row.argv.join(' ')}: ${r.stderr}`);
    if (row.out !== undefined) assert.equal(r.stdout, row.out, row.argv.join(' '));
    const hit = st.seen.find(req => `${req.method} ${req.path}` === row.target);
    assert.ok(hit, `${row.argv.join(' ')} must send ${row.target}`);
    assert.equal(hit.headers['x-pf-profile'], row.cell, `${row.argv.join(' ')} cell`);
    if (row.body) assert.deepEqual(JSON.parse(hit.body), row.body, `${row.argv.join(' ')} body`);
  }

  for (const [argv, errMatch] of [
    [['submit', 'wi_x'], /^pf: DAEMON-400: .*is a workspace of 2 Cells .*names no project/],
    [['watch', 'wi_x', '--once'], /^pf: DAEMON-400: .*is a workspace of 2 Cells .*names no project/],
    [['queue', '--project', 'ghost'], /^pf: DAEMON-400: .*project "ghost" picks none of them/],
    [['file', 'create', '--goal', 'g'], /^pf: file create: --project is required — the working directory .*is a workspace of 2 Cells mapping 3 project\(s\) there/],
  ] as const) {
    st.seen.length = 0;
    unexpected.length = 0;
    routes = { 'GET /profiles': { body: JSON.stringify({ profiles: null, index: sharedIndex }) }, 'GET /workflow/status': { body: '{"runs":[]}' } };
    const r = await runPf(['--config', cfgPath, ...argv], inSession, { cwd: shared });
    assert.deepEqual(unexpected, [], argv.join(' '));
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, errMatch, argv.join(' '));
  }

  st.seen.length = 0;
  unexpected.length = 0;
  routes = { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /aihub/api/v1/work-items/wi_x': { body: '{}' }, 'POST /jobs/wi_x/claim': { body: '{}' } };
  const override = await runPf(['--config', cfgPath, '--profile', 'beta', 'submit', 'wi_x'], inSession, { cwd: shared });
  assert.deepEqual(unexpected, []);
  assert.equal(override.code, 0, override.stderr);
  assert.ok(st.seen.some(r => r.method === 'POST' && r.path === '/jobs/wi_x/claim' && r.headers['x-pf-profile'] === 'beta'));

  st.seen.length = 0;
  unexpected.length = 0;
  routes = { 'GET /profiles': { status: 500, body: '{"code":"DAEMON-500","detail":"index unreadable"}' }, 'GET /workflow/status': { body: '{"runs":[]}' } };
  const closed = await runPf(['--config', cfgPath, 'submit', 'wi_x'], inSession);
  assert.deepEqual(unexpected, []);
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /^pf: DAEMON-410: .*GET \/profiles: DAEMON-500: index unreadable/);

  st.seen.length = 0;
  unexpected.length = 0;
  routes = { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /aihub/api/v1/work-items/wi_x': { body: '{}' }, 'POST /jobs/wi_x/claim': { body: '{}' } };
  const bypassed = await runPf(['--config', cfgPath, '--profile', 'alpha', 'submit', 'wi_x'], inSession);
  assert.deepEqual(unexpected, []);
  assert.equal(bypassed.code, 0, bypassed.stderr);
  assert.equal(st.seen.some(r => r.path === '/profiles'), false);
  assert.ok(st.seen.some(r => r.method === 'POST' && r.path === '/jobs/wi_x/claim' && r.headers['x-pf-profile'] === 'alpha'));

  const inferCfgPath = join(root, 'infer.toml');
  const inferCfg = configFile(inferCfgPath);
  await inferCfg.update('host', { socket: st.socket }, inferCfg.read('host'));
  for (const hub of ['alpha', 'beta']) await inferCfg.update({ hub }, { server: `https://${hub}.invalid` }, inferCfg.read({ hub }));
  await inferCfg.update({ workspace: shared }, { name: 'shared', project: { only: { hub: 'alpha' } } }, inferCfg.read({ workspace: shared }));

  st.seen.length = 0;
  unexpected.length = 0;
  routes = {
    'GET /profiles': { body: JSON.stringify({ profiles: null, index: [{ profile: 'alpha', workspace: shared, projects: ['only'] }, { profile: 'beta', workspace: shared, projects: [] }] }) },
    'POST /aihub/api/v1/work-items': { body: '{}' },
  };
  const inferred = await runPf(['--config', inferCfgPath, 'file', 'create', '--goal', 'g'], {}, { cwd: shared });
  assert.deepEqual(unexpected, []);
  assert.equal(inferred.code, 0, inferred.stderr);
  const posted = st.seen.find(r => r.method === 'POST' && r.path === '/aihub/api/v1/work-items');
  assert.ok(posted);
  assert.equal(posted.headers['x-pf-profile'], 'alpha');
  assert.deepEqual(JSON.parse(posted.body), { project: 'only', goal: 'g' });
});
