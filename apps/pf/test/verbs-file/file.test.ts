import { contextWork } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff } from '@polyforge/host';
const workCalls = contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff });
// file.test.ts — `pf file` paths the cli-unit replay cannot drive
// The replay feeds every run an empty stdin, so
// --stdin, `-` and `@file` operands, and the ops called without a
// CliContext (the station's direct call) are judged here against a fake
// station. Go: file_create_acceptance_carrier_test.go
// TestFileCreateAcceptanceCarrierStdin (run-0 only, not replayable) and
// verbs_aihub.go's stdin/readValueOrStdin behaviour.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { go, marshal } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import { newProxyClient, udsTransport } from '../../src/transport/index.ts';
import { analysisEnqueue, fileShow } from '@polyforge/workitem';
import { initializeWorkspace } from '@polyforge/workflow';
import { attrsFromFlags } from '../../src/verbs/file/create.ts';
import { cannedWI, noIndex, runPf, scratch, startStation, writeDevelopLane, type Seen } from './helpers.ts';

const hint = 'file create: bundle steps: develop = build -> review -> sync -> verification -> publish -> merge; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n';
const route = (s: Seen): string => `${s.method} ${s.path}`;

test('file create --stdin: the advisory and the analysis notice on stderr, the stdin body filed as given (Go TestFileCreateAcceptanceCarrierStdin)', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const lanes = writeDevelopLane(join(sc.dir, 'lanes'));
  await initializeWorkspace(lanes, sc.ws);
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm-c', workflows_dir: lanes, jobs: [], queue: {} }) },
    'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI },
    'POST /analysis/enqueue': { status: 200, body: '{"state":"scheduled","task_id":"task_7"}' },
  });
  try {
    const stdin = '{"project":"polyforge","goal":"ship it","bundle_name":"develop","content":"acceptance: a new e2e scenario"}';
    const r = await runPf(['file', 'create', '--stdin'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, hint + 'file create: 分析已安排：task_7（daemon 的分析任务；结束后主机自动判定：就绪，或待人回答）\n');
    assert.ok(r.stdout.startsWith('\npf-42 (wi_abc)\n  status:   ready (priority normal)\n'), r.stdout);
    assert.deepEqual(st.seen.map(route), ['GET /profiles', 'GET /status', 'POST /aihub/api/v1/work-items', 'GET /status', 'POST /analysis/enqueue']);
    const create = st.seen[2]!;
    assert.equal(create.body, '{"project":"polyforge","goal":"ship it","content":"acceptance: a new e2e scenario","bundle_name":"develop"}');
    assert.equal(create.headers['x-pf-profile'], 'default');
    assert.equal(st.seen[4]!.body, '{"project":"polyforge","work_item_id":"wi_abc"}');
    // the --json face: stdout is the server's body as is, the notice one JSON line after the human one
    st.seen.length = 0;
    const j = await runPf(['--json', 'file', 'create', '--stdin'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { stdin });
    assert.equal(j.code, 0, j.stderr);
    assert.equal(j.stdout, cannedWI + '\n');
    assert.ok(j.stderr.endsWith('\n{"analysis":{"state":"scheduled","task_id":"task_7"}}\n'), j.stderr);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file create --stdin: repo_inventory_base is refused before anything is sent; null or [] passes and is never sent', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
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
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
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

test('file create --content: "-" reads stdin (drained after --stdin, as Go’s reader), "@path" a file from the working directory, a missing one Go’s PathError', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items': { status: 200, body: cannedWI } });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const posted = (): string => st.seen.find((s) => s.method === 'POST')!.body;
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--content', '-'], env, { stdin: 'body <text>\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posted(), '{"project":"polyforge","goal":"g","content":"body \\u003ctext\\u003e\\n"}');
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
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'PATCH /aihub/api/v1/work-items/wi_9': { status: 200, body: cannedWI },
    'PATCH /aihub/api/v1/work-items/wi_1': { status: 200, body: cannedWI },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const stdin = '{"waiting_on":null,"id":"wi_9","labels":["x"],"goal":"g2"}';
    let r = await runPf(['file', 'edit', '--stdin'], env, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.slice(1).map((s) => [route(s), s.body]), [['PATCH /aihub/api/v1/work-items/wi_9', '{"goal":"g2","labels":["x"],"waiting_on":null}']]);
    st.seen.length = 0;
    r = await runPf(['file', 'edit', 'wi_1', '--stdin', '--priority', 'high'], env, { stdin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(st.seen.slice(1).map((s) => [route(s), s.body]), [['PATCH /aihub/api/v1/work-items/wi_1', '{"goal":"g2","labels":["x"],"priority":"high","waiting_on":null}']]);
    // no id anywhere: refused before the wire
    st.seen.length = 0;
    r = await runPf(['file', 'edit', '--stdin'], env, { stdin: '{"goal":"g"}' });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: file edit: work item id required\n' });
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file comment --body -: the body from stdin, --reply-to on the request, the stored comment rendered', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const comment = '{"id":"c_2","author":"usr_1","body":"line1\\nline2","reply_to":"c_1","created_at":"2026-10-01T00:00:00Z"}';
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, 'POST /aihub/api/v1/work-items/pf%231/comments': { status: 201, body: comment } });
  try {
    const r = await runPf(['file', 'comment', 'pf#1', '--body', '-', '--reply-to', 'c_1'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { stdin: 'line1\nline2' });
    assert.deepEqual(r, {
      code: 0,
      stdout: '\ncomment c_2\n  author:   usr_1\n  created:  2026-10-01T00:00:00Z\n  reply-to: c_1\n  body:\n    line1\n    line2\n',
      stderr: '',
    });
    assert.equal(st.seen[1]!.body, '{"body":"line1\\nline2","reply_to":"c_1"}');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('ops: called with an OpContext alone (the station’s direct call) — the body byte for byte; the analysis request never throws', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const body = '{ "id" : "wi_1",  "slug":"pf#1" }';
  const st = await startStation(sc.dir, { 'GET /aihub/api/v1/work-items/pf%231': { status: 200, body } });
  try {
    const ctx = (socket: string): OpContext => ({
      hub: newProxyClient(socket, ''), engine: udsTransport({ socket }), ...workCalls, profile: '', identity: { user: '', step: '', task: '' },
      env: {}, cwd: sc.dir, now: () => new Date(),
    });
    const r = await fileShow(ctx(st.socket), { ref: 'pf#1', deps: false });
    assert.equal(r.wi.toString('utf8'), body);
    assert.equal(r.deps, null);
    const gone = join(sc.dir, 'gone.sock');
    assert.deepEqual(await analysisEnqueue(ctx(gone), { wiID: 'wi_1', project: 'polyforge' }), {
      state: 'failed', taskID: '', detail: `Post "http://daemon/analysis/enqueue": dial unix ${gone}: connect: no such file or directory`,
    });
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
  const st = await startStation(sc.dir, {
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
    // without the flag the request and the face stay as they were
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
  assert.equal(marshal(go.map(go.any), attrs), '{"__proto__":{"x":true},"plain":"not json","split":{"n":2,"origin":"X"}}');
  assert.equal(Object.getPrototypeOf(attrs), Object.prototype);
});
