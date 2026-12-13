// readable.test.ts — `pf queue --readable` in-process against a fake
// station (polyforge#286 dev.30 DASHPF): one AIHub list query naming no
// project whatever the Cell maps, the list flags passed through, the
// --project face's output; refused beside --project or --ready and inside
// a step or a task, nothing sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeLine } from '../../../../packages/contract/index.ts';
import { noIndex, runPf, scratch, startStation, type Seen } from '../verbs-file/helpers.ts';

const T = { timeout: 20_000 };
const route = (s: Seen): string => `${s.method} ${s.path}`;

const row = (slug: string, project: string, status: string) =>
  `{"id":"wi_${slug.replace('#', '_')}","slug":"${slug}","seq":1,"project":"${project}","goal":"goal of ${slug}","status":"${status}","priority":"normal","parent_id":null,` +
  `"bundle_name":"develop","created_at":"t","updated_at":"t","closed_at":null,"content_facts":{"acceptance":true,"analysis":true,"analysis_unconfirmed":false}}`;
// two projects, neither of them the one the Cell maps (scratch() maps "polyforge")
const page = `{"items":[${row('alpha#3', 'alpha', 'running')},${row('beta#9', 'beta', 'running')}],"total":2,"next_cursor":"CUR2"}`;

test('queue --readable --json: one summary query naming no project, the filters and cursor passed, the page as the server sent it', T, async () => {
  const sc = await scratch();
  const path = '/aihub/api/v1/work-items/summary?after=CUR1&attr=x.y%3Az&bundle=develop&limit=50&status=running';
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, [`GET ${path}`]: { status: 200, body: page } });
  try {
    const r = await runPf(
      ['--json', 'queue', '--readable', '--summary', '--status', 'running', '--bundle', 'develop', '--attr', 'x.y=z', '--limit', '50', '--after', 'CUR1'],
      { ...sc.env, PF_DAEMON_SOCKET: st.socket },
    );
    assert.deepEqual(r, { code: 0, stdout: page + '\n', stderr: '' });
    assert.deepEqual(st.seen.map(route), ['GET /profiles', `GET ${path}`]);
    assert.equal(st.seen[1]!.headers['x-pf-profile'], 'default');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --readable: the --project face — the table with its PROJECT column and the next page\'s cursor', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'GET /aihub/api/v1/work-items?': { status: 200, body: page } });
  try {
    const r = await runPf(['queue', '--readable'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], '2 work item(s)');
    assert.match(lines[1]!, /^SLUG +PROJECT +STATUS +SESSION +PRIORITY +BUNDLE +GOAL$/);
    assert.match(lines[3]!, /^alpha#3 +alpha +running +/);
    assert.match(lines[4]!, /^beta#9 +beta +running +/);
    assert.ok(r.stdout.endsWith('\nmore work items: --after CUR2\n'), r.stdout);
    // one list query; the rest are the station's lane facts for the marks
    assert.deepEqual(st.seen.map(route).filter((k) => k.includes('/aihub/')), ['GET /aihub/api/v1/work-items?']); // no filter: the client's filterPath sends an empty query
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --readable: refused beside --project or --ready, exit 1, nothing sent', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    assert.deepEqual(await runPf(['queue', '--readable', '--project', 'polyforge'], env), {
      code: 1, stdout: '', stderr: 'pf: queue: --readable cannot be combined with --project (it reads every project the key may read)\n',
    });
    assert.deepEqual(await runPf(['queue', '--ready', '--readable'], env), {
      code: 1, stdout: '', stderr: 'pf: queue: --readable cannot be combined with --ready (the ready queue is one project\'s)\n',
    });
    // --after alone still needs --project
    assert.deepEqual(await runPf(['queue', '--after', 'CUR1'], env), {
      code: 1, stdout: '', stderr: 'pf: queue: --after needs --project (a cursor continues one project\'s list)\n',
    });
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --readable: one AIHub — in a directory several Cells map it is DAEMON-400 naming them, no list read; --profile picks one', T, async () => {
  const sc = await scratch();
  const index = JSON.stringify({ profiles: [], index: [
    { profile: 'alpha', workspace: sc.ws, projects: ['a'] },
    { profile: 'beta', workspace: sc.ws, projects: ['b'] },
  ] });
  const st = await startStation(sc.dir, {
    'GET /profiles': { status: 200, body: index },
    'GET /aihub/api/v1/work-items/summary?': { status: 200, body: page },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['queue', '--readable', '--summary'], env, { cwd: sc.ws });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^pf: DAEMON-400: .*alpha.*beta/);
    assert.deepEqual(st.seen.map(route), ['GET /profiles']);
    const beta = { hub: 'beta' };
    const ws = { workspace: sc.ws };
    await sc.file.update(beta, { server: 'https://beta.invalid' }, sc.file.read(beta));
    const current = sc.file.read(ws);
    await sc.file.update(ws, { project: { ...current.value!.project, b: beta } }, current);
    st.seen.length = 0;
    const p = await runPf(['--json', '--profile', 'beta', 'queue', '--readable', '--summary'], env, { cwd: sc.ws });
    assert.deepEqual(p, { code: 0, stdout: page + '\n', stderr: '' });
    assert.deepEqual(st.seen.map(route), ['GET /aihub/api/v1/work-items/summary?']);
    assert.equal(st.seen[0]!.headers['x-pf-profile'], 'beta');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('queue --readable: refused inside a workflow step and a task agent (a data verb), nothing sent', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    const step = { ...sc.env, PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' };
    const s = await runPf(['--json', 'queue', '--readable'], step);
    assert.equal(s.code, 1);
    assert.equal(s.stdout, '');
    assert.equal(s.stderr, envelopeLine({
      code: 'DAEMON-403',
      detail: 'pf queue refused inside a workflow step: step agents hold no aihub access — a step\'s one entry is `pf step` (`pf step recall`, `pf step memory show`, `pf step remember`, `pf step hub`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)',
    }));
    const task = { ...sc.env, PF_DAEMON_SOCKET: st.socket, PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test', PF_TASK_TOKEN: 'tok' };
    const t = await runPf(['queue', '--readable'], task);
    assert.equal(t.code, 1);
    assert.match(t.stderr, /^pf: DAEMON-403: pf queue --readable refused inside a task agent: /);
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
