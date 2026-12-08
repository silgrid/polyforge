// carries: apps/workstation/migrate-v02/import-v02.mjs
// External AIHub packages (no database, no capsules): files and sessions land, nothing is written to AIHub, and the
// resume list names the team AIHub's work items the v0.2 workstation left paused/blocked under this user, with the
// end-session + submit route (MIG02c §5) and, before the submit, this host named the user's primary host — only when
// the workspace is bound to the same server and project.
// Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeHost, run, runAsync, scene } from './import-helpers.mjs';

const text = s => Buffer.from(s);
const pi = [
  JSON.stringify({ type: 'session', version: 3, id: 'pi-ext', timestamp: '2026-11-20T00:00:00.000Z', cwd: '/workspace' }),
  JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
].join('\n') + '\n';

const pkg = {
  mode: 'external',
  files: [
    { path: 'files/docs/plan.md', data: text('# plan\n'), kind: 'file' },
    { path: 'sessions/pi/--workspace--/e.jsonl', data: text(pi), kind: 'session' },
  ],
  manifest: { sessions: [{ kind: 'pi', id: 'pi-ext', path: 'sessions/pi/--workspace--/e.jsonl', cwd: '/workspace', created: '2026-11-20T00:00:00.000Z', modified: '2026-11-20T00:00:01.000Z', bytes: pi.length, truncated: false, sidecars: [], piWeb: null }] },
};

const wi = (id, slug, status, assignee, fp, extra = {}) => ({ id, slug, project: 'teamproj', goal: `goal ${slug}`, status, assignee, session_fingerprint: fp, bundle_name: 'develop', attrs: {}, parent_id: null, ...extra });
const team = (mappedProject = 'teamproj') => ws => ({
  cells: [{ profile: 'default', state: 'serving', server: 'http://127.0.0.1:8420' }, { profile: 'team', state: 'serving', server: 'https://hub.example.com:38421' }],
  mappings: { team: { [ws]: mappedProject } },
  workItems: [
    wi('wi_aaaaaaaaaaaa', 'teamproj#7', 'paused', 'usr_me', 'fp1'),
    wi('wi_bbbbbbbbbbbb', 'teamproj#8', 'paused', 'usr_other', 'fp2'),
    wi('wi_cccccccccccc', 'teamproj#9', 'ready', null, null),
    wi('wi_dddddddddddd', 'teamproj#10', 'parked', 'usr_me', 'fp3'),
    wi('wi_eeeeeeeeeeee', 'teamproj#11', 'paused', 'usr_me', null),
  ],
});

function externalScene(t, mapped) {
  const s = scene(t, pkg);
  s.setPf(p => Object.assign(p, team(mapped)(s.ws)));
  return s;
}

const verbs = s => s.calls().map(c => c.argv.filter((a, i) => !(a === '--json' || a === '--profile' || c.argv[i - 1] === '--profile')).slice(0, 2).join(' '));

test('external: the preview lists this user\'s paused or blocked work items still held on the same server and project', t => {
  const s = externalScene(t);
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.target.target, { profile: 'team', server: 'https://hub.example.com:38421', project: 'teamproj' });
  assert.deepEqual(out.resume.map(r => [r.slug, r.mode, r.resumable]), [['teamproj#7', 'end-session', true], ['teamproj#10', 'end-session', true]]);
  assert.ok(out.notes.some(n => n.includes('逐张确认')));
  assert.equal(s.calls().filter(c => c.argv[0] === 'aihub').length, 0, 'no database, no G3');
});

test('external (polyforge#305 B8): the team AIHub is read page by page — a held work item past the first page (AIHub\'s default 500 rows) is still found', { timeout: 60_000 }, t => {
  const s = scene(t, pkg);
  s.setPf(p => {
    Object.assign(p, team()(s.ws));
    // 550 paused work items of other users ahead of this user's one: its row is on the second page
    for (let i = 0; i < 550; i++) p.workItems.push(wi(`wi_f${String(i).padStart(11, '0')}`, `teamproj#${100 + i}`, 'paused', 'usr_other', null));
    p.workItems.push(wi('wi_zzzzzzzzzzzz', 'teamproj#900', 'paused', 'usr_me', 'fp9'));
  });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.ok(out.resume.some(r => r.slug === 'teamproj#900'), `the work item on the second page is missing: ${JSON.stringify(out.resume.map(r => r.slug))}`);
  assert.deepEqual(out.resume.map(r => r.slug).sort(), ['teamproj#10', 'teamproj#7', 'teamproj#900']);
});

// The commands of one candidate's code block in RESUME.md, in order.
const block = (resume, id) => {
  const at = resume.indexOf(`end-session ${id} `);
  assert.ok(at >= 0, resume);
  const start = resume.lastIndexOf('```\n', at) + 4;
  return resume.slice(start, resume.indexOf('```', at)).trim().split('\n');
};

test('external: apply writes files and sessions only, and RESUME.md carries end-session, this host as the primary host, then submit for each candidate', async t => {
  const s = externalScene(t);
  s.setPf(p => { p.cells.find(c => c.profile === 'team').machine_id = 'm-newhost-team'; });
  const host = await fakeHost(t, s);
  const { code, out } = await runAsync(s, 'apply');
  assert.equal(code, 0, JSON.stringify(out));
  const written = verbs(s).filter(v => ['file create', 'file comment', 'file edit', 'remember', 'cancel', 'memory redact', 'machines primary', 'submit'].includes(v));
  assert.deepEqual(written, [], 'nothing is written to the team AIHub');
  assert.equal(readFileSync(join(s.ws, 'docs/plan.md'), 'utf8'), '# plan\n');
  assert.equal(host.sessions.size, 1);
  const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
  assert.ok(resume.includes('pf --profile team ops end-session wi_aaaaaaaaaaaa --reason "v0.2→v0.3 迁移"'), resume);
  // the team AIHub gives a work item only to its executor's primary host: still the v0.2 workstation that registered first
  for (const id of ['wi_aaaaaaaaaaaa', 'wi_dddddddddddd']) {
    assert.deepEqual(block(resume, id), [`pf --profile team ops end-session ${id} --reason "v0.2→v0.3 迁移"`,
      'pf --profile team machines primary m-newhost-team', `pf --profile team submit ${id}`], resume);
  }
  assert.ok(!resume.includes('wi_bbbbbbbbbbbb') && !resume.includes('wi_eeeeeeeeeeee'));
  assert.match(resume, /管理员或项目维护者/);
  assert.match(resume, /主主机/);
  assert.ok(!resume.includes('<本机 machine id>'), 'the machine id is filled in');

  const undone = await runAsync(s, 'undo');
  assert.equal(undone.code, 0, JSON.stringify(undone.out));
  assert.equal(existsSync(join(s.ws, 'docs/plan.md')), false);
  assert.equal(existsSync(join(s.ws, 'docs')), false);
  assert.equal(host.sessions.size, 0);
  assert.equal(undone.out.tokenRevoked, true);
  assert.deepEqual(readdirSync(s.out).sort(), ['import.json', 'package']);
});

test('external: when the Cell\'s daemon does not say its machine id, RESUME.md leaves a placeholder and says where to read the id', async t => {
  const s = externalScene(t);
  s.setPf(p => { p.refuse = { verb: 'ops status', at: 1, code: 'DAEMON-503' }; });
  await fakeHost(t, s);
  const { code, out } = await runAsync(s, 'apply');
  assert.equal(code, 0, JSON.stringify(out));
  const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
  assert.deepEqual(block(resume, 'wi_aaaaaaaaaaaa')[1], 'pf --profile team machines primary <本机 machine id>', resume);
  assert.ok(resume.includes('`pf --profile team ops status`'), resume);
});

test('external: a workspace bound to another project gets files and sessions but no resume list, and says why', async t => {
  const s = externalScene(t, 'proj');
  s.setPf(p => { p.projects.proj = { repos: [] }; });
  const preview = run(s, 'inspect');
  assert.equal(preview.code, 0, JSON.stringify(preview.out));
  assert.equal(preview.out.target.target, null);
  assert.ok(preview.out.target.problems.some(p => p.code === 'server-mismatch'));
  assert.deepEqual(preview.out.resume, []);
  await fakeHost(t, s);
  const { code, out } = await runAsync(s, 'apply');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(readFileSync(join(s.ws, 'docs/plan.md'), 'utf8'), '# plan\n');
  assert.deepEqual(out.resume, []);
  assert.ok(out.binding.problems.some(p => p.code === 'server-mismatch'));
});

test('external: the package\'s own list of held work items (externalWorkItems, hub queried at export) is used as is', async t => {
  const s = scene(t, { ...pkg, manifest: { ...pkg.manifest, externalWorkItems: { hubQueried: true, items: [
    { workItemId: 'wi_ffffffffffff', slug: 'teamproj#20', project: 'teamproj', status: 'paused', lane: 'develop', step: 'review', paused: true, heldHere: true },
    { workItemId: 'wi_gggggggggggg', slug: 'teamproj#21', project: 'teamproj', status: 'blocked', lane: 'develop', step: null, paused: false, heldHere: false },
  ] } } });
  s.setPf(p => Object.assign(p, team()(s.ws)));
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.resume.map(r => [r.slug, r.id, r.step]), [['teamproj#20', 'wi_ffffffffffff', 'review'], ['teamproj#21', 'wi_gggggggggggg', null]]);
  assert.deepEqual(verbs(s).filter(v => v.startsWith('queue')), [], 'the export already asked the team AIHub');
  assert.ok(!out.notes.some(n => n.includes('逐张确认')));
});

test('external: a bare-metal pf export (pf on the machine itself, no workstation) is described as such: its team AIHub and pf version', t => {
  const s = scene(t, { ...pkg, manifest: { ...pkg.manifest, source: { mode: 'external', project: 'teamproj', server: 'https://hub.example.com:38421',
    serverHost: 'hub.example.com', pfVersion: '0.3.0-dev.28', workspace: '/root/code/ws', home: '/root', environment: 'bare-metal',
    versions: { image: null, imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: null, bundle: null } } } });
  s.setPf(p => Object.assign(p, team()(s.ws)));
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.source.environment, 'bare-metal');
  assert.equal(out.origin, 'v0.2 裸机 pf 的导出，团队 AIHub（hub.example.com，项目 teamproj）；pf 0.3.0-dev.28');
  assert.deepEqual(out.target.target, { profile: 'team', server: 'https://hub.example.com:38421', project: 'teamproj' });
});
