import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { configFile } from '@polyforge/settings';
import { fakeStation, inSession, runPf, takeRequests, type Answer, type Seen, type TakenRequest } from '../helpers.ts';

type RouteTable = Record<string, Answer | ((req: Seen) => Answer)>;

const req = (method: string, path: string, extra: Partial<Pick<TakenRequest, 'body' | 'profile'>> = {}): TakenRequest => ({
  method, path, ...extra,
});

const sortReqs = (list: readonly TakenRequest[]) => [...list].sort((a, b) =>
  `${a.profile ?? ''}\0${a.method}\0${a.path}`.localeCompare(`${b.profile ?? ''}\0${b.method}\0${b.path}`));

test('explicit --profile routes msg contacts, merged queue, and submit acceptance check to that Cell and refuses unbound queue', async t => {
  let routes: RouteTable = {};
  const st = await fakeStation((s) => {
    const hit = routes[`${s.method} ${s.path}`];
    if (!hit) return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: `${s.method} ${s.path}` }) };
    return typeof hit === 'function' ? hit(s) : hit;
  });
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

  routes = { 'GET /aihub/api/v1/projects/aproj/members': { body: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}' } };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'msg', 'contacts'], {}), {
    code: 0, stdout: '{"contacts":[{"id":"u-aproj","display_name":"Member of aproj"}]}\n', stderr: '',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [req('GET', '/aihub/api/v1/projects/aproj/members', { profile: 'alpha' })]);

  routes = { 'GET /aihub/api/v1/projects/dproj/members': { body: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}' } };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'msg', 'contacts'], {}), {
    code: 0, stdout: '{"contacts":[{"id":"u-dproj","display_name":"Member of dproj"}]}\n', stderr: '',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [req('GET', '/aihub/api/v1/projects/dproj/members', { profile: 'default' })]);

  const aQueueRoutes: RouteTable = {
    'GET /status': { body: statusBody },
    'GET /aihub/api/v1/projects/aproj': { status: 404, body: '404' },
    'GET /aihub/api/v1/work-items?project=aproj': { body: '{"items":[{"id":"wi_aproj","slug":"aproj-1","project":"aproj","status":"queued","goal":"g-a"}]}' },
  };
  routes = aQueueRoutes;
  const qAlpha = await runPf(['--config', cfgPath, '--profile', 'alpha', '--json', 'queue'], {});
  assert.equal(qAlpha.code, 0, qAlpha.stderr);
  assert.equal(qAlpha.stderr, '');
  assert.equal(JSON.parse(qAlpha.stdout).items[0].id, 'wi_aproj');
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/aihub/api/v1/projects/aproj', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items?project=aproj', { profile: 'alpha' }),
    req('GET', '/status'),
    req('GET', '/status'),
  ]);

  routes = { 'GET /profiles': { body: JSON.stringify({ profiles: [], index }) }, ...aQueueRoutes };
  const qCwd = await runPf(['--config', cfgPath, '--json', 'queue'], {}, { cwd: w2 });
  assert.equal(qCwd.code, 0, qCwd.stderr);
  assert.equal(qCwd.stderr, '');
  assert.equal(JSON.parse(qCwd.stdout).items[0].id, 'wi_aproj');
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/profiles'),
    req('GET', '/aihub/api/v1/projects/aproj', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items?project=aproj', { profile: 'alpha' }),
    req('GET', '/status'),
    req('GET', '/status'),
  ]);

  routes = {
    'GET /status': { body: statusBody },
    'GET /aihub/api/v1/projects/dproj': { status: 404, body: '404' },
    'GET /aihub/api/v1/work-items?project=dproj': { body: '{"items":[{"id":"wi_dproj","slug":"dproj-1","project":"dproj","status":"queued","goal":"g-d"}]}' },
  };
  const qDefault = await runPf(['--config', cfgPath, '--profile', 'default', '--json', 'queue'], {}, { cwd: w2 });
  assert.equal(qDefault.code, 0, qDefault.stderr);
  assert.equal(qDefault.stderr, '');
  assert.equal(JSON.parse(qDefault.stdout).items[0].id, 'wi_dproj');
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/aihub/api/v1/projects/dproj', { profile: 'default' }),
    req('GET', '/aihub/api/v1/work-items?project=dproj', { profile: 'default' }),
    req('GET', '/status'),
    req('GET', '/status'),
  ]);

  routes = {};
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'beta', 'queue'], {}), {
    code: 1,
    stdout: '',
    stderr: 'pf: queue: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), []);

  routes = {
    'GET /workflow/status': { body: '{"runs":[]}' },
    'GET /status': { body: statusBody },
    'GET /aihub/api/v1/work-items/wi_aproj': {
      body: JSON.stringify({
        id: 'wi_aproj', slug: 'aproj-1', project: 'aproj', status: 'queued',
        bundle_name: 'devuser', content: 'no acceptance here', goal: 'w18 submit',
      }),
    },
    'POST /jobs/wi_aproj/claim': { body: '{"accepted":true}' },
  };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'alpha', 'submit', 'wi_aproj'], inSession), {
    code: 0, stdout: 'submitted aproj-1 (accepted by the local daemon)\n', stderr: '',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/workflow/status', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items/wi_aproj', { profile: 'alpha' }),
    req('GET', '/status'),
    req('GET', '/status'),
    req('POST', '/jobs/wi_aproj/claim', { profile: 'alpha', body: { origin: { owner: 'u-a' }, priority: 'normal' } }),
  ]);
});

test('shared workspace queries exact per-Cell project sets for msg contacts, task list, and queue, and narrows to one Cell with --project', async t => {
  let routes: RouteTable = {};
  const st = await fakeStation((s) => {
    const hit = routes[`${s.method} ${s.path}`];
    if (!hit) return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: `${s.method} ${s.path}` }) };
    return typeof hit === 'function' ? hit(s) : hit;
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

  const profilesRoute: RouteTable = { 'GET /profiles': { body: JSON.stringify({ profiles: null, index }) } };
  const invoke = (...args: string[]) => runPf(['--config', cfgPath, ...args], {}, { cwd: shared });

  const contactReqs = sortReqs([
    req('GET', '/profiles'),
    req('GET', '/aihub/api/v1/projects/a1/members', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/projects/a2/members', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/projects/a3/members', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/projects/b1/members', { profile: 'beta' }),
  ]);
  routes = {
    ...profilesRoute,
    'GET /aihub/api/v1/projects/a1/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/a2/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/a3/members': { body: '{"contacts":[{"id":"u1","display_name":"alpha user"}]}' },
    'GET /aihub/api/v1/projects/b1/members': { body: '{"contacts":[{"id":"u1","display_name":"beta user"}]}' },
  };
  assert.deepEqual(await invoke('msg', 'contacts'), {
    code: 0, stdout: 'CELL   ID  NAME\n-----  --  ----------\nalpha  u1  alpha user\nbeta   u1  beta user\n', stderr: '',
  });
  assert.deepEqual(sortReqs(takeRequests(st, { profile: true })), contactReqs);

  const contactsJson = await invoke('--json', 'msg', 'contacts');
  assert.equal(contactsJson.code, 0, contactsJson.stderr);
  assert.deepEqual(JSON.parse(contactsJson.stdout), {
    contacts: [{ id: 'u1', display_name: 'alpha user', cell: 'alpha' }, { id: 'u1', display_name: 'beta user', cell: 'beta' }],
  });
  assert.deepEqual(sortReqs(takeRequests(st, { profile: true })), contactReqs);

  const taskReqs = [
    req('GET', '/profiles'),
    req('GET', '/task/list', { profile: 'alpha' }),
    req('GET', '/task/list', { profile: 'beta' }),
  ];
  routes = {
    ...profilesRoute,
    'GET /task/list': s => {
      const p = String(s.headers['x-pf-profile'] ?? '');
      return { body: JSON.stringify({ tasks: [{ id: `task_${p}`, spec: { project: `p-${p}` }, state: 'running' }] }) };
    },
  };
  const tasks = await invoke('task', 'list');
  assert.equal(tasks.code, 0, tasks.stderr);
  assert.match(tasks.stdout, /^CELL {3}ID {10}PROJECT {2}STATE {4}AGE\n/);
  assert.match(tasks.stdout, /\nalpha  task_alpha  p-alpha  running  /);
  assert.match(tasks.stdout, /\nbeta {3}task_beta {3}p-beta {3}running  /);
  assert.deepEqual(takeRequests(st, { profile: true }), taskReqs);

  const tasksJson = await invoke('--json', 'task', 'list');
  assert.equal(tasksJson.code, 0, tasksJson.stderr);
  assert.deepEqual(JSON.parse(tasksJson.stdout).tasks.map((r: { id: string; cell: string }) => [r.id, r.cell]),
    [['task_alpha', 'alpha'], ['task_beta', 'beta']]);
  assert.deepEqual(takeRequests(st, { profile: true }), taskReqs);

  const queueReqs = [
    req('GET', '/profiles'),
    req('GET', '/aihub/api/v1/projects/a1', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items?project=a1', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/projects/a2', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items?project=a2', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/projects/a3', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items?project=a3', { profile: 'alpha' }),
    req('GET', '/status'),
    req('GET', '/status'),
    req('GET', '/aihub/api/v1/projects/b1', { profile: 'beta' }),
    req('GET', '/aihub/api/v1/work-items?project=b1', { profile: 'beta' }),
    req('GET', '/status'),
    req('GET', '/status'),
  ];
  routes = {
    ...profilesRoute,
    'GET /status': { body: '{}' },
    'GET /aihub/api/v1/projects/a1': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/a2': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/a3': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/projects/b1': { body: '{"status":"active"}' },
    'GET /aihub/api/v1/work-items?project=a1': { body: '{"items":[{"id":"wi_a1","slug":"a1#1","project":"a1","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=a2': { body: '{"items":[{"id":"wi_a2","slug":"a2#1","project":"a2","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=a3': { body: '{"items":[{"id":"wi_a3","slug":"a3#1","project":"a3","status":"queued","goal":"g-alpha"}]}' },
    'GET /aihub/api/v1/work-items?project=b1': { body: '{"items":[{"id":"wi_b1","slug":"b1#1","project":"b1","status":"queued","goal":"g-beta"}]}' },
  };
  const q = await invoke('queue');
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /^4 work item\(s\) across Cells alpha, beta\nCELL   SLUG  PROJECT  STATUS/);
  assert.match(q.stdout, /\nalpha  a1#1  a1/);
  assert.match(q.stdout, /\nalpha  a2#1  a2/);
  assert.match(q.stdout, /\nalpha  a3#1  a3/);
  assert.match(q.stdout, /\nbeta   b1#1  b1/);
  assert.deepEqual(takeRequests(st, { profile: true }), queueReqs);

  const qjRes = await invoke('--json', 'queue');
  assert.equal(qjRes.code, 0, qjRes.stderr);
  const qj = JSON.parse(qjRes.stdout);
  assert.equal(qj.total, 4);
  assert.deepEqual(qj.items.map((it: { slug: string; cell: string }) => [it.slug, it.cell]),
    [['a1#1', 'alpha'], ['a2#1', 'alpha'], ['a3#1', 'alpha'], ['b1#1', 'beta']]);
  assert.deepEqual(takeRequests(st, { profile: true }), queueReqs);

  routes = {
    ...profilesRoute,
    'GET /status': { body: '{}' },
    'GET /aihub/api/v1/work-items?project=b1': { body: '{"items":[{"id":"wi_b1","slug":"b1#1","project":"b1","status":"queued","goal":"g-beta"}]}' },
  };
  const narrow = await invoke('queue', '--project', 'b1');
  assert.deepEqual(narrow, {
    code: 0,
    stdout: '1 work item(s)\nSLUG  PROJECT  STATUS  SESSION  PRIORITY  BUNDLE  GOAL\n----  -------  ------  -------  --------  ------  ------\nb1#1  b1       queued  -                  -       g-beta\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/profiles'),
    req('GET', '/aihub/api/v1/work-items?project=b1', { profile: 'beta' }),
    req('GET', '/status'),
    req('GET', '/status'),
  ]);
});

test('shared cwd routes every verb by named project or ref, refuses ambiguity, and lets --profile override', async t => {
  let routes: RouteTable = {};
  const st = await fakeStation((s) => {
    const hit = routes[`${s.method} ${s.path}`];
    if (!hit) return { status: 599, body: JSON.stringify({ code: 'TEST-UNEXPECTED', detail: `${s.method} ${s.path}` }) };
    return typeof hit === 'function' ? hit(s) : hit;
  });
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
  const profiles: Answer = { body: JSON.stringify({ profiles: null, index: sharedIndex }) };
  const cfgPath = join(root, 'config.toml');
  const cfg = configFile(cfgPath);
  await cfg.update('host', { socket: st.socket }, cfg.read('host'));
  for (const hub of ['alpha', 'beta']) await cfg.update({ hub }, { server: `https://${hub}.invalid` }, cfg.read({ hub }));
  await cfg.update({ workspace: shared }, { name: 'shared', project: { a1: { hub: 'alpha' }, a2: { hub: 'alpha' }, b1: { hub: 'beta' } } }, cfg.read({ workspace: shared }));
  await cfg.update({ workspace: extra }, { name: 'extra', project: { a3: { hub: 'alpha' } } }, cfg.read({ workspace: extra }));

  const emptyDetail = '\n ()\n  status:    (priority )\n  project:  \n  goal:     \n  bundle:   -\n  created:  \n';
  const emptyQueue = '0 work item(s)\nSLUG  PROJECT  STATUS  SESSION  PRIORITY  BUNDLE  GOAL\n----  -------  ------  -------  --------  ------  ----\n';
  const routed: readonly { argv: string[]; routes: RouteTable; reqs: TakenRequest[]; stdout: string }[] = [
    {
      argv: ['submit', 'a1#3'],
      routes: { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /profiles': profiles, 'GET /aihub/api/v1/work-items/a1%233': { body: '{}' }, 'POST /jobs/a1%233/claim': { body: '{}' } },
      reqs: [req('GET', '/workflow/status'), req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/a1%233', { profile: 'alpha' }), req('POST', '/jobs/a1%233/claim', { profile: 'alpha', body: { priority: 'normal' } })],
      stdout: '{}\n',
    },
    {
      argv: ['watch', 'b1#2', '--once'],
      routes: { 'GET /profiles': profiles, 'GET /jobs/b1%232/watch?after=0': { body: '{}' }, 'GET /aihub/api/v1/work-items/b1%232/notes': { status: 503, body: '{"code":"DAEMON-503","detail":"down"}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/jobs/b1%232/watch?after=0', { profile: 'beta' }), req('GET', '/aihub/api/v1/work-items/b1%232/notes', { profile: 'beta' })],
      stdout: 'work item:  \nstatus:     queued/preparing\nnote:       this daemon holds nothing for the work item yet (queued/preparing, or not submitted here)\nnotes:      unavailable (DAEMON-503: down)\n',
    },
    {
      argv: ['cancel', 'a2-7'],
      routes: { 'GET /profiles': profiles, 'POST /jobs/a2-7/cancel': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/jobs/a2-7/cancel', { profile: 'alpha' })],
      stdout: 'cancelled  (status )\n',
    },
    {
      argv: ['answer', 'b1#5', '--text', 'ok', '--by', 'u'],
      routes: { 'GET /profiles': profiles, 'POST /jobs/b1%235/answer': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/jobs/b1%235/answer', { profile: 'beta', body: { answer_text: 'ok', answered_by: 'u' } })],
      stdout: 'message recorded for step  (dispatch 0, at ): accepted by the step process; delivery confirmation pending for this dispatch\n',
    },
    {
      argv: ['pause', 'a1#3'],
      routes: { 'GET /profiles': profiles, 'POST /jobs/a1%233/pause': { body: '{"outcome":"sealed","status":"paused","work_item_id":"wi_a3"}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/jobs/a1%233/pause', { profile: 'alpha' })],
      stdout: 'pause requested for a1#3 (parked until resumed)\n',
    },
    {
      argv: ['resume', 'b1#3'],
      routes: { 'GET /profiles': profiles, 'POST /jobs/b1%233/resume-paused': { body: '{"outcome":"session_attached","resumed":true,"work_item_id":"wi_b3"}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/jobs/b1%233/resume-paused', { profile: 'beta', body: {} })],
      stdout: 'resumed b1#3\n',
    },
    {
      argv: ['wrap', 'a2#9'],
      routes: { 'GET /profiles': profiles, 'POST /jobs/a2%239/wrap': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/jobs/a2%239/wrap', { profile: 'alpha', body: { reason: 'wrap' } })],
      stdout: 'wrap requested for a2#9\n',
    },
    {
      argv: ['override', 'b1#3'],
      routes: { 'GET /profiles': profiles, 'GET /jobs/b1%233/overrides': { body: '{}' }, 'GET /jobs/b1%233/params': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/jobs/b1%233/overrides', { profile: 'beta' }), req('GET', '/jobs/b1%233/params', { profile: 'beta' })],
      stdout: 'work item:  \nposture:    \n',
    },
    {
      argv: ['override', 'a1#3'],
      routes: { 'GET /profiles': profiles, 'GET /jobs/a1%233/overrides': { body: '{}' }, 'GET /jobs/a1%233/params': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/jobs/a1%233/overrides', { profile: 'alpha' }), req('GET', '/jobs/a1%233/params', { profile: 'alpha' })],
      stdout: 'work item:  \nposture:    \n',
    },
    {
      argv: ['file', 'show', 'b1#1'],
      routes: { 'GET /profiles': profiles, 'GET /aihub/api/v1/work-items/b1%231': { body: '{}' }, 'GET /aihub/api/v1/work-items/b1%231/dependencies': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/b1%231', { profile: 'beta' }), req('GET', '/aihub/api/v1/work-items/b1%231/dependencies', { profile: 'beta' })],
      stdout: `${emptyDetail}  dependencies:\n    after:  -\n    before: -\n`,
    },
    {
      argv: ['file', 'edit', 'a1#1', '--goal', 'g'],
      routes: { 'GET /profiles': profiles, 'PATCH /aihub/api/v1/work-items/a1%231': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('PATCH', '/aihub/api/v1/work-items/a1%231', { profile: 'alpha', body: { goal: 'g' } })],
      stdout: emptyDetail,
    },
    {
      argv: ['queue', '--project', 'b1'],
      routes: { 'GET /profiles': profiles, 'GET /aihub/api/v1/work-items?project=b1': { body: '{}' }, 'GET /status': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items?project=b1', { profile: 'beta' }), req('GET', '/status'), req('GET', '/status')],
      stdout: emptyQueue,
    },
    {
      argv: ['queue', '--project', 'a3'],
      routes: { 'GET /profiles': profiles, 'GET /aihub/api/v1/work-items?project=a3': { body: '{}' }, 'GET /status': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items?project=a3', { profile: 'alpha' }), req('GET', '/status'), req('GET', '/status')],
      stdout: emptyQueue,
    },
    {
      argv: ['recall', '--project', 'a1', 'needle'],
      routes: { 'GET /profiles': profiles, 'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=a1&q=needle': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=a1&q=needle', { profile: 'alpha' })],
      stdout: '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n',
    },
    {
      argv: ['remember', '--project', 'b1', '--type', 'fact.x', 'body'],
      routes: { 'GET /profiles': profiles, 'POST /aihub/api/v1/memories': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/aihub/api/v1/memories', { profile: 'beta', body: { project: 'b1', type: 'fact.x', content: 'body', visibility: 'project' } })],
      stdout: '',
    },
    {
      argv: ['file', 'create', '--project', 'a2', '--goal', 'g'],
      routes: { 'GET /profiles': profiles, 'POST /aihub/api/v1/work-items': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('POST', '/aihub/api/v1/work-items', { profile: 'alpha', body: { project: 'a2', goal: 'g' } })],
      stdout: emptyDetail,
    },
    {
      argv: ['ops', 'end-session', 'b1#4', '--reason', 'stuck'],
      routes: { 'GET /profiles': profiles, 'GET /aihub/api/v1/work-items/b1%234': { body: '{}' }, 'POST /aihub/api/v1/work-items/b1%234/force-end-session': { body: '{}' } },
      reqs: [req('GET', '/profiles'), req('GET', '/aihub/api/v1/work-items/b1%234', { profile: 'beta' }), req('POST', '/aihub/api/v1/work-items/b1%234/force-end-session', { profile: 'beta', body: { reason: 'stuck' } })],
      stdout: 'ended the session of b1#4; it is ready again — claim it on any daemon with `pf submit b1#4`\n  the previous holder is fenced (its secret no longer matches)\n',
    },
  ];
  for (const row of routed) {
    routes = row.routes;
    assert.deepEqual(await runPf(['--config', cfgPath, ...row.argv], inSession, { cwd: shared }), { code: 0, stdout: row.stdout, stderr: '' }, row.argv.join(' '));
    assert.deepEqual(takeRequests(st, { profile: true }), row.reqs, `${row.argv.join(' ')} requests`);
  }

  const refusals: readonly [string[], RouteTable, TakenRequest[], RegExp][] = [
    [['submit', 'wi_x'], { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /profiles': profiles }, [req('GET', '/workflow/status'), req('GET', '/profiles')], /^pf: DAEMON-400: .*is a workspace of 2 Cells .*names no project/],
    [['watch', 'wi_x', '--once'], { 'GET /profiles': profiles }, [req('GET', '/profiles')], /^pf: DAEMON-400: .*is a workspace of 2 Cells .*names no project/],
    [['queue', '--project', 'ghost'], { 'GET /profiles': profiles }, [req('GET', '/profiles')], /^pf: DAEMON-400: .*project "ghost" picks none of them/],
    [['file', 'create', '--goal', 'g'], { 'GET /profiles': profiles }, [req('GET', '/profiles')], /^pf: file create: --project is required — the working directory .*is a workspace of 2 Cells mapping 3 project\(s\) there/],
  ];
  for (const [argv, rmap, expectedReqs, errMatch] of refusals) {
    routes = rmap;
    const r = await runPf(['--config', cfgPath, ...argv], inSession, { cwd: shared });
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.stdout, '', argv.join(' '));
    assert.match(r.stderr, errMatch, argv.join(' '));
    assert.deepEqual(takeRequests(st, { profile: true }), expectedReqs, `${argv.join(' ')} requests`);
  }

  routes = { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /aihub/api/v1/work-items/wi_x': { body: '{}' }, 'POST /jobs/wi_x/claim': { body: '{}' } };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'beta', 'submit', 'wi_x'], inSession, { cwd: shared }), { code: 0, stdout: '{}\n', stderr: '' });
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/workflow/status', { profile: 'beta' }),
    req('GET', '/aihub/api/v1/work-items/wi_x', { profile: 'beta' }),
    req('POST', '/jobs/wi_x/claim', { profile: 'beta', body: { priority: 'normal' } }),
  ]);

  routes = { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /profiles': { status: 500, body: '{"code":"DAEMON-500","detail":"index unreadable"}' } };
  const closed = await runPf(['--config', cfgPath, 'submit', 'wi_x'], inSession);
  assert.equal(closed.code, 1);
  assert.equal(closed.stdout, '');
  assert.match(closed.stderr, /^pf: DAEMON-410: .*GET \/profiles: DAEMON-500: index unreadable/);
  assert.deepEqual(takeRequests(st, { profile: true }), [req('GET', '/workflow/status'), req('GET', '/profiles')]);

  routes = { 'GET /workflow/status': { body: '{"runs":[]}' }, 'GET /aihub/api/v1/work-items/wi_x': { body: '{}' }, 'POST /jobs/wi_x/claim': { body: '{}' } };
  assert.deepEqual(await runPf(['--config', cfgPath, '--profile', 'alpha', 'submit', 'wi_x'], inSession), { code: 0, stdout: '{}\n', stderr: '' });
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/workflow/status', { profile: 'alpha' }),
    req('GET', '/aihub/api/v1/work-items/wi_x', { profile: 'alpha' }),
    req('POST', '/jobs/wi_x/claim', { profile: 'alpha', body: { priority: 'normal' } }),
  ]);

  const inferCfgPath = join(root, 'infer.toml');
  const inferCfg = configFile(inferCfgPath);
  await inferCfg.update('host', { socket: st.socket }, inferCfg.read('host'));
  for (const hub of ['alpha', 'beta']) await inferCfg.update({ hub }, { server: `https://${hub}.invalid` }, inferCfg.read({ hub }));
  await inferCfg.update({ workspace: shared }, { name: 'shared', project: { only: { hub: 'alpha' } } }, inferCfg.read({ workspace: shared }));

  routes = {
    'GET /profiles': { body: JSON.stringify({ profiles: null, index: [{ profile: 'alpha', workspace: shared, projects: ['only'] }, { profile: 'beta', workspace: shared, projects: [] }] }) },
    'POST /aihub/api/v1/work-items': { body: '{}' },
  };
  assert.deepEqual(await runPf(['--config', inferCfgPath, 'file', 'create', '--goal', 'g'], {}, { cwd: shared }), { code: 0, stdout: emptyDetail, stderr: '' });
  assert.deepEqual(takeRequests(st, { profile: true }), [
    req('GET', '/profiles'),
    req('POST', '/aihub/api/v1/work-items', { profile: 'alpha', body: { project: 'only', goal: 'g' } }),
  ]);
});
