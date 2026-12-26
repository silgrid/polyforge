import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { init, scratchSeams, ZeroTimeNs } from '@polyforge/workspace';
import { deadSocket, doctorJSON, fakeStation, find, machine, readyQueueHub, runPf, Temps } from './helpers.ts';

const t = new Temps();
const savedChange = scratchSeams.changeTime;
afterEach(async () => {
  scratchSeams.changeTime = savedChange;
  await t.cleanup();
});
const T = { timeout: 60_000 };
const DAY = 24 * 3600 * 1000;

/** Go doctorWorkspace: a machine mapping ws-polyforge, the station down. */
function doctorWorkspace() {
  const m = machine(t, deadSocket(t), ['polyforge']);
  return { m, env: m.env, ws: m.ws.polyforge! };
}

/** Go touch: a 1-byte file (parents made) with mtime/atime at. */
function touch(p: string, at: Date) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, 'x');
  utimesSync(p, at, at);
}

/** Go mtimeOnlyScratch: judge batches by mtime alone (a test cannot backdate a ctime). */
const mtimeOnly = () => {
  scratchSeams.changeTime = () => ZeroTimeNs;
};

test('TestDoctorWorkspaceLayoutCleanPasses', T, async () => {
  const { env, ws } = doctorWorkspace();
  init(ws);
  for (const d of ['.repo/polyforge', 'capsules/polyforge-1', '.polyforge/repo-map', '.pi']) mkdirSync(join(ws, d), { recursive: true });
  touch(join(ws, '.gitignore'), new Date());
  touch(join(ws, 'scratch', 'raw', 'b1', 'out.txt'), new Date());
  // www/ with a page in it is part of the layout, never a stray and never cleaned.
  touch(join(ws, 'www', 'report', 'index.html'), new Date(Date.now() - 400 * DAY));
  const { doc } = await doctorJSON(env);
  for (const name of ['workspace layout', 'workspace scratch']) assert.equal(find(doc, name).status, 'pass', find(doc, name).detail);
  assert.ok(find(doc, 'workspace layout').detail.includes('scratch/, www/, .polyforge/'), find(doc, 'workspace layout').detail);
  statSync(join(ws, 'www', 'report', 'index.html'));
});

test('TestDoctorWorkspaceLayoutWarnsWithDestination', T, async () => {
  const { env, ws } = doctorWorkspace();
  touch(join(ws, 'brief.md'), new Date());
  touch(join(ws, 'app.apk'), new Date());
  touch(join(ws, '.polyforge', 'design-review.md'), new Date());
  const r = await doctorJSON(env);
  const { status, detail } = find(r.doc, 'workspace layout');
  assert.equal(status, 'warn');
  for (const w of [join(ws, 'brief.md') + ' → aihub', join(ws, 'app.apk') + ' → scratch/', join(ws, '.polyforge', 'design-review.md') + ' → aihub', 'pf remember', 'nothing was moved or deleted']) {
    assert.ok(detail.includes(w), `${w}: ${detail}`);
  }
  assert.ok(!detail.includes('pf init'), detail);
  for (const f of ['brief.md', 'app.apk', '.polyforge/design-review.md']) statSync(join(ws, f));
  assert.equal(r.code, 1);
  assert.equal(r.doc.checks.filter((c) => c.status === 'fail').length, 1, 'the dead socket only');
});

test('TestDoctorWorkspaceNotesWithoutLayoutWarns', T, async () => {
  const { env, ws } = doctorWorkspace();
  writeFileSync(join(ws, 'CLAUDE.md'), '<!-- polyforge:managed:version="1.0" -->\n## Repos\n<!-- /polyforge:managed -->\n\n<!-- polyforge:layout --> quoted outside the block\n');
  let row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'warn');
  assert.equal(row.detail, `${join(ws, 'CLAUDE.md')} has no <!-- polyforge:layout --> section in its polyforge-managed block — initialize ${ws} in Settings › Workspaces to add it`);
  init(ws);
  row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'pass', row.detail);
});

test('TestDoctorNotesLayoutOutdatedWarns', T, async () => {
  const { env, ws } = doctorWorkspace();
  writeFileSync(join(ws, 'CLAUDE.md'), '<!-- polyforge:managed:version="1.0" -->\n## Repos\n\n<!-- polyforge:layout -->\nold convention, no categories\n<!-- /polyforge:layout -->\n\n<!-- /polyforge:managed -->\n');
  let row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.deepEqual(row, { status: 'warn', detail: `${join(ws, 'CLAUDE.md')} carries an outdated layout section — initialize ${ws} in Settings › Workspaces to refresh it` });
  init(ws);
  row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'pass', row.detail);
});

test('the layout section of an earlier release (scratch runs named <UTC time>) is outdated until workspace initialization', T, async () => {
  const { env, ws } = doctorWorkspace();
  init(ws);
  const notesFile = join(ws, 'AGENTS.md');
  const current = readFileSync(notesFile, 'utf8');
  const earlier = current
    .replace('is `<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>` (UTC);', 'is `<UTC time>-<source id>-<unique suffix>`;')
    .replace('(`<yyyy-mm-dd-hhmmss>-<id>`, UTC), its', '(`<UTC time>-<id>`), its');
  writeFileSync(notesFile, earlier);
  let row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.deepEqual(row, { status: 'warn', detail: `${notesFile} carries an outdated layout section — initialize ${ws} in Settings › Workspaces to refresh it` });
  init(ws);
  assert.equal(readFileSync(notesFile, 'utf8'), current);
  row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'pass', row.detail);
});

test('scratch batches are judged by age alone: old and new directory names alike', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  init(ws);
  const now = Date.now();
  const batch = (rel: string, ageDays: number) => {
    const p = join(ws, 'scratch', rel, 'data.bin');
    const at = new Date(now - ageDays * DAY);
    touch(p, at);
    utimesSync(dirname(p), at, at);
  };
  batch('sessions/20261207T080424Z-old-name-fresh', 1);
  batch('sessions/2026-12-07-080424-new-name-fresh', 1);
  batch('raw/20261207T080424Z-src-abcd0123', 1);
  batch('raw/2026-12-07-080424-src-abcd0123', 1);
  let row = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(row.status, 'pass', row.detail);
  batch('sessions/20261120T080424Z-old-name-stale', 15);
  batch('sessions/2026-11-20-080424-new-name-stale', 15);
  row = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(row.status, 'pass', 'the host cleans once a day: a batch past its retention alone is no warning');
  for (const rel of ['sessions/20261120T080424Z-old-name-stale', 'sessions/2026-11-20-080424-new-name-stale']) assert.ok(row.detail.includes(join(ws, 'scratch', rel)), rel);
  for (const rel of ['sessions/20261207T080424Z-old-name-fresh', 'sessions/2026-12-07-080424-new-name-fresh', 'raw/20261207T080424Z-src-abcd0123', 'raw/2026-12-07-080424-src-abcd0123']) {
    assert.ok(!row.detail.includes(join(ws, 'scratch', rel)), rel);
  }
});

test('TestDoctorWorkspaceAgentsNotes', T, async () => {
  const { env, ws } = doctorWorkspace();
  const agents = join(ws, 'AGENTS.md');
  const claude = join(ws, 'CLAUDE.md');
  writeFileSync(agents, '<!-- polyforge:managed:version="1.0" -->\n## Repos\n<!-- /polyforge:managed -->\n');
  let row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes(agents + ' has no <!-- polyforge:layout -->') && row.detail.includes('initialize ' + ws), row.detail);
  init(ws);
  assert.throws(() => lstatSync(claude), 'init created no CLAUDE.md beside AGENTS.md');
  writeFileSync(claude, '@AGENTS.md\n');
  assert.equal(find((await doctorJSON(env)).doc, 'workspace layout').status, 'pass');
  writeFileSync(claude, '<!-- polyforge:managed:version="1.0" -->\nold\n<!-- /polyforge:managed -->\n');
  row = find((await doctorJSON(env)).doc, 'workspace layout');
  assert.equal(row.status, 'warn');
  assert.equal(row.detail, `${claude} carries a duplicate polyforge-managed block — ${agents} is the canonical notes file; remove the block from CLAUDE.md by hand (pf never edits it)`);
});

test('TestDoctorScratchWarnsEveryPath', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  const old = new Date(Date.now() - 30 * DAY);
  for (let i = 0; i < 25; i++) touch(join(ws, 'scratch', `loose-${String(i).padStart(2, '0')}.log`), old);
  touch(join(ws, 'scratch', 'unknown-dir', 'keep.txt'), old);
  utimesSync(join(ws, 'scratch', 'unknown-dir'), old, old);
  touch(join(ws, 'scratch', 'raw', 'notes.log'), old);
  const { status, detail } = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(status, 'warn');
  for (let i = 0; i < 25; i++) assert.ok(detail.includes(join(ws, 'scratch', `loose-${String(i).padStart(2, '0')}.log`)), `loose-${i}`);
  for (const w of [join(ws, 'scratch', 'unknown-dir'), join(ws, 'scratch', 'raw', 'notes.log'), '--prune-scratch never removes them']) assert.ok(detail.includes(w), w);
  assert.ok(!detail.includes('… more'), 'the scratch row never caps its path list');
  statSync(join(ws, 'scratch', 'loose-00.log'));
});

test('TestDoctorScratchPrunesPerRetention', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  const now = Date.now();
  const batch = (rel: string, ageDays: number) => {
    const p = join(ws, 'scratch', rel, 'data.bin');
    const at = new Date(now - ageDays * DAY);
    touch(p, at);
    utimesSync(dirname(p), at, at);
  };
  batch('raw/old-b', 4);
  batch('raw/new-b', 2);
  batch('tasks/old-t', 15);
  batch('tasks/new-t', 13);
  batch('sessions/old-s', 15);
  batch('sessions/new-s', 13);
  touch(join(ws, 'scratch', 'loose.log'), new Date(now - 30 * DAY));
  touch(join(ws, 'scratch', 'unknown-dir', 'keep.txt'), new Date(now - 30 * DAY));
  touch(join(ws, 'keep-me.log'), new Date(now - 30 * DAY));
  const { status, detail } = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(status, 'warn');
  for (const rel of ['raw/old-b', 'tasks/old-t', 'sessions/old-s', 'loose.log', 'unknown-dir']) assert.ok(detail.includes(join(ws, 'scratch', rel)), rel);
  for (const rel of ['raw/new-b', 'tasks/new-t', 'sessions/new-s']) assert.ok(!detail.includes(join(ws, 'scratch', rel)), rel);
  for (const p of ['scratch/raw/old-b/data.bin', 'scratch/loose.log', 'keep-me.log']) statSync(join(ws, p));
  const r = await runPf(['doctor', '--prune-scratch'], env);
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes('pruned 3 batch(es)'), r.stdout);
  for (const rel of ['raw/old-b', 'tasks/old-t', 'sessions/old-s']) {
    assert.ok(r.stdout.includes(join(ws, 'scratch', rel)), rel);
    assert.throws(() => lstatSync(join(ws, 'scratch', rel)), rel);
  }
  for (const p of ['scratch/raw/new-b/data.bin', 'scratch/tasks/new-t/data.bin', 'scratch/sessions/new-s/data.bin', 'scratch/loose.log', 'scratch/unknown-dir/keep.txt', 'scratch/raw', 'scratch/tasks', 'scratch/sessions', 'keep-me.log']) {
    statSync(join(ws, p));
  }
});

test('a batch the daily cleaning leaves behind is a warning', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  init(ws);
  const batch = (name: string, ageDays: number) => {
    const p = join(ws, 'scratch', 'raw', name);
    const at = new Date(Date.now() - ageDays * DAY);
    touch(join(p, 'data.bin'), at);
    utimesSync(p, at, at);
    return p;
  };
  const due = batch('due', 4);
  let row = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(row.status, 'pass', row.detail);
  const left = batch('left', 6);
  row = find((await doctorJSON(env)).doc, 'workspace scratch');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes(due) && row.detail.includes(`the daily cleaning left 1 of them behind: ${left}`), row.detail);
  row = find((await doctorJSON(env, '--prune-scratch')).doc, 'workspace scratch');
  assert.equal(row.status, 'pass', row.detail);
});

test('the scratch row names the size of keep', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  init(ws);
  const keep = join(ws, 'scratch', 'keep');
  const scratchRow = async (...args: string[]) => (await doctorJSON(env, ...args)).doc.checks.find((c) => c.name === 'workspace scratch')! as { status: string; detail: string; items?: unknown[] };
  let row = await scratchRow();
  assert.deepEqual([row.status, row.items], ['pass', undefined]);
  assert.ok(!row.detail.includes(keep), row.detail);

  touch(join(keep, 'gate.sh'), new Date(Date.now() - 30 * DAY));
  mkdirSync(join(keep, 'data', 'deep'), { recursive: true });
  writeFileSync(join(keep, 'data', 'deep', 'dump.bin'), Buffer.alloc(3 * 1024));
  symlinkSync('/etc', join(keep, 'elsewhere'));
  row = await scratchRow('--prune-scratch');
  assert.deepEqual([row.status, row.items], ['pass', [{ name: 'scratch/keep bytes', status: 'pass', detail: '3073' }]]);
  assert.ok(row.detail.includes(`${keep} holds 3.0 KiB`), row.detail);
  statSync(join(keep, 'gate.sh'));

  touch(join(ws, 'scratch', 'loose.log'), new Date());
  row = await scratchRow();
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes(join(ws, 'scratch', 'loose.log')) && row.detail.includes(`${keep} holds 3.0 KiB`), row.detail);
});

test('TestDoctorScratchSymlinkNeverPruned', T, async () => {
  mtimeOnly();
  const { env, ws } = doctorWorkspace();
  const target = t.dir();
  const precious = join(target, 'precious');
  touch(precious, new Date(Date.now() - 30 * DAY));
  symlinkSync(target, join(ws, 'scratch'));
  const { status, detail } = find((await doctorJSON(env, '--prune-scratch')).doc, 'workspace scratch');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('not a plain directory'), detail);
  statSync(precious);
});

test('TestDoctorWorkspaceChecksSkipWithoutMapping', T, async () => {
  const st = await fakeStation(t, { status: () => '{"machine_id":"m","jobs":[],"queue":{}}', hub: readyQueueHub(new Set()) });
  const { doc } = await doctorJSON(machine(t, st.socket, []).env);
  for (const name of ['workspace layout', 'workspace scratch']) assert.deepEqual(find(doc, name), { status: 'skip', detail: 'not run: the mapping is absent' });
});
