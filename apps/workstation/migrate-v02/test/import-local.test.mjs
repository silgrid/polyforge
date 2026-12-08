// carries: apps/workstation/migrate-v02/import-v02.mjs
// Built-in AIHub (local) packages end to end against the fake pf and a fake host session interface: the AIHub data as
// JSON records (no database, no schema migration), the preview, work items in parent order with new ids and rewritten references, comments with their
// replies, memories in related order (G2 flags), sessions through the host, files with the user's conflict answers,
// .repo clones, capsules and RESUME.md (G1 command), journal retries after a kill, and undo (acceptance ②③④ at the
// unit level). Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { capsuleBundle, fakeHost, git, makeRecords, repoBundle, run, runAsync, scene } from './import-helpers.mjs';

const id = (prefix, name) => `${prefix}_${name.padEnd(12, '0')}`;
const W = { P: id('wi', 'parent'), C2: id('wi', 'childtwo'), C3: id('wi', 'childthree'), X: id('wi', 'closedx'), Q: id('wi', 'orphanq'), O: id('wi', 'otherproj') };
const M = { m1: id('mem', 'one'), m2: id('mem', 'two'), m3: id('mem', 'three'), m4: id('mem', 'other'), m5: id('mem', 'gone') };
const C = { c1: id('wic', 'one'), c2: id('wic', 'two'), c3: id('wic', 'closed') };
const MUTATING = new Set(['file create', 'file edit', 'file comment', 'remember', 'memory redact', 'cancel']);
const verbOf = argv => {
  const rest = argv.filter((a, i) => !(a === '--json' || a === '--profile' || argv[i - 1] === '--profile'));
  return ['file', 'memory', 'aihub', 'cell', 'config', 'projects', 'workflows'].includes(rest[0]) ? `${rest[0]} ${rest[1]}` : rest[0];
};
const mutations = calls => calls.filter(c => MUTATING.has(verbOf(c.argv)));
const flag = (argv, name) => argv[argv.indexOf(name) + 1];
const text = s => Buffer.from(s);

/** The standard v0.2.4 workstation export (local mode): every category, built once per scene in a scratch dir. */
async function localPackage(t, { records: recordSpec = {}, withCapsules = true } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'import-v02-fixture-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const records = makeRecords({
    workItems: [
      { id: W.P, seq: 1, goal: 'Parent epic', status: 'paused', lane: 'develop', labels: ['epic'], attrs: { team: 'a' },
        content: `Parent. Children workstation#2 and workstation#3; closed ${W.X}; not ours workstation#99.` },
      { id: W.C2, seq: 2, goal: 'Child two', status: 'paused', lane: 'develop', parent: W.P, priority: 'high', milestone: 'm1', repos: ['demo-src', 'gone-repo'],
        content: `Uses memory ${M.m1}; back to workstation#1.` },
      { id: W.C3, seq: 3, goal: 'Child three', status: 'queued', lane: 'develop', parent: W.P, content: 'Third.' },
      { id: W.X, seq: 4, goal: 'Closed one', status: 'wrapped', lane: 'develop', content: 'Done long ago.' },
      { id: W.Q, seq: 5, goal: 'Orphan', status: 'paused', lane: 'oldlane', parent: W.X, content: 'Parent closed.' },
      { id: W.O, seq: 1, project: 'prj_other', goal: 'Other project open', status: 'queued', content: 'elsewhere' },
    ],
    deps: [[W.C2, W.C3]],
    comments: [
      { id: C.c1, wi: W.C2, body: `First note about ${W.P}` },
      { id: C.c2, wi: W.C2, body: 'A reply', reply: C.c1, author: 'usr_bob' },
      { id: C.c3, wi: W.X, body: 'closed comment' },
    ],
    events: [{ wi: W.X, type: 'created' }, { wi: W.X, type: 'wrapped', payload: { ok: true } }],
    memories: [
      { id: M.m1, title: 'One', body: 'memory one body', related: [M.m2], wi: W.C2, tags: ['alpha'], created: '2026-11-06T10:00:00Z' },
      { id: M.m2, title: 'Two', body: 'memory two body', related: [M.m1], created: '2026-11-06T11:00:00Z' },
      { id: M.m3, title: 'Three', body: `see ${W.C3} and workstation#3`, related: [M.m4], wi: W.X, type: 'experience.debug', visibility: 'private', created: '2026-11-06T12:00:00Z' },
      { id: M.m4, project: 'prj_other', title: 'Other', body: 'other project memory' },
      { id: M.m5, title: 'Gone', body: 'deleted', status: 'deleted' },
    ],
    conversations: [{ id: 'conv_aaaaaaaaaaaa', messages: ['hi bob', 'hi'] }, { id: 'conv_bbbbbbbbbbbb', name: 'team room', messages: ['standup'] }],
    projectRepos: [{ name: 'demo-src', url: 'https://user:tok@github.com/x/demo-src.git' }, { name: 'gone-repo', url: 'https://github.com/x/gone.git' }],
    ...recordSpec,
  });
  const capsules = withCapsules ? [
    { wi: W.C2, data: capsuleBundle(tmp, { wi: W.C2, lane: 'develop', current: 'review', steps: [['build', 'done'], ['review', 'running']], repos: { 'demo-src': 'a'.repeat(40) } }) },
    { wi: W.Q, data: capsuleBundle(tmp, { wi: W.Q, lane: 'oldlane', current: 'x', steps: [['x', 'running']] }) },
  ] : [];
  const pi = [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-old', timestamp: '2026-11-20T00:00:00.000Z', cwd: '/workspace/sub' }),
    JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hello pi' }] } }),
  ].join('\n') + '\n';
  const claude = [
    JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'c1', cwd: '/workspace', timestamp: '2026-11-21T00:00:00.000Z', message: { role: 'user', content: 'hello claude' } }),
  ].join('\n') + '\n';
  const files = [
    ...records.files,
    ...capsules.map(c => ({ path: `capsules/${c.wi}.bundle`, data: c.data, kind: 'capsule' })),
    { path: 'sessions/pi/--workspace-sub--/s1.jsonl', data: text(pi), kind: 'session' },
    { path: 'sessions/pi/--workspace--/broken.jsonl', data: text('not json at all\n'), kind: 'session' },
    { path: 'sessions/claude/projects/-workspace/c1.jsonl', data: text(claude), kind: 'session' },
    { path: 'sessions/claude/projects/-workspace/c1/subagents/agent-1.jsonl', data: text('{"x":1}\n'), kind: 'session-sidecar' },
    { path: 'files/README.md', data: text('hello from v0.2\n'), kind: 'file' },
    { path: 'files/notes/keep.txt', data: text('v02 keep\n'), kind: 'file' },
    { path: 'files/notes/save.txt', data: text('v02 save\n'), kind: 'file' },
    { path: 'files/notes/over.txt', data: text('v02 over\n'), kind: 'file' },
    { path: 'files/same.txt', data: text('same\n'), kind: 'file' },
    { path: 'files/bin/run.sh', data: text('#!/bin/sh\necho hi\n'), kind: 'file', mode: 0o755 },
    { path: 'files/sub/deep/new.txt', data: text('deep\n'), kind: 'file' },
    { path: 'repos/.repo/demo/repo.bundle', data: repoBundle(tmp, 'demo'), kind: 'repo-bundle' },
    { path: 'repos/.repo/demo/worktree.diff', data: text('diff --git a/x b/x\n'), kind: 'repo-diff' },
    { path: 'repos/.repo/demo/untracked/notes.txt', data: text('untracked\n'), kind: 'repo-untracked' },
    { path: 'scratch/raw/b1/data.json', data: text('{"batch":1}\n'), kind: 'scratch' },
  ];
  const manifest = {
    capsules: capsules.map(c => ({ workItemId: c.wi, slug: `workstation#${c.wi === W.C2 ? 2 : 5}`, status: 'paused', lane: c.wi === W.C2 ? 'develop' : 'oldlane', path: `capsules/${c.wi}.bundle`, refs: [] })),
    sessions: [
      { kind: 'pi', id: 'pi-old', path: 'sessions/pi/--workspace-sub--/s1.jsonl', cwd: '/workspace/sub', created: '2026-11-20T00:00:00.000Z', modified: '2026-11-20T00:00:01.000Z', bytes: pi.length, truncated: false, sidecars: [], piWeb: { name: 'My pi chat' }, station: null },
      { kind: 'pi', id: 'broken', path: 'sessions/pi/--workspace--/broken.jsonl', cwd: null, created: null, modified: '2026-11-20T00:00:01.000Z', bytes: 16, truncated: false, sidecars: [], piWeb: null, station: null },
      { kind: 'claude', id: 'c1', path: 'sessions/claude/projects/-workspace/c1.jsonl', cwd: '/workspace', created: '2026-11-21T00:00:00.000Z', modified: '2026-11-21T00:00:00.000Z', bytes: claude.length, truncated: false,
        sidecars: ['sessions/claude/projects/-workspace/c1/subagents/agent-1.jsonl'], piWeb: null, station: null },
    ],
    repos: [{ path: '.repo/demo', location: 'repo-dir', head: 'main', remotes: [{ name: 'origin', url: 'https://github.com/x/demo.git' }], branches: [], dirty: true,
      bundle: 'repos/.repo/demo/repo.bundle', diff: 'repos/.repo/demo/worktree.diff', untracked: ['repos/.repo/demo/untracked/notes.txt'], reason: 'unpushed' }],
    scratch: { offered: ['raw/b1', 'raw/b2'], selected: ['raw/b1'] },
    records: records.records,
  };
  return { mode: 'local', files, manifest };
}

function prepareWs(ws) {
  mkdirSync(join(ws, 'notes'), { recursive: true });
  writeFileSync(join(ws, 'notes', 'keep.txt'), 'local keep\n');
  writeFileSync(join(ws, 'notes', 'save.txt'), 'local save\n');
  writeFileSync(join(ws, 'notes', 'over.txt'), 'local over\n');
  writeFileSync(join(ws, 'same.txt'), 'same\n');
}

const decisions = (s, doc = { files: { 'notes/keep.txt': 'keep', 'notes/save.txt': 'v02', 'notes/over.txt': 'overwrite' } }) => {
  const path = join(s.out, 'decisions.json');
  writeFileSync(path, JSON.stringify(doc));
  return path;
};

async function localScene(t, options = {}, sceneOptions = {}) {
  return scene(t, await localPackage(t, options), { prepare: prepareWs, ...sceneOptions });
}

const byAttr = (pf, oldId) => pf.workItems.find(w => w.attrs?.v02?.id === oldId && w.status !== 'canceled');

test('inspect reads the JSON records (no database, no schema migration), writes nothing, and previews counts, conflicts and the resume check', async t => {
  const s = await localScene(t);
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  const calls = s.calls();
  assert.deepEqual(calls.filter(c => c.argv[0] === 'aihub'), [], 'no pf aihub: the package carries no database');
  assert.equal(existsSync(join(s.work, 'db')), false);
  assert.deepEqual(mutations(calls), [], 'inspect writes nothing through pf');
  assert.equal(out.target.target.profile, 'default');
  assert.equal(out.target.target.project, 'proj');
  assert.equal(out.counts.workItemsOpen, 4);
  assert.equal(out.recordCounts.workItems, 6, 'the package\'s own record counts are shown');
  assert.equal(out.recordCounts.users, 2);
  // where it comes from, with the versions it was exported at (MIG-EXP increment 4)
  assert.equal(out.origin, 'v0.2 工作站的导出，内置 AIHub；镜像 0.2.4，组件 0.2.4，pf 0.2.4');
  assert.deepEqual(out.recordsSource.schemaVersions.probed, { 'v0.2.1': true, 'v0.2.3': true, 'v0.2.4': true, 'v0.3.0': false });
  assert.deepEqual(out.recordsSource.tables, ['work_items', 'memories']);
  assert.equal(out.counts.workItemsReference, 2);
  assert.equal(out.counts.comments, 2);
  assert.equal(out.counts.memories, 3);
  assert.equal(out.counts.memoriesReference, 1);
  assert.equal(out.counts.sessions, 3);
  assert.equal(out.counts.filesSame, 1);
  assert.deepEqual(out.conflicts.map(c => c.path).sort(), ['notes/keep.txt', 'notes/over.txt', 'notes/save.txt']);
  assert.deepEqual(out.conflicts[0].choices, ['keep', 'v02', 'overwrite']);
  const resume = Object.fromEntries(out.resume.map(r => [r.slug, r]));
  assert.equal(resume['workstation#2'].resumable, true);
  assert.equal(resume['workstation#2'].step, 'review');
  assert.deepEqual(resume['workstation#2'].done, ['build']);
  assert.equal(resume['workstation#5'].resumable, false);
  assert.match(resume['workstation#5'].reason, /oldlane/);
  assert.equal(resume['workstation#3'].resumable, false);
  assert.ok(out.notCarried.some(line => line.includes('raw/b2')));
  // nothing landed in the workspace
  assert.equal(existsSync(join(s.ws, 'README.md')), false);
  assert.equal(s.pf().workItems.length, 0);
});

test('records of a format this importer does not list are refused before anything is read', async t => {
  const s = await localScene(t, { records: { recordsFormat: 'pf-v02-records/2' } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 1);
  assert.equal(out.code, 'pkg-records-format');
});

test('a work item record missing its id is refused as a bad record, naming the file and line', async t => {
  const s = await localScene(t, { records: { workItems: [{ seq: 1, goal: 'no id', status: 'paused' }] } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 1);
  assert.equal(out.code, 'pkg-bad-records');
  assert.match(out.detail, /records\/work-items\.jsonl:1/);
});

test('records are checked against records/schema.json: a wrong type is refused naming file, line and field', async t => {
  const s = await localScene(t, { records: { edit: tables => { tables.workItems[1].seq = '2'; } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 1);
  assert.equal(out.code, 'pkg-bad-records');
  assert.match(out.detail, /records\/work-items\.jsonl:2: .*seq.*integer/);
});

test('a field schema.json marks required but the record lacks is refused; unknown fields are ignored', async t => {
  const missing = await localScene(t, { records: { edit: tables => { delete tables.comments[0].created_at; } } });
  const refused = run(missing, 'inspect');
  assert.equal(refused.code, 1);
  assert.equal(refused.out.code, 'pkg-bad-records');
  assert.match(refused.out.detail, /records\/comments\.jsonl:1: .*created_at/);
  const extra = await localScene(t, { records: { edit: tables => { tables.workItems[0].future_field = { x: 1 }; } } });
  assert.equal(run(extra, 'inspect').code, 0);
});

test('a record file the schema does not describe is refused', async t => {
  const s = await localScene(t, { records: { editSchema: schema => { delete schema.files.events; } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 1);
  assert.equal(out.code, 'pkg-bad-records');
  assert.match(out.detail, /schema\.json.*events/);
});

test('a record file whose line count differs from records.counts is refused', async t => {
  const s = await localScene(t, { records: { counts: { comments: 9 } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 1);
  assert.equal(out.code, 'pkg-bad-records');
  assert.match(out.detail, /records\/comments\.jsonl.*9/);
});

test('a v0.3 host export (same contract) is described as such and its old workspace paths map the same way', async t => {
  const pkg = await localPackage(t);
  pkg.manifest.source = { mode: 'local', project: 'workstation', server: null, serverHost: null, pfVersion: '0.3.0',
    workspace: '/workspace/old', home: '/home/user', environment: 'v0.3-host',
    versions: { image: '0.3.0-dev.27', imageBaseLevel: 2, imageStage0: 1, imagePlatform: 'linux/amd64', components: null, bundle: null } };
  for (const session of pkg.manifest.sessions) if (session.cwd) session.cwd = session.cwd.replace('/workspace', '/workspace/old');
  pkg.manifest.sessions[0].piWeb = null;
  pkg.manifest.sessions[0].station = { id: '11111111-2222-4333-8444-555555555555', harness: 'pi', cwd: '/workspace/old/sub', title: 'Old v0.3 chat', createdAt: 1764000000000, inFlight: false };
  const s = scene(t, pkg, { prepare: prepareWs });
  const preview = run(s, 'inspect');
  assert.equal(preview.code, 0, JSON.stringify(preview.out));
  assert.equal(preview.out.source.environment, 'v0.3-host');
  assert.equal(preview.out.origin, 'v0.3 主机的导出，内置 AIHub；镜像 0.3.0-dev.27（基础层 2，stage0 1，linux/amd64），Bundle 未知，pf 0.3.0');
  const host = await fakeHost(t, s);
  const applied = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(applied.code, 0, JSON.stringify(applied.out));
  const pi = host.requests.find(r => r.method === 'POST' && r.body.harness === 'pi' && r.body.sourceKey.endsWith('s1.jsonl'));
  assert.equal(pi.body.cwd, join(s.ws, 'sub'));
  assert.equal(pi.body.title, 'Old v0.3 chat', 'the v0.3 session keeps its name');
  assert.equal(pi.body.createdAt, 1764000000000);
});

test('apply imports every category through pf and the host, with new ids and rewritten references', async t => {
  const s = await localScene(t);
  const host = await fakeHost(t, s);
  const { code, out } = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(code, 0, JSON.stringify(out));
  const pf = s.pf();
  const calls = s.calls();

  // work items: open ones of the v0.2 project only, parents first, registration tickets (no bundle, no after)
  const created = calls.filter(c => verbOf(c.argv) === 'file create').map(c => JSON.parse(c.stdin));
  assert.deepEqual(created.map(b => b.attrs.v02.slug), ['workstation#1', 'workstation#2', 'workstation#3', 'workstation#5']);
  for (const body of created) {
    assert.equal(body.bundle_name, undefined);
    assert.equal(body.after, undefined);
    assert.equal(body.project, 'proj');
    assert.equal(body.attrs.v02.import, s.pkg8);
  }
  const P = byAttr(pf, W.P);
  const C2 = byAttr(pf, W.C2);
  const C3 = byAttr(pf, W.C3);
  const Q = byAttr(pf, W.Q);
  assert.equal(C2.parent_id, P.id);
  assert.equal(C3.parent_id, P.id);
  assert.equal(Q.parent_id, null, 'a closed parent is dropped');
  assert.match(Q.content, /原父工单 workstation#4 已关闭/);
  assert.equal(C2.priority, 'high');
  assert.equal(C2.milestone, 'm1');
  // the inventory is frozen at create: one the target project cannot cover is left off (the claim then clones all)
  assert.equal(C2.repo_inventory, null);
  assert.match(C2.content, /原仓库清单 demo-src、gone-repo 里 gone-repo 不在目标项目/);
  assert.equal(C2.attrs.v02.lane, 'develop');
  assert.deepEqual(P.labels, ['epic']);
  assert.equal(P.attrs.team, 'a');
  // original author and times in the body; references rewritten, including forward ones (fixed by file edit)
  assert.match(P.content, new RegExp(`^> v0.2 导入 \\[v02:workstation#1\\]：原工单 workstation#1（${W.P}），原作者 workstation（usr_ws），创建于 2026-11-01`));
  assert.ok(P.content.includes(`Children ${C2.slug} and ${C3.slug}`), P.content);
  assert.ok(P.content.includes(`closed ${W.X}`), 'a closed work item keeps its old id');
  assert.ok(P.content.includes('not ours workstation#99'), 'unknown slugs stay as written');
  assert.ok(C2.content.includes(`back to ${P.slug}`));
  assert.ok(C2.content.includes(`Uses memory ${byMem(pf, M.m1).id}`), C2.content);
  assert.match(C3.content, new RegExp(`原依赖：等 ${C2.slug}（原 workstation#2）完成`));
  // comments: replies point at the new comment, original author and time in the body
  const comments = pf.comments.filter(c => c.work_item_id === C2.id);
  assert.equal(comments.length, 2);
  assert.ok(comments[0].body.includes(`[v02:${C.c1}]`) && comments[0].body.includes(`First note about ${P.id}`));
  assert.equal(comments[1].reply_to, comments[0].id);
  assert.match(comments[1].body, /原作者 Bob（usr_bob）/);
  // memories: related first (cycle broken and noted), new ids in --related/--work-item, frontmatter dropped, G2 key
  const remembers = calls.filter(c => verbOf(c.argv) === 'remember');
  assert.equal(remembers.length, 3);
  const m1 = byMem(pf, M.m1);
  const m2 = byMem(pf, M.m2);
  const m3 = byMem(pf, M.m3);
  const order = remembers.map(c => c.stdin.match(/\[v02:(mem_\w+)\]/)[1]);
  assert.ok(order.indexOf(M.m2) < order.indexOf(M.m1));
  assert.deepEqual(m1.related, [m2.id]);
  assert.match(m2.content, /相关记忆 mem_one0+ 与本条互相引用（环）/);
  assert.equal(m1.work_item_id, C2.id);
  assert.equal(m3.work_item_id, null);
  assert.match(m3.content, /原关联工单 workstation#4（已关闭/);
  assert.match(m3.content, /相关记忆 mem_other0+ 不在本次导入范围/);
  assert.ok(m3.content.includes(`see ${C3.id} and ${C3.slug}`));
  assert.ok(!m1.content.includes('owner_user_id:'), 'stored frontmatter is not re-sent');
  assert.match(m1.content, /^> v0.2 导入 \[v02:mem_one0+\]：原作者 workstation（usr_ws）/);
  assert.deepEqual(m1.tags, ['alpha', 'v02-import', `v02-import:${s.pkg8}`, `v02:${M.m1}`]);
  assert.equal(m1.idempotency_key, `v02:${s.pkg8}:1:${M.m1}`);
  assert.equal(m3.visibility, 'private');
  assert.equal(m3.type, 'experience.debug');
  assert.ok(!pf.memories.some(m => m.content.includes('deleted')), 'inactive memories are not imported');
  assert.ok(remembers.every(c => flag(c.argv, '--profile') === 'default'));

  // sessions: raw transcripts with sourceKey, cwd mapped to an existing workspace dir, Pi Web name as title
  const posts = host.requests.filter(r => r.method === 'POST');
  assert.equal(posts.length, 3);
  const pi = posts.find(r => r.body.sourceKey === 'sessions/pi/--workspace-sub--/s1.jsonl');
  assert.equal(pi.body.harness, 'pi');
  assert.equal(pi.body.cwd, join(s.ws, 'sub'));
  assert.equal(pi.body.title, 'My pi chat');
  assert.equal(pi.body.createdAt, Date.parse('2026-11-20T00:00:00.000Z'));
  assert.ok(pi.body.transcript.includes('"id":"pi-old"'), 'the host rewrites the transcript, the script sends it as is');
  assert.equal(pi.headers.host, 'localhost:4615');
  const claude = posts.find(r => r.body.harness === 'claude');
  assert.equal(claude.body.cwd, s.ws);
  assert.equal(host.sessions.size, 2);
  assert.equal(out.report.sessions.imported, 2);
  assert.equal(out.report.sessions.unusable.length, 1);
  assert.ok(existsSync(join(s.out, 'sessions/pi/--workspace--/broken.jsonl')), 'an unusable transcript stays as a reference file');
  assert.ok(existsSync(join(s.out, 'sessions/claude/projects/-workspace/c1/subagents/agent-1.jsonl')));

  // files: new ones written (exec bit kept), conflicts answered keep / .v02 / overwrite, identical ones untouched
  assert.equal(readFileSync(join(s.ws, 'README.md'), 'utf8'), 'hello from v0.2\n');
  assert.equal(readFileSync(join(s.ws, 'sub/deep/new.txt'), 'utf8'), 'deep\n');
  assert.ok(statSync(join(s.ws, 'bin/run.sh')).mode & 0o100);
  assert.equal(readFileSync(join(s.ws, 'notes/keep.txt'), 'utf8'), 'local keep\n');
  assert.equal(readFileSync(join(s.ws, 'notes/save.txt'), 'utf8'), 'local save\n');
  assert.equal(readFileSync(join(s.ws, 'notes/save.txt.v02'), 'utf8'), 'v02 save\n');
  assert.equal(readFileSync(join(s.ws, 'notes/over.txt'), 'utf8'), 'v02 over\n');
  assert.deepEqual(out.report.files, { written: 3, same: 1, kept: 1, v02: 1, overwritten: 1, skipped: [] });

  // .repo: cloned from the bundle, remotes restored, untracked file back, diff only as a file
  assert.equal(readFileSync(join(s.ws, '.repo/demo/README.md'), 'utf8'), '# demo\n');
  assert.equal(git(join(s.ws, '.repo/demo'), 'config', '--get', 'remote.origin.url').trim(), 'https://github.com/x/demo.git');
  assert.equal(readFileSync(join(s.ws, '.repo/demo/notes.txt'), 'utf8'), 'untracked\n');
  assert.ok(existsSync(join(s.out, 'repos/.repo/demo/worktree.diff')));

  // scratch, capsules, references, RESUME.md
  assert.ok(existsSync(join(s.out, 'scratch/raw/b1/data.json')));
  assert.ok(existsSync(join(s.out, 'capsules/workstation-2/chain.bundle')));
  const closed = readFileSync(join(s.out, 'work-items/workstation-4.md'), 'utf8');
  assert.match(closed, /closed comment/);
  assert.match(readFileSync(join(s.out, 'work-items/workstation-2.md'), 'utf8'), new RegExp(`未完成工单已导入为 ${C2.slug.replace('#', '#')}`));
  assert.ok(existsSync(join(s.out, 'work-items/other-1.md')), 'another project\'s work item is a reference');
  assert.match(readFileSync(join(s.out, 'messages/conv_aaaaaaaaaaaa.md'), 'utf8'), /### workstation（usr_ws），.*\n\nhi bob/);
  assert.match(readFileSync(join(s.out, 'messages/conv_bbbbbbbbbbbb.md'), 'utf8'), /^# 团队消息：team room/);
  assert.match(closed, /\| .* \| workstation（usr_ws） \| wrapped \|/);
  assert.match(readFileSync(join(s.out, `memories/${M.m4}.md`), 'utf8'), /other project memory/);
  const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
  assert.ok(resume.includes(`node <导入脚本> resume ${s.dir}/import.json ${C2.slug}`), resume);
  assert.match(resume, /从步骤 `review` 接着做（已完成：build）/);
  assert.match(resume, /本机没有可用的 lane oldlane/);
  assert.ok(resume.includes(`pf --profile default file dep add ${C2.slug} ${C3.slug}`));
  const idmap = JSON.parse(readFileSync(join(s.work, 'idmap.json'), 'utf8'));
  assert.equal(idmap.ids[W.P], P.id);
  assert.equal(idmap.slugs['workstation#2'], C2.slug);
  assert.equal(out.resume.find(r => r.slug === 'workstation#2').resumable, true);
  // the unpacked package is gone after a finished apply
  assert.equal(existsSync(join(s.work, 'pkg')), false);

  // applying the same package again answers "already imported" and writes nothing
  s.clearCalls();
  const again = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(again.code, 0);
  assert.equal(again.out.already, 'imported');
  assert.deepEqual(mutations(s.calls()), []);
  assert.equal(host.requests.filter(r => r.method === 'POST').length, 3);
});

test('run notes travel as one comment on each imported work item and as a section of every work item\'s reference, never as AIHub run notes', async t => {
  const evidence = 'go test ./...\n```\nok';
  const s = await localScene(t, { records: { notes: [
    { id: 'win_a', wi: W.C2, kind: 'question', title: 'keep the old name?', body: `asked about ${W.P}`, evidence, state: 'pending', mark: 'needs a person' },
    { id: 'win_b', wi: W.C2, kind: 'out_of_scope', title: 'the old script too', state: 'disagreed', resolution: 'file it', followup: W.X },
    { id: 'win_c', wi: W.X, kind: 'risk', title: 'a race', state: 'deferred', milestone: 'rc.3' },
  ] } });
  await fakeHost(t, s);
  const preview = await runAsync(s, 'inspect', '--decisions', decisions(s));
  assert.equal(preview.out.counts.notes, 2, 'the open work items\' notes');
  assert.equal(preview.out.recordCounts.notes, 3);
  const { code, out } = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.report.noteComments, 1);
  const pf = s.pf();
  const C2 = byAttr(pf, W.C2);
  const P = byAttr(pf, W.P);
  const carried = pf.comments.filter(c => c.work_item_id === C2.id && c.body.includes(`[v02-notes:${W.C2}]`));
  assert.equal(carried.length, 1);
  const body = carried[0].body;
  assert.match(body, /^> v0.2 导入 \[v02-notes:wi_childtwo0+\]：原工单 workstation#2 的运行记录 2 条/);
  assert.ok(body.includes('导入的运行记录不会写进这台主机 AIHub 的运行记录；要处理的请在这里按评论处理。'), body);
  assert.ok(body.includes('### 待确认：keep the old name?（待确认）') && body.includes('### 范围外：the old script too（已不同意）'), body);
  assert.ok(body.includes(`asked about ${P.id}`), 'old ids in the text are mapped');
  assert.ok(body.includes('````text\ngo test ./...\n```\nok\n````'), 'the evidence fence outlasts its backticks');
  assert.ok(body.includes('收尾理由：needs a person'));
  assert.ok(body.includes('结论：file it（Bob（usr_bob），2026-11-21T10:00:00Z）；后续工单 workstation#4'), body);
  // no run note is written: nothing but pf file create/comment/edit and remember reaches AIHub
  assert.ok(!s.calls().some(c => c.argv.includes('note')), 'no pf ... note call');
  // the reference material keeps every work item's notes, the closed one's too
  const closed = readFileSync(join(s.out, 'work-items/workstation-4.md'), 'utf8');
  assert.match(closed, /## 运行记录\n\n> 导入的运行记录不会写进这台主机 AIHub 的运行记录；要处理的请在这里按评论处理/);
  assert.ok(closed.includes('### 风险：a race（已延后）') && closed.includes('延后到里程碑 rc.3'), closed);
  assert.ok(readFileSync(join(s.out, 'work-items/workstation-2.md'), 'utf8').includes('### 待确认：keep the old name?（待确认）'));
  // a retry finds the comment it already wrote and writes no second
  const again = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(again.code, 0, JSON.stringify(again.out));
  assert.equal(s.pf().comments.filter(c => c.body.includes(`[v02-notes:${W.C2}]`)).length, 1);
});

function byMem(pf, oldId) {
  return pf.memories.find(m => m.tags.includes(`v02:${oldId}`) && m.status === 'active');
}

test('a kill after AIHub committed but before the journal said done is resumed without duplicates', async t => {
  const s = await localScene(t);
  await fakeHost(t, s);
  const dec = decisions(s);
  const crash = (verb, k) => s.setPf(p => { p.crash = { verb, at: (p.calls?.[verb] ?? 0) + k }; });
  for (const [verb, k] of [['file create', 2], ['file comment', 2], ['remember', 2], ['file edit', 1]]) {
    crash(verb, k);
    const failed = await runAsync(s, 'apply', '--decisions', dec);
    assert.equal(failed.code, 1, `${verb}: ${JSON.stringify(failed.out)}`);
    assert.equal(failed.out.code, 'pf-failed');
  }
  s.setPf(p => { delete p.crash; });
  const { code, out } = await runAsync(s, 'apply', '--decisions', dec);
  assert.equal(code, 0, JSON.stringify(out));
  const pf = s.pf();
  assert.equal(pf.workItems.length, 4, 'one work item per v0.2 work item');
  assert.equal(pf.comments.length, 2);
  assert.equal(pf.memories.length, 3);
  for (const wi of [W.P, W.C2, W.C3, W.Q]) assert.equal(pf.workItems.filter(w => w.attrs.v02.id === wi).length, 1);
  // the forward reference fix landed on the one P
  assert.ok(byAttr(pf, W.P).content.includes(byAttr(pf, W.C3).slug));
});

test('undo removes only what this import wrote and nobody changed, then a re-import writes anew', async t => {
  const s = await localScene(t);
  const host = await fakeHost(t, s);
  const applied = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(applied.code, 0, JSON.stringify(applied.out));
  const before = s.pf();
  const C2 = byAttr(before, W.C2);
  const m2 = byMem(before, M.m2);
  // the user works on: edits an imported file, chats in one imported session, resumes C2 (G1 binds its lane),
  // and someone else's memory carries this import's tag
  writeFileSync(join(s.ws, 'sub/deep/new.txt'), 'edited after import\n');
  [...host.sessions.values()].find(x => x.harness === 'claude').state = 'changed';
  s.setPf(p => {
    const wi = p.workItems.find(w => w.id === C2.id);
    wi.bundle_name = 'develop';
    wi.status = 'running';
    p.memories.find(m => m.id === m2.id).owner_user_id = 'usr_someone';
  });
  // a file that existed before the import and was never touched by it
  writeFileSync(join(s.ws, 'mine.txt'), 'mine\n');
  s.clearCalls();
  const { code, out } = await runAsync(s, 'undo');
  assert.equal(code, 0, JSON.stringify(out));
  const kept = Object.fromEntries(out.kept.map(k => [k.kind === 'file' || k.kind === 'session' ? `${k.kind}` : `${k.kind}:${k.target}`, k.reason]));
  assert.match(kept.file, /改动/);
  assert.match(kept.session, /新消息或改动/);
  assert.ok(out.kept.some(k => k.kind === 'wi' && /已开始续跑/.test(k.reason)));
  assert.ok(out.kept.some(k => k.kind === 'memory' && /作者不是本人/.test(k.reason)));
  const pf = s.pf();
  // work items: unclaimed registration tickets canceled, the resumed one kept
  for (const old of [W.P, W.C3, W.Q]) assert.equal(pf.workItems.find(w => w.attrs.v02.id === old).status, 'canceled');
  assert.equal(pf.workItems.find(w => w.id === C2.id).status, 'running');
  // memories: own tagged ones redacted (checked with memory show first), the other author's kept
  const redacted = s.calls().filter(c => verbOf(c.argv) === 'memory redact').map(c => c.argv.at(-1));
  assert.deepEqual(redacted.sort(), [byMem(before, M.m1).id, byMem(before, M.m3).id].sort());
  assert.equal(pf.memories.find(m => m.id === m2.id).status, 'active');
  // sessions: unchanged one deleted through the host, changed one kept; token kept because a session is kept
  assert.equal(host.sessions.size, 1);
  assert.equal(out.tokenRevoked, false);
  // files: new ones gone (and the directories the import made), the edited one kept, .v02 copy gone,
  // the overwritten file restored, pre-existing files untouched
  assert.equal(existsSync(join(s.ws, 'README.md')), false);
  assert.equal(existsSync(join(s.ws, 'bin')), false);
  assert.equal(readFileSync(join(s.ws, 'sub/deep/new.txt'), 'utf8'), 'edited after import\n');
  assert.equal(existsSync(join(s.ws, 'notes/save.txt.v02')), false);
  assert.equal(readFileSync(join(s.ws, 'notes/over.txt'), 'utf8'), 'local over\n');
  assert.equal(readFileSync(join(s.ws, 'notes/keep.txt'), 'utf8'), 'local keep\n');
  assert.equal(readFileSync(join(s.ws, 'same.txt'), 'utf8'), 'same\n');
  assert.equal(readFileSync(join(s.ws, 'mine.txt'), 'utf8'), 'mine\n');
  // the unchanged clone is removed; v02-import/<pkg8>/ keeps only the uploaded package and import.json
  assert.equal(existsSync(join(s.ws, '.repo/demo')), false);
  assert.deepEqual(readdirSync(s.out).sort(), ['import.json', 'package']);
  // a second undo re-checks what was kept and keeps it again (nothing changed meanwhile)
  const twice = await runAsync(s, 'undo');
  assert.equal(twice.code, 0, JSON.stringify(twice.out));
  assert.deepEqual(twice.out.kept.map(k => k.kind).sort(), out.kept.map(k => k.kind).sort());

  // a re-import after undo is round 2: new idempotency keys, so memories are written again
  s.clearCalls();
  const again = await runAsync(s, 'apply', '--decisions', decisions(s, { default: 'keep' }));
  assert.equal(again.code, 0, JSON.stringify(again.out));
  assert.equal(again.out.applyN, 2);
  const keys = s.calls().filter(c => verbOf(c.argv) === 'remember').map(c => flag(c.argv, '--idempotency-key'));
  assert.ok(keys.length === 3 && keys.every(k => k.startsWith(`v02:${s.pkg8}:2:`)), keys.join(' '));
  assert.equal(s.pf().memories.filter(m => m.status === 'active').length, 4);
});

test('undo revokes the token when every imported session is gone', async t => {
  const s = await localScene(t, { withCapsules: false });
  const host = await fakeHost(t, s);
  assert.equal((await runAsync(s, 'apply', '--decisions', decisions(s))).code, 0);
  const { code, out } = await runAsync(s, 'undo');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.tokenRevoked, true);
  assert.equal(host.revoked(), true);
  assert.equal(host.sessions.size, 0);
  const twice = await runAsync(s, 'undo');
  assert.equal(twice.out.already, 'undone');
});

test('undo with the host unreachable keeps the sessions, undoes the rest, and a later undo finishes them', async t => {
  const s = await localScene(t, { withCapsules: false });
  const host = await fakeHost(t, s);
  assert.equal((await runAsync(s, 'apply', '--decisions', decisions(s))).code, 0);
  const token = readFileSync(s.tokenFile, 'utf8');
  await host.close();
  const first = await runAsync(s, 'undo');
  assert.equal(first.code, 0, JSON.stringify(first.out));
  assert.deepEqual(first.out.kept.map(k => k.kind), ['session', 'session']);
  assert.equal(first.out.tokenRevoked, false);
  assert.equal(existsSync(join(s.ws, 'README.md')), false, 'everything else was undone');
  assert.equal(s.pf().memories.filter(m => m.status === 'active').length, 0);
  // the host is back (same token): the retry removes the sessions and revokes the token
  const again = await fakeHost(t, s);
  for (const [sid, record] of host.sessions) again.sessions.set(sid, record);
  writeFileSync(s.tokenFile, JSON.stringify({ ...JSON.parse(token), url: JSON.parse(readFileSync(s.tokenFile, 'utf8')).url }));
  const second = await runAsync(s, 'undo');
  assert.equal(second.code, 0, JSON.stringify(second.out));
  assert.deepEqual(second.out.kept, []);
  assert.equal(again.sessions.size, 0);
  assert.equal(second.out.tokenRevoked, true);
});

test('an unbound workspace is refused before anything is written', async t => {
  const s = await localScene(t, {}, { pfExtra: { mappings: { default: {} } } });
  const { code, out } = run(s, 'apply', '--decisions', decisions(s));
  assert.equal(code, 1);
  assert.equal(out.code, 'binding-required');
  assert.deepEqual(mutations(s.calls()), []);
  assert.equal(existsSync(join(s.ws, 'README.md')), false);
  assert.equal(existsSync(join(s.work, 'journal.jsonl')), false);
});

test('a workspace bound to several projects needs the user\'s choice in decisions.target', async t => {
  const s = await localScene(t, {}, { pfExtra: {
    cells: [{ profile: 'default', state: 'serving', server: 'http://127.0.0.1:8420' }, { profile: 'team', state: 'serving', server: 'https://hub.example.com' }],
  } });
  s.setPf(p => { p.mappings = { default: { [s.ws]: 'proj' }, team: { [s.ws]: 'teamproj' } }; });
  const preview = run(s, 'inspect');
  assert.equal(preview.code, 0);
  assert.equal(preview.out.target.target, null);
  assert.deepEqual(preview.out.target.candidates.map(c => `${c.profile}/${c.project}`), ['default/proj', 'team/teamproj']);
  assert.ok(preview.out.target.problems.some(p => p.code === 'target-required'));
  const refused = run(s, 'apply', '--decisions', decisions(s));
  assert.equal(refused.out.code, 'target-required');
  await fakeHost(t, s);
  const chosen = await runAsync(s, 'apply', '--decisions', decisions(s, { target: { profile: 'team', project: 'teamproj' }, default: 'keep' }));
  assert.equal(chosen.code, 0, JSON.stringify(chosen.out));
  const creates = s.calls().filter(c => verbOf(c.argv) === 'file create');
  assert.ok(creates.length && creates.every(c => flag(c.argv, '--profile') === 'team' && JSON.parse(c.stdin).project === 'teamproj'));
});

test('a conflict without an answer stops apply before anything is written', async t => {
  const s = await localScene(t);
  const { code, out } = run(s, 'apply', '--decisions', decisions(s, { files: { 'notes/keep.txt': 'keep' } }));
  assert.equal(code, 1);
  assert.equal(out.code, 'decisions-missing');
  assert.deepEqual(out.extra.conflicts.sort(), ['notes/over.txt', 'notes/save.txt']);
  assert.deepEqual(mutations(s.calls()), []);
  assert.equal(existsSync(join(s.ws, 'README.md')), false);
});

// ---------------------------------------------------------------------------------------------------------------
// resume: the script runs G1's `pf submit --adopt-capsule` for one imported work item and reads its answers

async function appliedScene(t, sceneOptions = {}) {
  const s = await localScene(t, {}, sceneOptions);
  await fakeHost(t, s);
  const applied = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(applied.code, 0, JSON.stringify(applied.out));
  return s;
}
const submits = s => s.calls().filter(c => verbOf(c.argv) === 'submit');

test('resume adopts the capsule through G1 and records it; asking again answers that it is resumed', async t => {
  const s = await appliedScene(t);
  const C2 = byAttr(s.pf(), W.C2);
  const { code, out } = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.placement, 'claimed');
  assert.equal(out.adopt.current_step, 'review');
  assert.equal(out.newSlug, C2.slug);
  const [call] = submits(s);
  assert.equal(flag(call.argv, '--profile'), 'default');
  assert.equal(call.argv[call.argv.indexOf('submit') + 1], C2.id);
  assert.equal(flag(call.argv, '--adopt-capsule'), join(s.out, 'capsules/workstation-2/chain.bundle'));
  const again = await runAsync(s, 'resume', C2.slug);
  assert.equal(again.code, 0);
  assert.equal(again.out.already, 'resumed');
  assert.equal(submits(s).length, 1);
});

test('auto-pull claimed first: the claim\'s DAEMON-409 is confirmed read-only (held here, chain adopted) and counts as resumed', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'race' }; });
  const { code, out } = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.confirmed, true);
  assert.equal(out.placement, 'claimed');
  const verbs = s.calls().map(c => verbOf(c.argv));
  assert.ok(verbs.includes('file show') && verbs.includes('watch'), verbs.join(' '));
});

test('a claim accepted whose adoption then fails at claim is reported as a failure naming the reason, never as resumed', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'blocked' }; });
  const first = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(first.code, 1, JSON.stringify(first.out));
  assert.equal(first.out.code, 'adopt-failed');
  assert.match(first.out.detail, /Author identity unknown/);
  // asked again (cause not fixed): pf answers ADOPT_NOT_IN_PREPARATION, the same read-only check reports the same failure
  const second = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(second.out.code, 'adopt-failed');
  assert.notEqual(second.out.already, 'resumed');
});

test('an adoption still landing is waited for (bounded) until the chain shows, then reported resumed', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'slow', reveal: 2 }; });
  const { code, out } = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.confirmed, true);
  assert.equal(out.evidence, 'capsule_adopted');
  assert.ok(s.calls().filter(c => verbOf(c.argv) === 'watch').length >= 2);
});

test('a submit only queued here is pending, not resumed; a later resume confirms it without submitting again', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'queued' }; });
  const first = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(first.code, 1, JSON.stringify(first.out));
  assert.equal(first.out.code, 'adopt-pending');
  // the daemon claims it later and the chain lands
  s.setPf(p => {
    const wi = p.workItems.find(w => w.attrs?.v02?.id === W.C2);
    wi.status = 'running';
    wi.daemon = { job: { status: 'running' }, execution: { current_step: 'review', steps: { build: { status: 'done' } } },
      events: [{ kind: 'capsule_adopted', body: { source_work_item: W.C2 } }] };
  });
  const second = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(second.code, 0, JSON.stringify(second.out));
  assert.equal(second.out.confirmed, true);
  assert.equal(submits(s).length, 1);
});

test('a DAEMON-409 whose work item this machine does not hold stays an error', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'elsewhere' }; });
  const { code, out } = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(code, 1, JSON.stringify(out));
  assert.equal(out.code, 'adopt-unconfirmed');
});

test('ADOPT_LANE_UNFIT keeps the registration ticket and is not tried again', async t => {
  const s = await appliedScene(t);
  s.setPf(p => { p.submit = { mode: 'unfit' }; });
  const first = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(first.code, 1, JSON.stringify(first.out));
  assert.equal(first.out.code, 'adopt-lane-unfit');
  assert.deepEqual(first.out.extra.missing_steps, ['x']);
  assert.equal(byAttr(s.pf(), W.C2).bundle_name, null, 'still a registration ticket');
  const second = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(second.out.code, 'adopt-lane-unfit');
  assert.equal(submits(s).length, 1);
});

test('ADOPT_CHAIN_NOT_EMPTY is reported by name and never retried', async t => {
  const s = await appliedScene(t);
  const C2 = byAttr(s.pf(), W.C2);
  s.setPf(p => { p.submit = { mode: 'chain' }; });
  const first = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(first.code, 1, JSON.stringify(first.out));
  assert.equal(first.out.code, 'adopt-chain-not-empty');
  assert.ok(first.out.detail.includes(C2.slug), first.out.detail);
  s.setPf(p => { p.submit = { mode: 'ok' }; });
  const second = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(second.out.code, 'adopt-chain-not-empty');
  assert.equal(submits(s).length, 1);
});

test('a work item that cannot resume (lane not installed here) is refused without calling pf submit', async t => {
  const s = await appliedScene(t);
  const { code, out } = await runAsync(s, 'resume', 'workstation#5');
  assert.equal(code, 1);
  assert.equal(out.code, 'not-resumable');
  assert.match(out.detail, /oldlane/);
  assert.equal(submits(s).length, 0);
});

test('missing project repos: the preview names them with the fix, apply leaves the work item a registration ticket, resume waits for them', async t => {
  const pfExtra = { projects: { proj: { repos: [{ name: 'other', url: 'https://x/other.git', description: "the team's tools, v2" }] }, teamproj: { repos: [] } } };
  const s = await localScene(t, {}, { pfExtra });
  const preview = run(s, 'inspect');
  assert.equal(preview.code, 0, JSON.stringify(preview.out));
  const row = preview.out.resume.find(r => r.slug === 'workstation#2');
  assert.equal(row.resumable, false);
  assert.deepEqual(row.missingRepos, ['demo-src']);
  const fix = preview.out.target.repoFix;
  assert.deepEqual(fix.missing, [{ name: 'demo-src', url: 'https://github.com/x/demo-src.git' }], 'the v0.2 URL without its userinfo');
  // --repos-json: the whole list as JSON, the current repos with their descriptions (--repos would drop them)
  assert.equal(fix.command, `pf --profile default projects patch proj --repos-json '[{"name":"other","url":"https://x/other.git","description":"the team'\\''s tools, v2"},{"name":"demo-src","url":"https://github.com/x/demo-src.git"}]'`);
  await fakeHost(t, s);
  const applied = await runAsync(s, 'apply', '--decisions', decisions(s));
  assert.equal(applied.code, 0, JSON.stringify(applied.out));
  const C2 = byAttr(s.pf(), W.C2);
  assert.equal(C2.repo_inventory, null);
  assert.equal(C2.bundle_name, null);
  const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
  assert.ok(resume.includes(fix.command), resume);
  assert.match(resume, /目标项目缺少仓库 demo-src/);
  const refused = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(refused.code, 1);
  assert.equal(refused.out.code, 'repos-missing');
  assert.equal(refused.out.extra.command, fix.command);
  assert.equal(submits(s).length, 0);
  // the user adds the repo (the fix command): resume goes through
  s.setPf(p => { p.projects.proj.repos.push({ name: 'demo-src', url: 'https://github.com/x/demo-src.git' }); });
  const done = await runAsync(s, 'resume', 'workstation#2');
  assert.equal(done.code, 0, JSON.stringify(done.out));
  assert.equal(submits(s).length, 1);
});
