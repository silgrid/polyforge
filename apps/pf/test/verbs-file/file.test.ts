import { stationCarrier as workCalls } from '@polyforge/execution';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, decode, go, marshal } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import { newProxyClient, udsTransport } from '../../src/transport/index.ts';
import { fileShow } from '@polyforge/workitem';
import { attrsFromFlags } from '../../src/verbs/file/create.ts';
import { cannedWI, noIndex, runPf, scratch, fakeStation, takeRequests, writeDevelopLane, type Seen, type TakenRequest } from '../helpers.ts';

const hint = 'file create: bundle steps: develop = build -> review -> sync -> verification -> publish -> merge; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n';
const route = (s: Seen): string => `${s.method} ${s.path}`;

test('file create --stdin: the advisory and the analysis notice on stderr, the stdin body filed as given (Go TestFileCreateAcceptanceCarrierStdin)', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const lanes = writeDevelopLane(join(sc.dir, 'lanes'));
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm-c', workflows_dir: lanes, custom_workflows_dir: join(sc.dir, 'custom-workflows'), jobs: [], queue: {} }) },
    'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI },
  });
  try {
    const stdin = '{"project":"polyforge","goal":"ship it","bundle_name":"develop","content":"acceptance: a new e2e scenario"}';
    const r = await runPf(['file', 'create', '--stdin'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, hint);
    assert.ok(r.stdout.startsWith('\npf-42 (wi_abc)\n  status:   ready (priority normal)\n'), r.stdout);
    assert.deepEqual(st.seen.map(route), ['GET /profiles', 'GET /status', 'POST /aihub/api/v1/work-items', 'GET /status']);
    const create = st.seen[2]!;
    assert.equal(create.body, '{"project":"polyforge","goal":"ship it","content":"acceptance: a new e2e scenario","bundle_name":"develop"}');
    assert.equal(create.headers['x-pf-profile'], 'default');
    st.seen.length = 0;
    const j = await runPf(['--json', 'file', 'create', '--stdin'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { stdin });
    assert.equal(j.code, 0, j.stderr);
    assert.equal(j.stdout, cannedWI + '\n');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file edit --stdin: a body that is no object is refused in plain words, nothing sent', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  try {
    for (const [stdin, got] of [['[]', 'an array'], ['"x"', 'a string'], ['1', 'a number'], ['true', 'a boolean']]) {
      assert.deepEqual(await runPf(['file', 'edit', 'wi_x', '--stdin'], sc.env, { stdin }), { code: 1, stdout: '', stderr: `pf: stdin JSON: expected an object, got ${got}\n` });
    }
  } finally {
    sc.cleanup();
  }
});

test('file create --stdin: repo_inventory_base is refused before anything is sent; null or [] passes and is never sent', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['file', 'create', '--stdin'], env, { stdin: '{"project":"polyforge","goal":"g","repo_inventory_base":[{"name":"a"}]}' });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: "pf: stdin JSON: repo_inventory_base is not supported; omit it (the work machine clones each repo's default branch)\n" });
    assert.equal(st.seen.length, 0);
    for (const base of ['null', '[]']) {
      st.seen.length = 0;
      const ok = await runPf(['file', 'create', '--stdin'], env, { stdin: `{"project":"polyforge","goal":"g","repo_inventory_base":${base}}` });
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(st.seen.find((s) => s.method === 'POST')!.body, '{"project":"polyforge","goal":"g"}');
    }
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file create: a --stdin repo_inventory passes through verbatim; beside --repo it is refused after the placement check', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const stdin = '{"project":"polyforge","goal":"g","repo_inventory":[ {"name":"x","url":"u"} ]}';
    const ok = await runPf(['file', 'create', '--stdin'], env, { stdin });
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(st.seen[1]!.body, '{"project":"polyforge","goal":"g","repo_inventory":[{"name":"x","url":"u"}]}');
    st.seen.length = 0;
    const r = await runPf(['file', 'create', '--stdin', '--repo', 'y'], env, { stdin });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: file create: --repo cannot be combined with a --stdin body that carries repo_inventory; declare the repos in one place\n' });
    assert.deepEqual(st.seen.map(route), ['GET /profiles']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file create --content: "-" reads stdin (nothing left after --stdin), "@path" a file from the working directory, a missing one is named', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const posted = (): string => st.seen.find((s) => s.method === 'POST')!.body;
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--content', '-'], env, { stdin: 'body <text>\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), '{"project":"polyforge","goal":"g","content":"body <text>\\n"}');
    st.seen.length = 0;
    r = await runPf(['file', 'create', '--stdin', '--content', '-'], env, { stdin: '{"project":"polyforge","goal":"g"}' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), '{"project":"polyforge","goal":"g","content":""}');
    st.seen.length = 0;
    const dir = join(sc.dir, 'here');
    mkdirSync(dir);
    writeFileSync(join(dir, 'note.md'), 'from a file');
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--content', '@note.md'], env, { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), '{"project":"polyforge","goal":"g","content":"from a file"}');
    st.seen.length = 0;
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--content', '@nope.md'], env, { cwd: dir });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: open nope.md: no such file or directory\n' });
    assert.deepEqual(st.seen.map(route), ['GET /profiles']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file edit --stdin: the stdin object less its id is the PATCH body; its id names the work item unless one is given', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'PATCH /aihub/api/v1/work-items/wi_9': { status: 200, body: cannedWI },
    'PATCH /aihub/api/v1/work-items/wi_1': { status: 200, body: cannedWI },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const stdin = '{"waiting_on":null,"id":"wi_9","labels":["x"],"goal":"g2"}';
    let r = await runPf(['file', 'edit', '--stdin'], env, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.slice(1).map((s) => [route(s), s.body]), [['PATCH /aihub/api/v1/work-items/wi_9', '{"waiting_on":null,"labels":["x"],"goal":"g2"}']]);
    st.seen.length = 0;
    r = await runPf(['file', 'edit', 'wi_1', '--stdin', '--priority', 'high'], env, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.slice(1).map((s) => [route(s), s.body]), [['PATCH /aihub/api/v1/work-items/wi_1', '{"waiting_on":null,"labels":["x"],"goal":"g2","priority":"high"}']]);
    st.seen.length = 0;
    r = await runPf(['file', 'edit', '--stdin'], env, { stdin: '{"goal":"g"}' });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: file edit: work item id required\n' });
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file comment writes the thread, the ticket butler the automatic records', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const written = '{"id":"cmt_2","author":"usr_1","author_name":"林","ai_drafted":true,"body":"line1\\nline2","reply_to":"cmt_1","created_at":"2026-10-01T00:00:00Z"}';
  const record = '{"id":"wic_2","author":"usr_1","body":"line1\\nline2","reply_to":"wic_1","created_at":"2026-10-01T00:00:00Z"}';
  const st = await fakeStation({ 'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items/pf%231/thread': { status: 201, body: written },
    'POST /aihub/api/v1/work-items/pf%231/comments': { status: 201, body: record } });
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  try {
    assert.deepEqual(await runPf(['file', 'comment', 'pf#1', '--body', '-', '--reply-to', 'cmt_1'], env, { stdin: 'line1\nline2' }), {
      code: 0,
      stdout: '\ncomment cmt_2\n  author:   林 (AI-drafted)\n  created:  2026-10-01T00:00:00Z\n  reply-to: cmt_1\n  body:\n    line1\n    line2\n',
      stderr: '',
    });
    assert.equal(st.seen.at(-1)!.body, '{"body":"line1\\nline2","reply_to":"cmt_1","ai_drafted":true}');
    assert.deepEqual(await runPf(['file', 'comment', 'pf#1', '--body', 'line1\nline2', '--reply-to', 'wic_1'], { ...env, PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'test' }), {
      code: 0,
      stdout: '\ncomment wic_2\n  author:   usr_1\n  created:  2026-10-01T00:00:00Z\n  reply-to: wic_1\n  body:\n    line1\n    line2\n',
      stderr: '',
    });
    assert.equal(st.seen.at(-1)!.path, '/aihub/api/v1/work-items/pf%231/comments');
    assert.equal(st.seen.at(-1)!.body, '{"body":"line1\\nline2","reply_to":"wic_1"}');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file show lists comments: apart from auto records:', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const wi = { ...JSON.parse(cannedWI),
    comments: [{ id: 'wic_1', author: 'usr_1', body: '[ledgerSeq=3] build done', created_at: '2026-10-01T00:01:00Z' }],
    thread: [{ id: 'cmt_1', author: 'usr_2', author_name: '林', body: '改手机吗？', created_at: '2026-10-01T00:02:00Z' },
      { id: 'cmt_2', author: 'usr_1', author_name: '王', ai_drafted: true, body: '改\n已写进验收', reply_to: 'cmt_1', created_at: '2026-10-01T00:03:00Z' }] };
  const show = (body: unknown) => ({ 'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/wi_abc': { status: 200, body: JSON.stringify(body) },
    'GET /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{"blocked_by":[],"blocking":[]}' } });
  const run = async (body: unknown, ...flags: string[]) => {
    const st = await fakeStation(show(body));
    try { return await runPf([...flags, 'file', 'show', 'wi_abc'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }); } finally { await st.close(); }
  };
  try {
    const { stdout } = await run(wi);
    assert.ok(stdout.includes('  comments: 2\n' +
      '    cmt_1  2026-10-01T00:02:00Z  林\n      改手机吗？\n' +
      '    cmt_2  2026-10-01T00:03:00Z  王 (AI-drafted)  reply-to cmt_1\n      改\n      已写进验收\n' +
      '  auto records: 1\n    wic_1  2026-10-01T00:01:00Z\n      [ledgerSeq=3] build done\n  dependencies:\n'), stdout);
    const json = JSON.parse((await run(wi, '--json')).stdout);
    assert.deepEqual([json.thread, json.comments], [wi.thread, wi.comments]);
    assert.doesNotMatch((await run({ ...wi, comments: [], thread: [] })).stdout, /comments:|auto records:/);
  } finally {
    sc.cleanup();
  }
});

test('file show names the Jira issue', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const url = 'https://example.atlassian.net/browse/PLAT-128';
  const run = async (jira: object | undefined, ...flags: string[]) => {
    const body = JSON.stringify({ ...JSON.parse(cannedWI), jira });
    const st = await fakeStation({ 'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/wi_abc': { status: 200, body },
      'GET /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{}' } });
    try { return (await runPf([...flags, 'file', 'show', 'wi_abc'], { ...sc.env, PF_DAEMON_SOCKET: st.socket })).stdout; } finally { await st.close(); }
  };
  try {
    for (const [jira, line] of [
      [{ key: 'PLAT-128', url, error: '' }, `PLAT-128 ${url}`],
      [{ key: '', url: '', error: '' }, '正在建'],
      [{ key: '', url: '', error: '连不上 Jira' }, '还没建成：连不上 Jira'],
      [{ key: 'PLAT-128', url, error: '没有直接到「完成」类的流转' }, `PLAT-128 ${url} 没写进去：没有直接到「完成」类的流转`],
    ] as const) assert.ok((await run(jira)).includes(`\n  bundle:   -\n  jira:     ${line}\n`), line);
    assert.doesNotMatch(await run(undefined), /jira/);
    const issue = { key: 'PLAT-128', url, error: '' };
    assert.deepEqual(JSON.parse(await run(issue, '--json')).jira, issue);
    assert.equal(marshal(cli.WIView, decode(cli.WIView, JSON.stringify({ jira: issue }))).includes(`"jira":${JSON.stringify(issue)}`), true);
  } finally {
    sc.cleanup();
  }
});

test('file jira prints what Jira holds', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const body = '{"key":"PLAT-128","url":"https://example.atlassian.net/browse/PLAT-128","status":"To Do","title":"改按钮","body":"做什么：改","assignee":"","priority":"Medium","updated_at":"2026-12-28T03:00:00Z","comments":[{"author":"李四","created_at":"2026-12-28T02:00:00Z","text":"颜色再深一点"}]}';
  const st = await fakeStation({ 'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf%231/jira': { status: 200, body },
    'GET /aihub/api/v1/work-items/pf%232/jira': { status: 409, body: '{"code":"CORE-409","detail":"你还没连接 Jira，先在设置里连接","extra":{"reason":"JIRA"}}' } });
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  try {
    for (const args of [['file', 'jira', 'pf#1'], ['--json', 'file', 'jira', 'pf#1']]) assert.deepEqual(await runPf(args, env), { code: 0, stdout: body + '\n', stderr: '' });
    const refused = await runPf(['file', 'jira', 'pf#2'], env);
    assert.deepEqual([refused.code, refused.stdout], [1, '']);
    assert.match(refused.stderr, /你还没连接 Jira，先在设置里连接/);
    assert.match((await runPf(['file', 'jira'], env)).stderr, /file jira: expected exactly one work item id/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('ops: called with an OpContext alone (the station’s direct call) — the body byte for byte; the analysis request never throws', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const body = '{ "id" : "wi_1",  "slug":"pf#1" }';
  const st = await fakeStation({ 'GET /aihub/api/v1/work-items/pf%231': { status: 200, body } });
  try {
    const ctx = (socket: string): OpContext => ({
      hub: newProxyClient(socket, ''), engine: udsTransport({ socket }), ...workCalls, profile: '', identity: { user: '', step: '', task: '' },
      env: {}, cwd: sc.dir, now: () => new Date(),
    });
    const r = await fileShow(ctx(st.socket), { ref: 'pf#1', deps: false });
    assert.equal(r.wi.toString('utf8'), body);
    assert.equal(r.deps, null);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file show --events: asks AIHub for the event history; --json is the body as is, the human face lists the events after the record', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const withEvents = JSON.stringify({
    ...JSON.parse(cannedWI),
    attrs: {
      events: [
        { id: 1, created_at: '2026-10-01T00:00:00Z', actor: 'usr_1', type: 'work_item_filed', payload: {} },
        { id: 2, created_at: '2026-10-01T00:05:00Z', type: 'session_ended', payload: { status: 'done', note: 'ok' } },
      ],
    },
  });
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/wi_abc?include=events': { status: 200, body: withEvents },
    'GET /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{}' },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const j = await runPf(['--json', 'file', 'show', 'wi_abc', '--events'], env);
    assert.equal(j.code, 0, j.stderr);
    assert.equal(j.stdout, withEvents + '\n');
    const h = await runPf(['file', 'show', '--events', 'wi_abc'], env);
    assert.equal(h.code, 0, h.stderr);
    assert.ok(h.stdout.endsWith(
      '  dependencies:\n    after:  -\n    before: -\n' +
      '  events: 2\n' +
      '    2026-10-01T00:00:00Z  work_item_filed  usr_1\n' +
      '    2026-10-01T00:05:00Z  session_ended  -  {"status":"done","note":"ok"}\n',
    ), h.stdout);
    assert.deepEqual(st.seen.map(route).filter((r) => r.includes('work-items')), [
      'GET /aihub/api/v1/work-items/wi_abc?include=events',
      'GET /aihub/api/v1/work-items/wi_abc?include=events',
      'GET /aihub/api/v1/work-items/wi_abc/dependencies',
    ]);
    st.seen.length = 0;
    const plain = await runPf(['--json', 'file', 'show', 'wi_abc'], env);
    assert.equal(plain.code, 1);
    assert.deepEqual(st.seen.map(route).filter((r) => r.includes('work-items')), ['GET /aihub/api/v1/work-items/wi_abc']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('attrsFromFlags: dotted paths nest and merge, a "__proto__" segment stays an own key of the map', { timeout: 5_000 }, () => {
  const attrs = attrsFromFlags([{ key: 'split.origin', value: '"X"' }, { key: 'split.n', value: '2' }, { key: '__proto__.x', value: 'true' }, { key: 'plain', value: 'not json' }]);
  assert.equal(marshal(go.map(go.any), attrs), '{"split":{"origin":"X","n":2},"__proto__":{"x":true},"plain":"not json"}');
  assert.equal(Object.getPrototypeOf(attrs), Object.prototype);
});

test('file create and edit keep --milestone verbatim without querying or redirecting past any cutoff', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const created = JSON.stringify({ id: 'wi_m1', slug: 'polyforge#10', project: 'polyforge', goal: 'kept', status: 'draft', priority: 'normal', milestone: 'v2', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' });
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': { status: 200, body: created },
    'PATCH /aihub/api/v1/work-items/wi_m1': { status: 200, body: created },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r1 = await runPf(['--json', 'file', 'create', '--project', 'polyforge', '--goal', 'kept', '--milestone', 'v2'], env);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stderr, '');
    const post = st.seen.find((s) => s.method === 'POST' && s.path === '/aihub/api/v1/work-items');
    assert.equal(JSON.parse(post!.body).milestone, 'v2');
    const r2 = await runPf(['--json', 'file', 'edit', 'wi_m1', '--milestone', 'v2'], env);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stderr, '');
    const patch = st.seen.find((s) => s.method === 'PATCH' && s.path === '/aihub/api/v1/work-items/wi_m1');
    assert.equal(JSON.parse(patch!.body).milestone, 'v2');
    assert.equal(st.seen.some((s) => s.method === 'GET' && s.path.includes('/work-items')), false);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

const cannedDetail = '\npf-42 (wi_abc)\n  status:   ready (priority normal)\n  project:  polyforge\n  goal:     the goal\n  labels:   a\n  bundle:   -\n  created:  2026-10-01T00:00:00Z\n';
const getProfiles: TakenRequest = { method: 'GET', path: '/profiles' };
const getStatus: TakenRequest = { method: 'GET', path: '/status' };

test('file edit --parent detaches with empty string, refuses re-parenting locally, and surfaces conflict reasons', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  let patchAnswer = { status: 200, body: cannedWI };
  const st = await fakeStation({ 'GET /profiles': noIndex, 'PATCH /aihub/api/v1/work-items/pf-42': () => patchAnswer });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const detachReq: TakenRequest = { method: 'PATCH', path: '/aihub/api/v1/work-items/pf-42', body: { parent_id: null } };
  assert.deepEqual(await runPf(['file', 'edit', 'pf-42', '--parent', ''], env), { code: 0, stdout: cannedDetail, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, detachReq]);
  assert.deepEqual(await runPf(['file', 'edit', 'pf-42', '--parent', 'pf-7'], env), { code: 1, stdout: '', stderr: 'pf: file edit: --parent only detaches (--parent ""); re-parenting pf-42 under pf-7 is not supported\n' });
  assert.deepEqual(takeRequests(st), []);
  patchAnswer = { status: 409, body: '{"code":"CORE-409","detail":"cannot detach a running work item from its parent: end its session first","extra":{"reason":"CHILD_RUNNING"}}' };
  assert.deepEqual(await runPf(['file', 'edit', 'pf-42', '--parent', ''], env), { code: 1, stdout: '', stderr: 'pf: CORE-409: CHILD_RUNNING: cannot detach a running work item from its parent: end its session first\n' });
  assert.deepEqual(takeRequests(st), [getProfiles, detachReq]);
});

test('file show json passthrough, comment validation, auto-record replies, and create/edit request shapes', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const rawShow = '{"id":"wi_abc","slug":"pf-42","seq":42,"extra_unknown_field":  {"kept": true}}';
  const withReplies = JSON.stringify({ ...JSON.parse(cannedWI), comments: [
    { id: 'wic_1', author: 'usr_1', body: 'first note', created_at: '2026-11-03T01:00:00Z' },
    { id: 'wic_2', author: 'usr_1', body: 'second note', reply_to: 'wic_1', created_at: '2026-11-03T02:00:00Z' },
  ] });
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/wi_raw': { status: 200, body: rawShow },
    'GET /aihub/api/v1/work-items/wi_abc': { status: 200, body: withReplies },
    'GET /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{}' },
    'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI },
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: cannedWI },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  assert.deepEqual(await runPf(['--json', 'file', 'show', 'wi_raw'], env), { code: 0, stdout: rawShow + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/wi_raw' }]);
  assert.deepEqual(await runPf(['file', 'comment', 'wi_abc'], env), { code: 1, stdout: '', stderr: 'pf: file comment: --body is required\n' });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['file', 'show', 'wi_abc'], env), {
    code: 0,
    stdout: cannedDetail + '  auto records: 2\n    wic_1  2026-11-03T01:00:00Z\n      first note\n    wic_2  2026-11-03T02:00:00Z  reply-to wic_1\n      second note\n  dependencies:\n    after:  -\n    before: -\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc' }, { method: 'GET', path: '/aihub/api/v1/work-items/wi_abc/dependencies' }]);
  assert.deepEqual(await runPf(['file', 'create', '--project', 'ghostproj', '--goal', 'g'], env), { code: 1, stdout: '', stderr: 'pf: file create: 这个 AIHub 在这台主机上没有绑项目 ghostproj：核对名字，或去「设置 › 工作空间」绑定。这个 AIHub 在本机绑了：polyforge\n' });
  assert.deepEqual(takeRequests(st), [getProfiles]);
  const shapes: Array<[string[], TakenRequest[]]> = [
    [['file', 'create', '--project', 'polyforge', '--goal', 'g', '--repo', 'app', '--repo', 'lib'], [getProfiles, { method: 'POST', path: '/aihub/api/v1/work-items', body: { project: 'polyforge', goal: 'g', repo_inventory: [{ name: 'app' }, { name: 'lib' }] } }]],
    [['file', 'create', '--project', 'polyforge', '--goal', 'do the thing', '--label', 'infra', '--label', 'urgent', '--priority', 'high', '--bundle', 'b1', '--attr', 'team=x'], [getProfiles, getStatus, { method: 'POST', path: '/aihub/api/v1/work-items', body: { project: 'polyforge', goal: 'do the thing', priority: 'high', labels: ['infra', 'urgent'], attrs: { team: 'x' }, bundle_name: 'b1' } }, getStatus]],
    [['file', 'edit', 'wi_abc', '--priority', 'low'], [getProfiles, { method: 'PATCH', path: '/aihub/api/v1/work-items/wi_abc', body: { priority: 'low' } }]],
    [['file', 'edit', 'wi_abc', '--bundle', 'release'], [getProfiles, { method: 'PATCH', path: '/aihub/api/v1/work-items/wi_abc', body: { bundle_name: 'release' } }]],
    [['file', 'edit', 'wi_abc', '--bundle', ''], [getProfiles, { method: 'PATCH', path: '/aihub/api/v1/work-items/wi_abc', body: { bundle_name: null } }]],
  ];
  for (const [args, expectReqs] of shapes) {
    assert.deepEqual(await runPf(args, env), { code: 0, stdout: cannedDetail, stderr: '' }, args.join(' '));
    assert.deepEqual(takeRequests(st), expectReqs, args.join(' '));
  }
  const badEdit = await runPf(['file', 'edit', 'wi_abc', '--attr', 'team=x'], env);
  assert.equal(badEdit.code, 1);
  assert.equal(badEdit.stdout, '');
  assert.match(badEdit.stderr, /^flag provided but not defined: -attr\nUsage of pf file edit:/);
  assert.deepEqual(takeRequests(st), []);
});

test('file create --after, file dep actions, cycle conflict reason, and file show waiting-for and dependencies', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const depsBody = '{"blocking":[{"wi_id":"wi_c","kind":"blocks","slug":"polyforge#7","status":"ready"},{"wi_id":"wi_r","kind":"related","slug":"polyforge#8","status":"ready"}],"blocked_by":[{"wi_id":"wi_a","kind":"blocks","slug":"polyforge#3","status":"failed"}]}';
  const wiWaitBoth = JSON.stringify({ ...JSON.parse(cannedWI), waiting_for: [{ slug: 'pf-2', status: 'running', via: 'child' }, { slug: 'polyforge#3', status: 'failed' }] });
  const wiWaitEdge = JSON.stringify({ ...JSON.parse(cannedWI), waiting_for: [{ slug: 'polyforge#3', status: 'failed' }] });
  let createStatus = 200;
  let createBody = cannedWI;
  let addAnswer = { status: 200, body: depsBody };
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': () => ({ status: createStatus, body: createBody }),
    'POST /aihub/api/v1/work-items/polyforge%235/dependencies': () => addAnswer,
    'DELETE /aihub/api/v1/work-items/polyforge%235/dependencies/polyforge%233/blocks': { status: 200, body: depsBody },
    'GET /aihub/api/v1/work-items/polyforge%235/dependencies': { status: 200, body: depsBody },
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: wiWaitBoth },
    'GET /aihub/api/v1/work-items/pf-42/dependencies': { status: 200, body: depsBody },
    'GET /aihub/api/v1/work-items/pf-edge': { status: 200, body: wiWaitEdge },
    'GET /aihub/api/v1/work-items/pf-edge/dependencies': { status: 200, body: depsBody },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  assert.deepEqual(await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--after', 'polyforge#3', '--after', 'wi_b'], env), { code: 0, stdout: cannedDetail, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'POST', path: '/aihub/api/v1/work-items', body: { project: 'polyforge', goal: 'g', after: ['polyforge#3', 'wi_b'] } }]);
  assert.deepEqual(await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--after', ' '], env), { code: 1, stdout: '', stderr: 'pf: file create: --after needs a work item id or slug\n' });
  assert.deepEqual(takeRequests(st), []);
  createStatus = 400;
  createBody = '{"code":"CORE-400","detail":"blocker polyforge#9 must be an execution ticket","extra":{"reason":"BLOCKER_NOT_EXECUTABLE"}}';
  assert.deepEqual(await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--after', 'polyforge#9'], env), { code: 1, stdout: '', stderr: 'pf: CORE-400: blocker polyforge#9 must be an execution ticket\n' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'POST', path: '/aihub/api/v1/work-items', body: { project: 'polyforge', goal: 'g', after: ['polyforge#9'] } }]);
  const depOut = 'polyforge#5\n  dependencies:\n    after:  polyforge#3 (failed)\n    before: polyforge#7 (ready)\n';
  const addReq: TakenRequest = { method: 'POST', path: '/aihub/api/v1/work-items/polyforge%235/dependencies', body: { blocking_wi_id: 'polyforge#3', kind: 'blocks' } };
  assert.deepEqual(await runPf(['file', 'dep', 'add', 'polyforge#3', 'polyforge#5'], env), { code: 0, stdout: depOut, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, addReq]);
  assert.deepEqual(await runPf(['file', 'dep', 'rm', 'polyforge#3', 'polyforge#5'], env), { code: 0, stdout: depOut, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'DELETE', path: '/aihub/api/v1/work-items/polyforge%235/dependencies/polyforge%233/blocks' }]);
  assert.deepEqual(await runPf(['file', 'dep', 'list', 'polyforge#5'], env), { code: 0, stdout: depOut, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/polyforge%235/dependencies' }]);
  assert.deepEqual(await runPf(['--json', 'file', 'dep', 'list', 'polyforge#5'], env), { code: 0, stdout: depsBody + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/polyforge%235/dependencies' }]);
  for (const [args, stderr] of [
    [['file', 'dep'], 'pf: file dep: expected add|rm|list (see `pf help file`)\n'],
    [['file', 'dep', 'frob', 'x'], 'pf: file dep: unknown action "frob" (expected add|rm|list)\n'],
    [['file', 'dep', 'add', 'polyforge#3'], 'pf: file dep add: expected <blocking> <blocked> ("A blocks B" is `pf file dep add A B`)\n'],
    [['file', 'dep', 'list'], 'pf: file dep list: expected exactly one work item id\n'],
  ] as Array<[string[], string]>) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr }, args.join(' '));
    assert.deepEqual(takeRequests(st), [], args.join(' '));
  }
  const cycle = '{"code":"CORE-409","detail":"edge would close a dependency cycle","extra":{"reason":"DEPENDENCY_CYCLE"}}';
  addAnswer = { status: 409, body: cycle };
  assert.deepEqual(await runPf(['file', 'dep', 'add', 'polyforge#3', 'polyforge#5'], env), { code: 1, stdout: '', stderr: 'pf: CORE-409: DEPENDENCY_CYCLE: edge would close a dependency cycle\n' });
  assert.deepEqual(takeRequests(st), [getProfiles, addReq]);
  assert.deepEqual(await runPf(['--json', 'file', 'dep', 'add', 'polyforge#3', 'polyforge#5'], env), { code: 1, stdout: '', stderr: cycle + '\n' });
  assert.deepEqual(takeRequests(st), [getProfiles, addReq]);
  assert.deepEqual(await runPf(['file', 'show', 'pf-42'], env), {
    code: 0,
    stdout: '\npf-42 (wi_abc)\n  status:   ready (priority normal)\n  project:  polyforge\n  goal:     the goal\n  labels:   a\n  bundle:   -\n  waiting-for: pf-2 (child, running), polyforge#3 (failed) (only a wrapped blocker releases; `pf file dep rm` removes an edge, `pf file edit <child> --parent ""` detaches a child)\n  created:  2026-10-01T00:00:00Z\n  dependencies:\n    after:  polyforge#3 (failed)\n    before: polyforge#7 (ready)\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/pf-42' }, { method: 'GET', path: '/aihub/api/v1/work-items/pf-42/dependencies' }]);
  assert.deepEqual(await runPf(['file', 'show', 'pf-edge'], env), {
    code: 0,
    stdout: '\npf-42 (wi_abc)\n  status:   ready (priority normal)\n  project:  polyforge\n  goal:     the goal\n  labels:   a\n  bundle:   -\n  waiting-for: polyforge#3 (failed) (only a wrapped blocker releases; `pf file dep rm` removes an edge)\n  created:  2026-10-01T00:00:00Z\n  dependencies:\n    after:  polyforge#3 (failed)\n    before: polyforge#7 (ready)\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, { method: 'GET', path: '/aihub/api/v1/work-items/pf-edge' }, { method: 'GET', path: '/aihub/api/v1/work-items/pf-edge/dependencies' }]);
});
