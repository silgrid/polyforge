import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fakeStation, noIndex, runPf, scratch, takeRequests, type TakenRequest } from '../helpers.ts';

const taskEnv = { PF_DAEMON_ID: 'm-test', PF_TASK_ID: 'task_0123456789abcdef' };
const stepEnv = { PF_DAEMON_ID: 'm-test', PF_WI_ID: 'wi_st' };
const getProfiles: TakenRequest = { method: 'GET', path: '/profiles' };
const get = (path: string, profile?: string): TakenRequest => (profile ? { method: 'GET', path, profile } : { method: 'GET', path });

test('task agents cannot browse or filter writer kind in recall, while memory show uses the task face', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const taskMeta = { updated_at: '2026-10-02T00:00:00Z', id: 'mem_1', type: 'experience.debug', title: 'the title', visibility: 'project', content_len: 21, future_field: true };
  const st = await fakeStation({
    'GET /task/memories/mem_1': { status: 200, body: JSON.stringify({ meta: taskMeta, content: 'b' }) },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket, ...taskEnv };
  const refused: Array<[string[], string]> = [
    [['recall', '--project', 'polyforge'], 'pf: recall: a query is required inside a task — browse mode (no query, --after, --sort) is the human direct-aihub path; task agents search only\n'],
    [['recall', '--project', 'polyforge', 'x', '--after', 'cur-1'], 'pf: recall: --after and --sort are browse flags of the human direct-aihub path; a task agent searches only\n'],
    [['recall', '--project', 'polyforge', 'x', '--sort', 'updated'], 'pf: recall: --after and --sort are browse flags of the human direct-aihub path; a task agent searches only\n'],
    [['recall', '--project', 'polyforge', 'x', '--writer-kind', 'step'], 'pf: recall: --writer-kind is a filter of the human direct-aihub path; a task agent searches only\n'],
  ];
  for (const [args, stderr] of refused) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr }, args.join(' '));
    assert.deepEqual(takeRequests(st), [], args.join(' '));
  }
  const shown = await runPf(['memory', 'show', 'mem_1'], env);
  assert.deepEqual(shown, {
    code: 0,
    stdout: 'id: mem_1\ntype: experience.debug\ntitle: the title\nauthor: -\nwriter: -\nvisibility: project\nupdated: 2026-10-02T00:00:00Z\ncontent_len: 21\n\nb\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [get('/task/memories/mem_1')]);
});

test('recall validates query flags, renders search and browse modes, and encodes search parameters', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const hitsBody = JSON.stringify({ items: [
    { id: 'mem_1', owner_user_id: 'usr_1', type: 'experience.debug', title: null, tags: ['x'], updated_at: 't', content_excerpt: 'first line\nmore', writer_kind: 'step' },
    { id: 'mem_2', owner_user_id: 'usr_1', type: 'fact.note', title: 'titled lesson', content_excerpt: 'ignored excerpt', tags: [], updated_at: 't2' },
    { id: 'mem_3', type: 'fact.note', title: null, tags: [], updated_at: 't3' },
  ], total: 3 });
  const browseBody = JSON.stringify({ items: [{ id: 'mem_b1', type: 'doc.note', title: 'browse row', updated_at: 't1', tags: [] }], total: 41, next_cursor: 'cur-2' });
  const empty = { status: 200, body: '{"items":[],"total":0}' };
  const badBrowse = { status: 400, body: '{"code":"MEM-400","detail":"after and sort are browse parameters and cannot be combined with q"}' };
  const queries: Array<[string[], string]> = [
    [['recall', '--project', 'polyforge', '--any', 'flaky build'], '/aihub/api/v1/memories/search?excerpt=120&limit=20&match=any&project=polyforge&q=flaky+build'],
    [['recall', '--project', 'polyforge', 'q', '--type', 'experience.*'], '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=q&type=experience.%2A'],
    [['recall', '--project', 'polyforge', 'q', '--type', '*'], '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=q'],
    [['recall', '--project', 'polyforge', 'q', '--limit', '1'], '/aihub/api/v1/memories/search?excerpt=120&limit=1&project=polyforge&q=q'],
    [['recall', '--project', 'polyforge', 'q', '--limit', '200'], '/aihub/api/v1/memories/search?excerpt=120&limit=200&project=polyforge&q=q'],
    [['recall', '--project', 'polyforge', 'needle', '--writer-kind', 'step'], '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=needle&writer_kind=step'],
  ];
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=5&project=polyforge&q=flaky+build&tags=x%2Cy&type=experience.debug': { status: 200, body: hitsBody },
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge': { status: 200, body: browseBody },
    'GET /aihub/api/v1/memories/search?after=cur-2&excerpt=120&limit=5&project=polyforge&sort=created': { status: 200, body: browseBody },
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&writer_kind=session': empty,
    'GET /aihub/api/v1/memories/search?after=cur-2&excerpt=120&limit=20&project=polyforge&q=needle': badBrowse,
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=needle&sort=updated': badBrowse,
    ...Object.fromEntries(queries.map(([, p]) => [`GET ${p}`, empty])),
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const shape = await runPf(['recall', '--project', 'polyforge', 'flaky build', '--type', 'experience.debug', '--tags', 'x,y', '--limit', '5'], env);
  assert.deepEqual(shape, {
    code: 0,
    stdout: '3 hit(s)\nID     TYPE              AUTHOR  WRITER  SUMMARY        UPDATED  TAGS\n-----  ----------------  ------  ------  -------------  -------  ----\nmem_1  experience.debug  usr_1   step    first line     t        x\nmem_2  fact.note         usr_1   -       titled lesson  t2       -\nmem_3  fact.note         -       -       -              t3       -\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/memories/search?excerpt=120&limit=5&project=polyforge&q=flaky+build&tags=x%2Cy&type=experience.debug')]);
  const browse = await runPf(['recall', '--project', 'polyforge'], env);
  assert.deepEqual(browse, {
    code: 0,
    stdout: 'ID      TYPE      AUTHOR  WRITER  SUMMARY     UPDATED  TAGS\n------  --------  ------  ------  ----------  -------  ----\nmem_b1  doc.note  -       -       browse row  t1       -\n1 of 41\nnext: cur-2\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge')]);
  const browseJson = await runPf(['--json', 'recall', '--project', 'polyforge', '--after', 'cur-2', '--sort', 'created', '--limit', '5'], env);
  assert.deepEqual(browseJson, { code: 0, stdout: browseBody + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/memories/search?after=cur-2&excerpt=120&limit=5&project=polyforge&sort=created')]);
  const emptyBrowse = await runPf(['recall', '--project', 'polyforge', '--writer-kind', 'session'], env);
  assert.deepEqual(emptyBrowse, { code: 0, stdout: 'ID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n0 of 0\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&writer_kind=session')]);
  for (const [args, expectPath] of queries) {
    const r = await runPf(args, env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(takeRequests(st), [getProfiles, get(expectPath)], args.join(' '));
  }
  for (const [args, expectPath] of [
    [['recall', '--project', 'polyforge', 'needle', '--after', 'cur-2'], '/aihub/api/v1/memories/search?after=cur-2&excerpt=120&limit=20&project=polyforge&q=needle'],
    [['recall', '--project', 'polyforge', 'needle', '--sort', 'updated'], '/aihub/api/v1/memories/search?excerpt=120&limit=20&project=polyforge&q=needle&sort=updated'],
  ] as Array<[string[], string]>) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr: 'pf: MEM-400: after and sort are browse parameters and cannot be combined with q\n' });
    assert.deepEqual(takeRequests(st), [getProfiles, get(expectPath)]);
  }
  const localErrors: Array<[string[], string]> = [
    [['recall', '--project', 'polyforge', '--any'], 'pf: recall: --any ranks a keyword search and needs a query; browse mode (no query, the human direct-aihub path) lists by --sort instead\n'],
    [['recall', '--project', 'polyforge', '--limit', '0'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', '--project', 'polyforge', '--limit', '-3'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', '--project', 'polyforge', '--limit', '201'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', 'flaky build', '--limit', '0'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', 'flaky build', '--limit', '-3'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', 'flaky build', '--limit', '201'], 'pf: recall: --limit must be 1..200\n'],
    [['recall', '--project', 'polyforge', 'q', '--type', '*.debug'], 'pf: recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got "*.debug"\n'],
    [['recall', '--project', 'polyforge', 'q', '--type', 'exp*rience'], 'pf: recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got "exp*rience"\n'],
    [['recall', '--project', 'polyforge', 'q', '--type', 'experience*'], 'pf: recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got "experience*"\n'],
    [['recall', '--project', 'polyforge', 'q', '--type', 'experience.**'], 'pf: recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got "experience.**"\n'],
    [['recall', '--project', 'polyforge', 'q', '--type', '.*'], 'pf: recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got ".*"\n'],
    [['recall', '--project', 'polyforge', 'q', '--writer-kind', 'foo'], 'pf: recall: --writer-kind must be session or step (got "foo")\n'],
    [['recall', '--project', 'polyforge', 'q', '--writer-kind', 'STEP'], 'pf: recall: --writer-kind must be session or step (got "STEP")\n'],
    [['recall', '--project', 'polyforge', 'q', '--writer-kind', 'sessions'], 'pf: recall: --writer-kind must be session or step (got "sessions")\n'],
    [['recall', '--project', 'polyforge', 'q', '--writer-kind', 'session '], 'pf: recall: --writer-kind must be session or step (got "session ")\n'],
  ];
  for (const [args, stderr] of localErrors) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr }, args.join(' '));
    assert.deepEqual(takeRequests(st), [], args.join(' '));
  }
});

test('recall and remember validate bound and unbound project placement and route across Cells', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const ws1 = join(sc.dir, 'ws1');
  const ws2 = join(sc.dir, 'ws2');
  mkdirSync(ws1, { recursive: true });
  mkdirSync(ws2, { recursive: true });
  const index = JSON.stringify({ profiles: [], index: [
    { profile: 'default', workspace: ws1, projects: ['dproj'] },
    { profile: 'alpha', workspace: ws2, projects: ['aproj'] },
  ] });
  const st = await fakeStation({
    'GET /profiles': { status: 200, body: index },
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=anyproj&q=probe': { status: 200, body: '{"items":[],"total":0}' },
    'GET /aihub/api/v1/memories/search?excerpt=120&limit=20&project=aproj&q=the+query': { status: 200, body: '{"items":[],"total":0}' },
    'POST /aihub/api/v1/memories': { status: 200, body: '{"id":"mem_new","type":"fact.note"}' },
  });
  t.after(() => st.close());
  const boundEnv = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const unboundEnv = { PF_DAEMON_SOCKET: st.socket };
  const emptyHits = '0 hit(s)\nID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n';
  const storedLine = 'stored mem_new (type fact.note, visibility )\n';
  assert.deepEqual(await runPf(['recall', 'probe'], boundEnv), { code: 1, stdout: '', stderr: 'pf: recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion\n' });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles]);
  assert.deepEqual(await runPf(['remember', '--type', 'fact.note', 'probe'], boundEnv), { code: 1, stdout: '', stderr: 'pf: remember: --project is required — there is no default project (polyforge#113)\n' });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles]);
  assert.deepEqual(await runPf(['recall', 'probe'], unboundEnv), {
    code: 1, stdout: '',
    stderr: 'pf: recall: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles]);
  assert.deepEqual(await runPf(['remember', '--type', 'fact.note', 'probe'], unboundEnv), {
    code: 1, stdout: '',
    stderr: 'pf: remember: --project is required — this Cell is unbound (no [workspace] mapping is configured in config.toml), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page\n',
  });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles]);
  assert.deepEqual(await runPf(['recall', '--project', 'anyproj', 'probe'], unboundEnv), { code: 0, stdout: emptyHits, stderr: '' });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles, get('/aihub/api/v1/memories/search?excerpt=120&limit=20&project=anyproj&q=probe', 'default')]);
  assert.deepEqual(await runPf(['remember', '--project', 'anyproj', '--type', 'fact.note', 'probe'], unboundEnv), { code: 0, stdout: storedLine, stderr: '' });
  assert.deepEqual(takeRequests(st, { profile: true }), [getProfiles, { method: 'POST', path: '/aihub/api/v1/memories', body: { project: 'anyproj', type: 'fact.note', content: 'probe', visibility: 'project' }, profile: 'default' }]);
  await sc.file.update({ hub: 'alpha' }, { server: 'http://alpha.invalid:1' }, sc.file.read({ hub: 'alpha' }));
  await sc.file.update({ workspace: ws1 }, { name: 'ws1', project: { dproj: { hub: 'default' } } }, sc.file.read({ workspace: ws1 }));
  await sc.file.update({ workspace: ws2 }, { name: 'ws2', project: { aproj: { hub: 'alpha' } } }, sc.file.read({ workspace: ws2 }));
  for (const [args, verb] of [
    [['--profile', 'alpha', 'recall', '--project', 'dproj', 'the query'], 'recall'],
    [['--profile', 'alpha', 'remember', '--project', 'dproj', '--type', 'fact.note', 'body'], 'remember'],
  ] as Array<[string[], string]>) {
    assert.deepEqual(await runPf(args, boundEnv), {
      code: 1, stdout: '',
      stderr: `pf: ${verb}: 这个 AIHub 在这台主机上没有绑项目 dproj：核对名字，或去「设置 › 工作空间」绑定。这个 AIHub 在本机绑了：aproj\n`,
    }, args.join(' '));
    assert.deepEqual(takeRequests(st, { profile: true }), [], args.join(' '));
  }
  const recallReq = get('/aihub/api/v1/memories/search?excerpt=120&limit=20&project=aproj&q=the+query', 'alpha');
  const rememberReq: TakenRequest = { method: 'POST', path: '/aihub/api/v1/memories', body: { project: 'aproj', type: 'fact.note', content: 'body', visibility: 'project' }, profile: 'alpha' };
  for (const [args, cwd, expectReqs, expectOut] of [
    [['--profile', 'alpha', 'recall', '--project', 'aproj', 'the query'], sc.dir, [recallReq], emptyHits],
    [['--profile', 'alpha', 'remember', '--project', 'aproj', '--type', 'fact.note', 'body'], sc.dir, [rememberReq], storedLine],
    [['recall', '--project', 'aproj', 'the query'], ws2, [getProfiles, recallReq], emptyHits],
    [['remember', '--project', 'aproj', '--type', 'fact.note', 'body'], ws2, [getProfiles, rememberReq], storedLine],
  ] as Array<[string[], string, TakenRequest[], string]>) {
    assert.deepEqual(await runPf(args, boundEnv, { cwd }), { code: 0, stdout: expectOut, stderr: '' }, args.join(' '));
    assert.deepEqual(takeRequests(st, { profile: true }), expectReqs, args.join(' '));
  }
});

test('memory redact handles success, HTTP errors, local validation, and step or task refusals', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/memories/mem_1/redact': { status: 200, body: '{"id":"mem_1","status":"redacted"}' },
    'POST /aihub/api/v1/memories/mem_gone/redact': { status: 404, body: '{"code":"MEM-404","detail":"memory mem_gone"}' },
    'POST /aihub/api/v1/memories/mem_other/redact': { status: 403, body: '{"code":"MEM-403","detail":"only the owner (or admin) can redact"}' },
    'POST /aihub/api/v1/memories/mem_down/redact': { status: 503, body: '{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable"}' },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const redactReqs: TakenRequest[] = [getProfiles, { method: 'POST', path: '/aihub/api/v1/memories/mem_1/redact' }];
  assert.deepEqual(await runPf(['memory', 'redact', 'mem_1'], env), { code: 0, stdout: 'redacted mem_1\n', stderr: '' });
  assert.deepEqual(takeRequests(st), redactReqs);
  assert.deepEqual(await runPf(['--json', 'memory', 'redact', 'mem_1'], env), { code: 0, stdout: '{"id":"mem_1","status":"redacted"}\n', stderr: '' });
  assert.deepEqual(takeRequests(st), redactReqs);
  const failures: Array<[string[], number, string, string]> = [
    [['memory', 'redact', 'mem_gone'], 1, 'pf: MEM-404: memory mem_gone\n', 'mem_gone'],
    [['--json', 'memory', 'redact', 'mem_gone'], 1, '{"code":"MEM-404","detail":"memory mem_gone"}\n', 'mem_gone'],
    [['memory', 'redact', 'mem_other'], 1, 'pf: MEM-403: only the owner (or admin) can redact\n', 'mem_other'],
    [['--json', 'memory', 'redact', 'mem_other'], 1, '{"code":"MEM-403","detail":"only the owner (or admin) can redact"}\n', 'mem_other'],
    [['memory', 'redact', 'mem_down'], 2, 'pf: DAEMON-503: Cell "default": its AIHub is unreachable\n', 'mem_down'],
    [['--json', 'memory', 'redact', 'mem_down'], 2, '{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable"}\n', 'mem_down'],
  ];
  for (const [args, code, stderr, id] of failures) {
    assert.deepEqual(await runPf(args, env), { code, stdout: '', stderr }, args.join(' '));
    assert.deepEqual(takeRequests(st), [getProfiles, { method: 'POST', path: `/aihub/api/v1/memories/${id}/redact` }], args.join(' '));
  }
  for (const args of [['memory', 'redact'], ['memory', 'redact', 'mem_1', 'mem_2'], ['memory', 'redact', 'mem_1', '--project', 'p']]) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr: 'pf: memory redact: expected exactly one memory id\n' }, args.join(' '));
    assert.deepEqual(takeRequests(st), [], args.join(' '));
  }
  const badFlag = await runPf(['memory', 'redact', '--project', 'p', 'mem_1'], env);
  assert.equal(badFlag.code, 1);
  assert.match(badFlag.stderr, /flag provided but not defined: -project/);
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['memory', 'redact', 'mem_1'], { ...env, ...stepEnv }), {
    code: 1, stdout: '',
    stderr: "pf: DAEMON-403: pf memory refused inside a workflow step: step agents hold no aihub access — a step's one entry is `pf step` (`pf step recall`, `pf step memory show`, `pf step remember`, `pf step hub`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)\n",
  });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['memory', 'redact', 'mem_1'], { ...env, ...taskEnv }), {
    code: 1, stdout: '',
    stderr: "pf: DAEMON-403: pf memory redact refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`) only; redaction is a human session's write (PF_TASK_ID=task_0123456789abcdef is set — unset it if this is not a task)\n",
  });
  assert.deepEqual(takeRequests(st), []);
});

test('memory show renders writer lines, handles truncation and JSON passthrough, and validates flags and 404s', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const metas: Record<string, string> = {
    mem_1: '{"updated_at":"2026-10-02T00:00:00Z","id":"mem_1","type":"experience.debug","title":"the title","visibility":"project","content_len":21,"future_field":true}',
    mem_w1: '{"id":"mem_w1","type":"experience.wrap","title":"proj#1: did it","owner_user_id":"usr_1","owner_display_name":"Ada Lovelace","writer_kind":"step","writer_details":{"work_item":"wi_9","step":"build","attempt":1,"model":"pi:glm-5.3"},"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}',
    mem_w2: '{"id":"mem_w2","type":"fact.note","owner_user_id":"usr_2","owner_display_name":"","writer_kind":"session","writer_details":{"machine":"m-e2e","cell":"default"},"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}',
    mem_w3: '{"id":"mem_w3","type":"fact.note","title":"old","visibility":"private","content_len":4,"updated_at":"2026-10-01T00:00:00Z"}',
    mem_w4: '{"id":"mem_w4","type":"experience.wrap","title":"proj#2: sparse","owner_user_id":"usr_4","owner_display_name":"Grace","writer_kind":"step","writer_details":{"work_item":"wi_9","step":"build","attempt":2,"model":"","note":null},"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}',
  };
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/memories/ghost': { status: 404, body: '{"code":"MEM-404","detail":"no such memory"}' },
    ...Object.fromEntries(Object.entries(metas).flatMap(([id, meta]) => [
      [`GET /aihub/api/v1/memories/${id}`, { status: 200, body: meta }],
      [`GET /aihub/api/v1/memories/${id}?format=content`, { status: 200, body: id === 'mem_1' ? '# heading\n\nbody text\n' : 'body' }],
    ])),
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const writerCases: Array<[string, string, string, string]> = [
    ['mem_w1', 'proj#1: did it', 'Ada Lovelace', 'step (attempt=1, model=pi:glm-5.3, step=build, work_item=wi_9)'],
    ['mem_w2', '-', 'usr_2', 'session (cell=default, machine=m-e2e)'],
    ['mem_w3', 'old', '-', '-'],
    ['mem_w4', 'proj#2: sparse', 'Grace', 'step (attempt=2, step=build, work_item=wi_9)'],
  ];
  for (const [id, title, author, writer] of writerCases) {
    const r = await runPf(['memory', 'show', id], env);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`title: ${title}\nauthor: ${author}\nwriter: ${writer}\n`), `${id}: ${r.stdout}`);
    assert.deepEqual(takeRequests(st), [getProfiles, get(`/aihub/api/v1/memories/${id}`), get(`/aihub/api/v1/memories/${id}?format=content`)]);
  }
  const show1Reqs = [getProfiles, get('/aihub/api/v1/memories/mem_1'), get('/aihub/api/v1/memories/mem_1?format=content')];
  const trunc = await runPf(['memory', 'show', 'mem_1', '--max-bytes', '4'], env);
  assert.equal(trunc.code, 0, trunc.stderr);
  assert.ok(trunc.stdout.endsWith('\n\n# he\n[truncated: showed 4 of 21 bytes — use --max-bytes 0 for the full body]\n'), trunc.stdout);
  assert.deepEqual(takeRequests(st), show1Reqs);
  const full = await runPf(['memory', 'show', 'mem_1', '--max-bytes', '0'], env);
  assert.equal(full.code, 0, full.stderr);
  assert.ok(full.stdout.endsWith('\n\n# heading\n\nbody text\n'), full.stdout);
  assert.deepEqual(takeRequests(st), show1Reqs);
  const jsonShow = await runPf(['--json', 'memory', 'show', 'mem_1', '--max-bytes', '4'], env);
  assert.equal(jsonShow.code, 0, jsonShow.stderr);
  assert.deepEqual(JSON.parse(jsonShow.stdout), { ...JSON.parse(metas.mem_1!), content: '# heading\n\nbody text\n' });
  assert.deepEqual(takeRequests(st), show1Reqs);
  assert.deepEqual(await runPf(['memory', 'show', 'mem_1', '--max-bytes', '-1'], env), { code: 1, stdout: '', stderr: 'pf: memory show: --max-bytes must be >= 0 (0 = unlimited)\n' });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['memory', 'show', 'ghost'], env), { code: 1, stdout: '', stderr: 'pf: MEM-404: no such memory\n' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/memories/ghost')]);
  assert.deepEqual(await runPf(['memory', 'show'], env), { code: 1, stdout: '', stderr: 'pf: memory show: expected exactly one memory id\n' });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(['memory', 'bogus', 'mem_1'], env), { code: 1, stdout: '', stderr: 'pf: memory: unknown action "bogus"\n' });
  assert.deepEqual(takeRequests(st), []);
  assert.match((await runPf(['memory', 'show', 'mem_1', '--project', 'p'], env)).stderr, /flag provided but not defined: -project/);
  assert.deepEqual(takeRequests(st), []);
});

test('remember sends metadata, idempotency key, and related ids, validates inputs, surfaces conflicts, and refuses agents', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  let postAnswer = { status: 201, body: '{"id":"mem_new","type":"experience.debug","visibility":"project","related":["mem_a","mem_b"]}' };
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /aihub/api/v1/memories': () => postAnswer });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const postMem = (body: Record<string, unknown>): TakenRequest[] => [getProfiles, { method: 'POST', path: '/aihub/api/v1/memories', body }];
  const full = await runPf(['remember', '--project', 'polyforge', '--type', 'experience.debug', '--title', 'ladders', '--tags', 'infra,flaky', '--work-item', 'wi_abc', '--idempotency-key', 'v02:abcd1234:1:mem_old', '--related', 'mem_a,mem_b', 'the lesson'], env);
  assert.deepEqual(full, { code: 0, stdout: 'stored mem_new (type experience.debug, visibility project)\n', stderr: '' });
  assert.deepEqual(takeRequests(st), postMem({
    project: 'polyforge', type: 'experience.debug', content: 'the lesson', visibility: 'project',
    title: 'ladders', tags: ['infra', 'flaky'], work_item_id: 'wi_abc', idempotency_key: 'v02:abcd1234:1:mem_old', related: ['mem_a', 'mem_b'],
  }));
  const emptyOpt = await runPf(['--json', 'remember', '--project', 'polyforge', '--type', 'fact.note', '--idempotency-key', '', '--related', '', 'plain'], env);
  assert.deepEqual(emptyOpt, { code: 0, stdout: postAnswer.body + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), postMem({ project: 'polyforge', type: 'fact.note', content: 'plain', visibility: 'project' }));
  const keyOnly = await runPf(['--json', 'remember', '--project', 'polyforge', '--type', 'fact.note', '--idempotency-key', 'k', 'x'], env);
  assert.deepEqual(keyOnly, { code: 0, stdout: postAnswer.body + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), postMem({ project: 'polyforge', type: 'fact.note', content: 'x', visibility: 'project', idempotency_key: 'k' }));
  postAnswer = { status: 409, body: '{"code":"MEM-409","detail":"idempotency_key belongs to another owner or project","extra":{"reason":"IDEMPOTENCY_KEY_REUSED"}}' };
  assert.deepEqual(await runPf(['--json', 'remember', '--project', 'polyforge', '--type', 'fact.note', '--idempotency-key', 'k', 'x'], env), { code: 1, stdout: '', stderr: postAnswer.body + '\n' });
  assert.deepEqual(takeRequests(st), postMem({ project: 'polyforge', type: 'fact.note', content: 'x', visibility: 'project', idempotency_key: 'k' }));
  postAnswer = { status: 404, body: '{"code":"MEM-404","detail":"memory mem_old"}' };
  assert.deepEqual(await runPf(['remember', '--project', 'polyforge', '--type', 'fact.note', '--idempotency-key', 'k', 'x'], env), { code: 1, stdout: '', stderr: 'pf: MEM-404: memory mem_old\n' });
  assert.deepEqual(takeRequests(st), postMem({ project: 'polyforge', type: 'fact.note', content: 'x', visibility: 'project', idempotency_key: 'k' }));
  assert.deepEqual(await runPf(['remember', 'content only'], env), { code: 1, stdout: '', stderr: 'pf: remember: --type is required (e.g. experience.debug)\n' });
  assert.deepEqual(takeRequests(st), []);
  const badRelated: Array<[string, string]> = [
    ['mem_a,,mem_b', '""'], ['wi_1', '"wi_1"'], ['mem_a, mem_b', '" mem_b"'], ['mem_a,', '""'],
    ['mem_a ,mem_b', '"mem_a "'], ['mem_a\t', '"mem_a\\t"'], ['mem_a b', '"mem_a b"'], ['mem_a\n', '"mem_a\\n"'],
  ];
  for (const [val, bad] of badRelated) {
    assert.deepEqual(await runPf(['remember', '--project', 'polyforge', '--type', 'fact.note', '--related', val, 'body'], env), {
      code: 1, stdout: '', stderr: `pf: remember: --related takes comma-separated memory ids (mem_…); got ${bad}\n`,
    }, JSON.stringify(val));
    assert.deepEqual(takeRequests(st), [], JSON.stringify(val));
  }
  const agentArgs = ['remember', '--project', 'polyforge', '--type', 'fact.note', '--idempotency-key', 'k', '--related', 'mem_a', 'x'];
  assert.deepEqual(await runPf(agentArgs, { ...env, ...stepEnv }), {
    code: 1, stdout: '',
    stderr: "pf: DAEMON-403: pf remember refused inside a workflow step: step agents hold no aihub access — a step's one entry is `pf step` (`pf step recall`, `pf step memory show`, `pf step remember`, `pf step hub`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)\n",
  });
  assert.deepEqual(takeRequests(st), []);
  assert.deepEqual(await runPf(agentArgs, { ...env, ...taskEnv }), {
    code: 1, stdout: '',
    stderr: 'pf: DAEMON-403: pf remember --project polyforge --type fact.note --idempotency-key k --related mem_a x refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`) and watch snapshots (`pf watch <wi> --once`) only (PF_TASK_ID=task_0123456789abcdef is set — unset it if this is not a task)\n',
  });
  assert.deepEqual(takeRequests(st), []);
});
