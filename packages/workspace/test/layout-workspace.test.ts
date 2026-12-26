// The workspace layout port against
// internal/polyforge/workspace/layout_test.go, test for test and subtest
// for subtest, plus TaskScratch's own cases (Go tests them from
// internal/polyforge/task/w121_task_scratch_test.go) and TS-only cases
// (exact refusal texts, invalid UTF-8 kept, rawBatchName). Fresh temp dirs
// only.
//
// Times: Go's tests take time.Now() with nanoseconds; these take a whole
// second (nowSec) so a backdated mtime set through utimes (a double of
// seconds in libuv) lands exactly — "a batch exactly at the boundary"
// must be exact.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AgentsNotes, ClaudeNotes, DestAihub, DestDir, DestRepo, DestScratch, LayoutClose, LayoutOpen, ManagedClose, ManagedOpen,
  RawMaxAge, ReposDir, ScratchDir, ScratchKeepDir, ScratchRawDir, ScratchSessionsDir, ScratchTasksDir, init, isRepoClone, layoutBlock,
  layoutSeams, layoutSection, layoutSectionText, notes, refreshNotes, repoCloneDir, strayEntries, WwwDir,
} from '../src/layout/workspace.ts';
import { ZeroTimeNs, rawBatchName, scratch, scratchSeams, taskScratch } from '../src/layout/scratch.ts';
import { ErrDirSync } from '@polyforge/kernel';

function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ws-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function writeFile(p: string, body: string | Buffer): void {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
  fs.writeFileSync(p, body, { mode: 0o644 });
}

function readFile(p: string): string {
  return fs.readFileSync(p, 'utf8');
}

function enoent(p: string): boolean {
  try {
    fs.lstatSync(p);
    return false;
  } catch (err) {
    return (err as { code?: string }).code === 'ENOENT';
  }
}

const SEC = 1_000_000_000n;
const HOUR = 3600n * SEC;
const DAY = 24n * HOUR;

/** time.Now() truncated to a whole second, in Unix nanoseconds. */
function nowSec(): bigint {
  return BigInt(Math.floor(Date.now() / 1000)) * SEC;
}

/** os.Chtimes(p, at, at) for a whole-second at. */
function chtimes(p: string, atNs: bigint): void {
  const s = Number(atNs / SEC);
  fs.utimesSync(p, s, s);
}

// --- TestInitFreshWorkspace ---

test('TestInitFreshWorkspace: scratch/ and its categories, AGENTS.md with the convention, idempotent, no CLAUDE.md', (t) => {
  const ws = tempDir(t);
  let res = init(ws);
  assert.equal(res.scratch, 'created');
  assert.equal(res.notes_file, 'created');
  assert.ok(fs.statSync(path.join(ws, ScratchDir)).isDirectory(), 'scratch/ not created');
  for (const cat of [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir, ScratchKeepDir]) {
    assert.ok(fs.statSync(path.join(ws, ScratchDir, cat)).isDirectory(), `scratch/${cat} not created`);
  }
  const text = readFile(path.join(ws, AgentsNotes));
  for (const want of [ManagedOpen, ManagedClose, LayoutOpen, LayoutClose, 'doc.design', 'doc.review', 'doc.decision', 'doc.audit',
    'experience.*', 'fact.*', 'scratch/', '.repo/', 'capsules/', '.polyforge/', 'raw/', 'tasks/', 'sessions/', `\`scratch/${ScratchKeepDir}/\``, '3 days', '14 days',
    'agents/<id>/', '--prune-scratch']) {
    assert.ok(text.includes(want), `AGENTS.md lacks ${JSON.stringify(want)}`);
  }
  res = init(ws);
  assert.equal(res.scratch, 'exists');
  assert.equal(res.notes_file, 'unchanged');
  assert.equal(readFile(path.join(ws, AgentsNotes)), text, 'second init rewrote AGENTS.md');
  assert.equal(res.notes_path, AgentsNotes);
  assert.ok(enoent(path.join(ws, ClaudeNotes)), 'a fresh init created CLAUDE.md');
});

// --- TestInitKeepsHumanPartAndManagedListing ---

test('TestInitKeepsHumanPartAndManagedListing: inserted into the managed listing, idempotent, an outdated section replaced in place', (t) => {
  const ws = tempDir(t);
  const orig = ManagedOpen + '\n## Workspace\n\n### polyforge\nrepo listing\n' + ManagedClose + '\n\n## My notes\n\nhuman text\n';
  writeFile(path.join(ws, ClaudeNotes), orig);
  assert.equal(init(ws).notes_file, 'inserted');
  const text = readFile(path.join(ws, ClaudeNotes));
  const want = ManagedOpen + '\n## Workspace\n\n### polyforge\nrepo listing\n\n' + layoutBlock() + ManagedClose + '\n\n## My notes\n\nhuman text\n';
  assert.equal(text, want);
  assert.equal(init(ws).notes_file, 'unchanged');
  const old = text.replace(layoutBlock(), LayoutOpen + '\nold convention\n' + LayoutClose + '\n');
  writeFile(path.join(ws, ClaudeNotes), old);
  assert.equal(init(ws).notes_file, 'updated');
  assert.equal(readFile(path.join(ws, ClaudeNotes)), want);
});

// --- refreshNotes ---

test('a refresh rewrites only an outdated section', (t) => {
  const outdated = LayoutOpen + '\nold convention\n' + LayoutClose + '\n';
  const around = (section: string) => '# mine\n' + ManagedOpen + '\nlisting\n\n' + section + ManagedClose + '\n\nhuman text, no final newline';
  const ws = tempDir(t);
  const file = path.join(ws, AgentsNotes);
  writeFile(file, around(outdated));
  refreshNotes(ws);
  assert.equal(readFile(file), around(layoutBlock()));
  assert.ok(fs.statSync(path.join(ws, ScratchDir, ScratchKeepDir)).isDirectory(), 'scratch/keep not created');

  chtimes(file, nowSec() - DAY);
  const before = fs.statSync(file, { bigint: true });
  refreshNotes(ws);
  const after = fs.statSync(file, { bigint: true });
  assert.deepEqual([after.mtimeNs, after.ino], [before.mtimeNs, before.ino], 'an up-to-date file was written');

  // no notes file, no managed block, a block whose layout section somebody took out, no workspace
  for (const body of [undefined, '# mine\n', ManagedOpen + '\nlisting\n' + ManagedClose + '\n']) {
    const other = tempDir(t);
    if (body !== undefined) writeFile(path.join(other, AgentsNotes), body);
    refreshNotes(other);
    assert.deepEqual(fs.readdirSync(other), body === undefined ? [] : [AgentsNotes]);
    if (body !== undefined) assert.equal(readFile(path.join(other, AgentsNotes)), body);
  }
  refreshNotes(path.join(ws, 'gone'));
});

// --- TestInitWithoutManagedBlockPrependsOne ---

test('TestInitWithoutManagedBlockPrependsOne: a block-less notes file gets a managed block in front', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, ClaudeNotes), '# Human notes\n');
  assert.equal(init(ws).notes_file, 'inserted');
  const text = readFile(path.join(ws, ClaudeNotes));
  assert.ok(text.startsWith(ManagedOpen + '\n' + layoutBlock() + ManagedClose + '\n\n'), text);
  assert.ok(text.endsWith('# Human notes\n'), text);
});

// --- TestInitRefusesBrokenMarkersAndScratchFile ---

test('TestInitRefusesBrokenMarkersAndScratchFile: an unclosed section, a scratch file, a category file — refused, nothing written or moved', (t) => {
  const ws = tempDir(t);
  const broken = 'x\n' + ManagedOpen + '\n' + LayoutOpen + '\nno end\n' + ManagedClose + '\n';
  writeFile(path.join(ws, ClaudeNotes), broken);
  assert.throws(() => init(ws), Error, 'init accepted an unclosed layout section');
  assert.equal(readFile(path.join(ws, ClaudeNotes)), broken, 'a refused init wrote CLAUDE.md');
  const ws2 = tempDir(t);
  writeFile(path.join(ws2, ScratchDir), 'a file');
  assert.throws(() => init(ws2), Error, 'init accepted a scratch file in place of scratch/');
  const ws3 = tempDir(t);
  fs.mkdirSync(path.join(ws3, ScratchDir), { mode: 0o755 });
  writeFile(path.join(ws3, ScratchDir, ScratchTasksDir), 'a file');
  assert.throws(() => init(ws3), (err: Error) => err.message.includes(ScratchTasksDir));
  assert.ok(fs.statSync(path.join(ws3, ScratchDir, ScratchTasksDir)).isFile(), 'init moved the file away');
});

// --- TestStrayEntries ---

test('TestStrayEntries: entries outside the convention, sorted, with their destinations; an initialized workspace has none', (t) => {
  const ws = tempDir(t);
  for (const d of ['.repo/a', 'capsules/x', 'scratch', '.polyforge/repo-map', '.polyforge/watchers', '.polyforge/workflows/notes', '.polyforge/schedules/sweep', '.pi', '.claude', 'docs', 'clone/.git']) {
    fs.mkdirSync(path.join(ws, d), { recursive: true, mode: 0o755 });
  }
  for (const f of ['.polyforge.local', 'CLAUDE.md', 'AGENTS.md', 'go.work', 'go.work.sum', '.gitignore', '.mcp.json', '.env.example',
    '.polyforge.local.bak-copy', 'notes.md', 'run.log', '.polyforge/design.md', '.polyforge/state.json', '.polyforge/repo-map/x.md']) {
    writeFile(path.join(ws, f), 'x');
  }
  assert.deepEqual(strayEntries(ws), [
    { path: '.polyforge.local.bak-copy', dest: DestScratch },
    { path: '.polyforge/design.md', dest: DestAihub },
    { path: '.polyforge/schedules', dest: DestDir },
    { path: '.polyforge/state.json', dest: DestScratch },
    { path: 'clone', dest: DestRepo },
    { path: 'docs', dest: DestDir },
    { path: 'notes.md', dest: DestAihub },
    { path: 'run.log', dest: DestScratch },
  ]);
  const clean = tempDir(t);
  init(clean);
  assert.deepEqual(strayEntries(clean), [], 'an initialized workspace has strays');
});

// --- the scratch helpers: mtimeOnly, scratchBatch ---

/** layout_test.go's mtimeOnly: the age judges by mtime alone (a test cannot backdate a ctime). */
function mtimeOnly(t: TestContext): void {
  const orig = scratchSeams.changeTime;
  scratchSeams.changeTime = () => ZeroTimeNs;
  t.after(() => {
    scratchSeams.changeTime = orig;
  });
}

/** layout_test.go's scratchBatch: ws/scratch/<name>/data.bin, every path's mtime set to at. */
function scratchBatch(ws: string, name: string, atNs: bigint): void {
  const p = path.join(ws, ScratchDir, name);
  writeFile(path.join(p, 'data.bin'), 'x');
  for (const q of [path.join(p, 'data.bin'), p]) chtimes(q, atNs);
}

// --- TestScratchCategoryClean ---

test('TestScratchCategoryClean: a conforming tree, empty categories and no scratch/ report clean', (t) => {
  const now = nowSec();
  const ws = tempDir(t);
  init(ws);
  for (const cat of [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir]) scratchBatch(ws, cat + '/b1', now - HOUR);
  for (const prune of [false, true]) {
    assert.deepEqual(scratch(ws, now, prune), { stale: [], stray: [], skipped: [] }, `prune=${prune}`);
  }
  const ws2 = tempDir(t);
  for (const cat of [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir]) {
    fs.mkdirSync(path.join(ws2, ScratchDir, cat), { recursive: true, mode: 0o755 });
  }
  const rep2 = scratch(ws2, now, false);
  assert.deepEqual([rep2.stale, rep2.stray], [[], []], 'empty categories must be clean');
  assert.deepEqual(scratch(tempDir(t), now, false), { stale: [], stray: [], skipped: [] }, 'no scratch/');
});

// --- TestScratchCategoryStrays ---

test('TestScratchCategoryStrays: everything outside the categories is listed, at any age, never removed', (t) => {
  mtimeOnly(t);
  const ws = tempDir(t);
  const now = nowSec();
  const old = now - 30n * DAY;
  writeFile(path.join(ws, ScratchDir, 'loose.log'), 'x');
  writeFile(path.join(ws, ScratchDir, 'unknown-dir', 'keep.txt'), 'x');
  writeFile(path.join(ws, ScratchDir, ScratchTasksDir), 'a file');
  writeFile(path.join(ws, ScratchDir, ScratchRawDir, 'notes.log'), 'x');
  const all = [
    path.join(ws, ScratchDir, 'loose.log'),
    path.join(ws, ScratchDir, 'unknown-dir'),
    path.join(ws, ScratchDir, 'unknown-dir', 'keep.txt'),
    path.join(ws, ScratchDir, ScratchTasksDir),
    path.join(ws, ScratchDir, ScratchRawDir, 'notes.log'),
  ];
  for (const p of all) chtimes(p, old);
  const want = ['loose.log', 'raw/notes.log', 'tasks', 'unknown-dir'];
  assert.deepEqual(scratch(ws, now, false), { stale: [], stray: want, skipped: [] });
  const rep = scratch(ws, now, true);
  assert.deepEqual([rep.stray, rep.stale], [want, []], 'prune must not touch strays');
  for (const p of [all[0]!, all[2]!, all[3]!, all[4]!]) assert.ok(!enoent(p), `prune removed the stray ${p}`);
});

// --- scratch/keep ---

test('scratch/keep is never stale, stray or pruned', (t) => {
  mtimeOnly(t);
  const now = nowSec();
  const ws = tempDir(t);
  init(ws);
  scratchBatch(ws, ScratchKeepDir + '/tools', now - 30n * DAY);
  writeFile(path.join(ws, ScratchDir, ScratchKeepDir, 'loose.sh'), 'x');
  for (const p of ['loose.sh', '.']) chtimes(path.join(ws, ScratchDir, ScratchKeepDir, p), now - 30n * DAY);
  for (const prune of [false, true]) assert.deepEqual(scratch(ws, now, prune), { stale: [], stray: [], skipped: [] }, `prune=${prune}`);
  assert.deepEqual(fs.readdirSync(path.join(ws, ScratchDir, ScratchKeepDir), { recursive: true }).sort(), ['loose.sh', 'tools', 'tools/data.bin']);

  // the name taken by a file or a symlink is no keep directory
  for (const occupy of [(p: string) => writeFile(p, 'x'), (p: string) => fs.symlinkSync(path.join(ws, ScratchDir, ScratchKeepDir), p)]) {
    const other = tempDir(t);
    fs.mkdirSync(path.join(other, ScratchDir));
    occupy(path.join(other, ScratchDir, ScratchKeepDir));
    assert.deepEqual(scratch(other, now, true), { stale: [], stray: [ScratchKeepDir], skipped: [] });
  }
});

// --- TestScratchCategoryRetention ---

test('TestScratchCategoryRetention: per-category retention by the newest change of the subtree, the boundary kept, prune idempotent', (t) => {
  mtimeOnly(t);
  const ws = tempDir(t);
  const now = nowSec();
  scratchBatch(ws, ScratchRawDir + '/old-batch', now - 4n * DAY);
  scratchBatch(ws, ScratchRawDir + '/new-batch', now - 2n * DAY);
  scratchBatch(ws, ScratchRawDir + '/edge-batch', now - RawMaxAge);
  scratchBatch(ws, ScratchTasksDir + '/old-b', now - 15n * DAY);
  scratchBatch(ws, ScratchTasksDir + '/new-b', now - 13n * DAY);
  scratchBatch(ws, ScratchSessionsDir + '/old-b', now - 15n * DAY);
  scratchBatch(ws, ScratchSessionsDir + '/new-b', now - 13n * DAY);
  scratchBatch(ws, ScratchRawDir + '/mixed-b', now - 10n * DAY);
  writeFile(path.join(ws, ScratchDir, ScratchRawDir, 'mixed-b', 'new.txt'), 'x');
  chtimes(path.join(ws, ScratchDir, ScratchRawDir, 'mixed-b', 'new.txt'), now - HOUR);
  const want = ['raw/old-batch', 'sessions/old-b', 'tasks/old-b'];
  assert.deepEqual(scratch(ws, now, false), { stale: want, stray: [], skipped: [] });
  assert.deepEqual(scratch(ws, now, true).stale, want);
  assert.deepEqual(fs.readdirSync(path.join(ws, ScratchDir)).sort(), [ScratchRawDir, ScratchSessionsDir, ScratchTasksDir], 'the category roots must stay');
  for (const keep of [ScratchRawDir + '/new-batch', ScratchRawDir + '/edge-batch', ScratchRawDir + '/mixed-b', ScratchTasksDir + '/new-b', ScratchSessionsDir + '/new-b']) {
    assert.ok(!enoent(path.join(ws, ScratchDir, keep)), `prune removed ${keep}`);
  }
  for (const gone of [ScratchRawDir + '/old-batch', ScratchTasksDir + '/old-b', ScratchSessionsDir + '/old-b']) {
    assert.ok(enoent(path.join(ws, ScratchDir, gone)), `prune kept ${gone}`);
  }
  assert.deepEqual(scratch(ws, now, true).stale, [], 'a second prune must be a no-op');
});

// --- TestScratchCategoryCtimeArrival ---

test('TestScratchCategoryCtimeArrival: a backdated-mtime arrival is not stale (its ctime counts), in every category', (t) => {
  const ws = tempDir(t);
  const backdated = nowSec() - 30n * DAY;
  scratchBatch(ws, ScratchRawDir + '/arrival', backdated);
  scratchBatch(ws, ScratchTasksDir + '/arrival', backdated);
  for (const prune of [false, true]) {
    const now = BigInt(Date.now()) * 1_000_000n;
    assert.deepEqual(scratch(ws, now, prune).stale, [], `prune=${prune}`);
  }
  for (const keep of [ScratchRawDir + '/arrival', ScratchTasksDir + '/arrival']) {
    assert.ok(!enoent(path.join(ws, ScratchDir, keep)), 'prune removed a fresh arrival');
  }
});

test('a backdated-mtime arrival is not stale on a Mac either', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  const ws = tempDir(t);
  scratchBatch(ws, ScratchRawDir + '/arrival', nowSec() - 30n * DAY);
  assert.deepEqual(scratch(ws, BigInt(Date.now()) * 1_000_000n, true).stale, []);
  assert.ok(!enoent(path.join(ws, ScratchDir, ScratchRawDir, 'arrival')), 'prune removed a fresh arrival');
});

// --- the early stop of the age scan ---

test('a batch is not walked past its first fresh entry', (t) => {
  const ws = tempDir(t);
  const now = nowSec();
  const old = now - 30n * DAY;
  const names = Array.from({ length: 51 }, (_, i) => `f${String(i).padStart(2, '0')}`);
  const batch = (name: string, at: (file: string) => bigint): void => {
    const p = path.join(ws, ScratchDir, ScratchRawDir, name);
    for (const f of names) {
      writeFile(path.join(p, f), 'x');
      chtimes(path.join(p, f), at(f));
    }
    chtimes(p, old);
  };
  // a ctime cannot be backdated: count the paths looked at, judge by mtime alone
  let seen = 0;
  mtimeOnly(t);
  scratchSeams.changeTime = () => {
    seen++;
    return ZeroTimeNs;
  };
  const scan = (prune: boolean) => {
    seen = 0;
    return scratch(ws, now, prune);
  };

  batch('first-fresh', (f) => (f === 'f00' ? now - HOUR : old));
  assert.deepEqual(scan(false), { stale: [], stray: [], skipped: [] });
  assert.ok(seen <= 2, `looked at ${seen} paths of a batch whose first file is fresh`);

  batch('last-fresh', (f) => (f === 'f50' ? now - HOUR : old));
  batch('last-at-the-boundary', (f) => (f === 'f50' ? now - RawMaxAge : old));
  batch('all-old', () => old);
  assert.deepEqual(scan(false), { stale: ['raw/all-old'], stray: [], skipped: [] });
  assert.deepEqual(scan(true), { stale: ['raw/all-old'], stray: [], skipped: [] });
  assert.deepEqual(fs.readdirSync(path.join(ws, ScratchDir, ScratchRawDir)).sort(), ['first-fresh', 'last-at-the-boundary', 'last-fresh']);
});

// --- TestScratchCategorySymlinks ---

test('TestScratchCategorySymlinks: a symlinked scratch refused; symlinked categories and batches are strays; the replacement race loses to the re-scan', (t) => {
  mtimeOnly(t);
  const now = nowSec();
  const ws = tempDir(t);
  const target = tempDir(t);
  const precious = path.join(target, 'precious');
  writeFile(precious, 'x');
  chtimes(precious, now - 30n * DAY);
  fs.symlinkSync(target, path.join(ws, ScratchDir));
  for (const prune of [false, true]) {
    assert.throws(() => scratch(ws, now, prune), (err: Error) => err.message.includes('not a plain directory'));
  }
  assert.ok(!enoent(precious), 'the symlink target lost its file');
  assert.throws(() => init(ws), Error, 'init accepted a symlinked scratch');

  const ws2 = tempDir(t);
  const outside = tempDir(t);
  writeFile(path.join(outside, 'keep.txt'), 'x');
  chtimes(path.join(outside, 'keep.txt'), now - 30n * DAY);
  scratchBatch(ws2, ScratchRawDir + '/fresh-b', now - HOUR);
  fs.symlinkSync(outside, path.join(ws2, ScratchDir, ScratchTasksDir));
  let rep = scratch(ws2, now, true);
  assert.deepEqual([rep.stray, rep.stale], [['tasks'], []], 'a symlinked category must be a stray, never scanned');
  assert.ok(fs.lstatSync(path.join(ws2, ScratchDir, ScratchTasksDir)).isSymbolicLink(), 'prune removed or replaced the category symlink');
  assert.ok(!enoent(path.join(outside, 'keep.txt')), 'prune followed the category symlink');

  const ws3 = tempDir(t);
  fs.mkdirSync(path.join(ws3, ScratchDir, ScratchRawDir), { recursive: true, mode: 0o755 });
  fs.symlinkSync(outside, path.join(ws3, ScratchDir, ScratchRawDir, 'link-batch'));
  rep = scratch(ws3, now, true);
  assert.deepEqual([rep.stray, rep.stale], [['raw/link-batch'], []], 'a symlink batch must be a stray, never pruned');
  assert.ok(fs.lstatSync(path.join(ws3, ScratchDir, ScratchRawDir, 'link-batch')).isSymbolicLink(), 'prune removed the batch symlink');
  assert.ok(!enoent(path.join(outside, 'keep.txt')), 'prune followed the batch symlink');

  const ws4 = tempDir(t);
  scratchBatch(ws4, ScratchRawDir + '/stale-batch', now - 30n * DAY);
  assert.deepEqual(scratch(ws4, now, false).stale, ['raw/stale-batch'], 'the report must call the batch stale');
  fs.rmSync(path.join(ws4, ScratchDir, ScratchRawDir, 'stale-batch'), { recursive: true });
  fs.symlinkSync(outside, path.join(ws4, ScratchDir, ScratchRawDir, 'stale-batch'));
  rep = scratch(ws4, now, true);
  assert.deepEqual([rep.stale, rep.stray], [[], ['raw/stale-batch']], 'the prune run must re-scan and refuse the replacement');
  assert.ok(!enoent(path.join(outside, 'keep.txt')), 'the prune deleted through the replacement');
});

// --- TestInitMarkerEdgeCases ---

test('TestInitMarkerEdgeCases/two layout sections refused', (t) => {
  const ws = tempDir(t);
  const body = ManagedOpen + '\n' + layoutBlock() + layoutBlock() + ManagedClose + '\n';
  writeFile(path.join(ws, ClaudeNotes), body);
  assert.throws(() => init(ws), (err: Error) => err.message.includes('2'));
  assert.equal(readFile(path.join(ws, ClaudeNotes)), body, 'a refused init wrote CLAUDE.md');
});

test('TestInitMarkerEdgeCases/marker quoted in the human part is ignored', (t) => {
  const ws = tempDir(t);
  const human = '\n## notes\n\nthe section starts at `' + LayoutOpen + '` and ends at `' + LayoutClose + '`\n';
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\nlisting\n' + ManagedClose + '\n' + human);
  assert.equal(init(ws).notes_file, 'inserted');
  const want = ManagedOpen + '\nlisting\n\n' + layoutBlock() + ManagedClose + '\n' + human;
  assert.equal(readFile(path.join(ws, ClaudeNotes)), want);
  assert.equal(init(ws).notes_file, 'unchanged');
});

test('TestInitMarkerEdgeCases/CRLF kept', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\r\nlisting\r\n' + ManagedClose + '\r\n# me\r\n');
  init(ws);
  const got = readFile(path.join(ws, ClaudeNotes));
  assert.equal(got.split('\n').length, got.split('\r\n').length, `mixed line endings after init: ${JSON.stringify(got)}`);
  assert.equal(init(ws).notes_file, 'unchanged');
});

test('TestInitMarkerEdgeCases/symlinked CLAUDE.md: target written, link kept, mode kept', (t) => {
  const ws = tempDir(t);
  const real = path.join(tempDir(t), 'notes.md');
  writeFile(real, '# shared notes\n');
  fs.chmodSync(real, 0o640);
  const link = path.join(ws, ClaudeNotes);
  fs.symlinkSync(real, link);
  init(ws);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'CLAUDE.md is no longer a symlink');
  const got = readFile(real);
  assert.ok(got.includes(LayoutOpen) && got.endsWith('# shared notes\n'), got);
  assert.equal(fs.statSync(real).mode & 0o777, 0o640);
  assert.equal(fs.readdirSync(path.dirname(real)).length, 1, 'temp files left beside the target');
});

// --- TestLayoutSection ---

test('TestLayoutSection: absent, no block, marker outside the block, in place, unclosed block', (t) => {
  const cases: [string, string, boolean, boolean, boolean][] = [
    ['absent', '', false, false, false],
    ['no managed block', '# notes\n', true, false, false],
    ['marker outside the block', ManagedOpen + '\n' + ManagedClose + '\n' + LayoutOpen + '\n', true, false, false],
    ['in place', ManagedOpen + '\n' + layoutBlock() + ManagedClose + '\n', true, true, false],
    ['unclosed block', ManagedOpen + '\n' + layoutBlock(), true, false, true],
  ];
  for (const [name, body, exists, has, isErr] of cases) {
    const root = tempDir(t);
    if (body !== '') writeFile(path.join(root, ClaudeNotes), body);
    let got: { exists: boolean; has: boolean } = { exists: true, has: false };
    let err: unknown = null;
    try {
      got = layoutSection(path.join(root, ClaudeNotes));
    } catch (e) {
      err = e;
    }
    assert.deepEqual([got.exists, got.has, err !== null], [exists, has, isErr], name);
  }
});

// --- TestInitToleratesDirSyncFailure ---

test('TestInitToleratesDirSyncFailure: a directory-fsync failure is tolerated, any other write failure reported', (t) => {
  const orig = layoutSeams.write;
  t.after(() => {
    layoutSeams.write = orig;
  });
  layoutSeams.write = (p, data, perm) => {
    fs.writeFileSync(p, data, { mode: perm });
    throw new ErrDirSync('injected');
  };
  const ws = tempDir(t);
  const res = init(ws);
  assert.equal(res.notes_file, 'created');
  assert.ok(readFile(path.join(ws, AgentsNotes)).includes(LayoutOpen), 'AGENTS.md must carry the layout');
  layoutSeams.write = () => {
    throw new Error('disk full');
  };
  assert.throws(() => init(tempDir(t)), (err: Error) => err.message.includes('disk full'));
});

// --- TestInitNotesFileResolution ---

const block = () => ManagedOpen + '\n' + layoutBlock() + ManagedClose + '\n';

test('TestInitNotesFileResolution/only AGENTS.md', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, AgentsNotes), '# agents\n');
  const res = init(ws);
  assert.deepEqual([res.notes_file, res.notes_path], ['inserted', AgentsNotes]);
  assert.equal(readFile(path.join(ws, AgentsNotes)), block() + '\n# agents\n');
  assert.ok(enoent(path.join(ws, ClaudeNotes)), 'init created CLAUDE.md beside AGENTS.md');
});

test('TestInitNotesFileResolution/only CLAUDE.md', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, ClaudeNotes), '# claude\n');
  const res = init(ws);
  assert.deepEqual([res.notes_file, res.notes_path], ['inserted', ClaudeNotes]);
  assert.equal(readFile(path.join(ws, ClaudeNotes)), block() + '\n# claude\n');
  assert.ok(enoent(path.join(ws, AgentsNotes)), 'init created AGENTS.md beside CLAUDE.md');
});

test('TestInitNotesFileResolution/both, CLAUDE.md without a block', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, AgentsNotes), '# agents\n');
  writeFile(path.join(ws, ClaudeNotes), '@AGENTS.md\n');
  const res = init(ws);
  assert.deepEqual([res.notes_path, res.notes_file], [AgentsNotes, 'inserted']);
  assert.equal(readFile(path.join(ws, ClaudeNotes)), '@AGENTS.md\n', 'init touched CLAUDE.md');
});

test('TestInitNotesFileResolution/both, CLAUDE.md with a duplicate block refused', (t) => {
  const ws = tempDir(t);
  const claude = ManagedOpen + '\nlisting\n' + ManagedClose + '\n';
  writeFile(path.join(ws, AgentsNotes), '# agents\n');
  writeFile(path.join(ws, ClaudeNotes), claude);
  assert.throws(() => init(ws), (err: Error) => err.message.includes(ClaudeNotes) && err.message.includes('by hand'));
  assert.equal(readFile(path.join(ws, AgentsNotes)), '# agents\n');
  assert.equal(readFile(path.join(ws, ClaudeNotes)), claude);
});

for (const [link, target] of [[ClaudeNotes, AgentsNotes], [AgentsNotes, ClaudeNotes]] as const) {
  test(`TestInitNotesFileResolution/symlink ${link} -> ${target}`, (t) => {
    const ws = tempDir(t);
    writeFile(path.join(ws, target), ManagedOpen + '\nlisting\n' + ManagedClose + '\n');
    fs.symlinkSync(target, path.join(ws, link));
    const res = init(ws);
    assert.deepEqual([res.notes_path, res.notes_file], [AgentsNotes, 'inserted']);
    assert.ok(fs.lstatSync(path.join(ws, link)).isSymbolicLink(), `${link} is no longer a symlink`);
    assert.ok(readFile(path.join(ws, target)).includes(LayoutOpen), `${target} lacks the layout`);
  });
}

// --- TestNotes ---

test('TestNotes: the notes file resolution and the duplicate-block report', (t) => {
  const cases: [string, string, string, string, boolean][] = [
    ['neither', '', '', AgentsNotes, false],
    ['only AGENTS.md', 'x\n', '', AgentsNotes, false],
    ['only CLAUDE.md', '', 'x\n', ClaudeNotes, false],
    ['both, import only', 'x\n', '@AGENTS.md\n', AgentsNotes, false],
    ['both, duplicate block', 'x\n', ManagedOpen + '\n' + ManagedClose + '\n', AgentsNotes, true],
    ['both, unclosed duplicate block', 'x\n', ManagedOpen + '\n', AgentsNotes, true],
  ];
  for (const [name, agents, claude, want, dup] of cases) {
    const ws = tempDir(t);
    if (agents !== '') writeFile(path.join(ws, AgentsNotes), agents);
    if (claude !== '') writeFile(path.join(ws, ClaudeNotes), claude);
    assert.deepEqual(notes(ws), { name: want, dup }, name);
  }
});

// --- TestIsRepoCloneAndRepoCloneDir ---

test('TestIsRepoCloneAndRepoCloneDir: a .git directory or pointer file is a clone; RepoCloneDir is <ws>/.repo/<name>', (t) => {
  const ws = tempDir(t);
  const clone = path.join(ws, ReposDir, 'ra');
  writeFile(path.join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const wt = path.join(ws, ReposDir, 'rb');
  writeFile(path.join(wt, '.git'), 'gitdir: /elsewhere/rb.git\n');
  const plain = path.join(ws, ReposDir, 'rc');
  fs.mkdirSync(plain, { recursive: true, mode: 0o755 });
  assert.equal(isRepoClone(clone), true, '.git directory');
  assert.equal(isRepoClone(wt), true, '.git pointer file');
  assert.equal(isRepoClone(plain), false, 'no .git');
  assert.equal(isRepoClone(path.join(ws, ReposDir, 'missing')), false, 'a missing dir');
  assert.equal(repoCloneDir(ws, 'ra'), path.join(ws, '.repo', 'ra'));
});

// --- TaskScratch (Go: internal/polyforge/task/w121_task_scratch_test.go, the TaskScratch parts) ---

test('task scratch creates scratch/tasks/<id>/ and scratch/raw/<yyyy-mm-dd-hhmmss>-<id>-<hex>/', async (t) => {
  const ws = tempDir(t);
  const now = nowSec();
  const { taskDir, rawDir } = await taskScratch(ws, 'tk_1', now);
  assert.equal(taskDir, path.join(ws, ScratchDir, ScratchTasksDir, 'tk_1'));
  assert.ok(fs.statSync(taskDir).isDirectory(), 'the task directory was not created');
  const raw = fs.readdirSync(path.join(ws, ScratchDir, ScratchRawDir));
  assert.equal(raw.length, 1, 'the raw batch was not created');
  assert.match(raw[0]!, /^\d{4}-\d{2}-\d{2}-\d{6}-tk_1-[0-9a-f]+$/);
  assert.equal(rawDir, path.join(ws, ScratchDir, ScratchRawDir, raw[0]!));
  // a second task id beside it, and the same id again: the task dir is reused, a new raw batch is made
  await taskScratch(ws, 'tk_1', now);
  assert.equal(fs.readdirSync(path.join(ws, ScratchDir, ScratchRawDir)).length, 2);
});

test('task scratch refuses a broken scratch and unsafe ids', async (t) => {
  const ws = tempDir(t);
  fs.writeFileSync(path.join(ws, ScratchDir), 'a file');
  await assert.rejects(taskScratch(ws, 'tk_1', nowSec()), (err: Error) => err.message.includes('scratch'));
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', '/abs']) {
    await assert.rejects(taskScratch(tempDir(t), bad, nowSec()), {
      message: `task scratch: ${JSON.stringify(bad)} is not one safe path segment`,
    }, `TaskScratch accepted the unsafe id ${JSON.stringify(bad)}`);
  }
  const ws2 = tempDir(t);
  init(ws2);
  fs.writeFileSync(path.join(ws2, ScratchDir, ScratchTasksDir, 'tk_2'), 'x');
  await assert.rejects(taskScratch(ws2, 'tk_2', nowSec()), {
    message: `${path.join(ws2, ScratchDir, ScratchTasksDir, 'tk_2')} exists and is not a plain directory (a symlink or a file)`,
  });
});

// --- TS-only ---

test('TS: rawBatchName is <yyyy-mm-dd-hhmmss, UTC>-<id>-<suffix>', () => {
  assert.equal(rawBatchName('tk', 1764834305_123456789n, 'abcd0123'), '2025-12-04-074505-tk-abcd0123');
  assert.equal(rawBatchName('x', 0n, 's'), '1970-01-01-000000-x-s');
  assert.equal(rawBatchName('x', -1n, 's'), '1969-12-31-235959-x-s');
});

test('TS: the layout block names scratch runs <yyyy-mm-dd-hhmmss>-<id>, in UTC', () => {
  const text = layoutBlock().split('\n').map((l) => l.trim()).join(' ');
  assert.ok(text.includes('a run\'s directory is `<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>` (UTC)'), text);
  assert.ok(text.includes('one directory per run (`<yyyy-mm-dd-hhmmss>-<id>`, UTC)'), text);
  assert.ok(!text.includes('<UTC time>'), text);
});

test('TS: the refusal texts are layout.go\'s, byte for byte', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\nno end\n');
  assert.throws(() => init(ws), {
    message: `${ws}/CLAUDE.md: the polyforge-managed block has no closing <!-- /polyforge:managed --> — fix the file by hand, then re-run`,
  });
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\n' + LayoutClose + '\n' + ManagedClose + '\n');
  assert.throws(() => init(ws), {
    message: `${ws}/CLAUDE.md: a stray <!-- /polyforge:layout --> sits in the polyforge-managed block — fix the file by hand, then re-run`,
  });
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\n' + layoutBlock() + layoutBlock() + layoutBlock() + ManagedClose + '\n');
  assert.throws(() => init(ws), {
    message: `${ws}/CLAUDE.md: the polyforge-managed block carries 3 <!-- polyforge:layout --> sections — keep one, then re-run`,
  });
  writeFile(path.join(ws, ClaudeNotes), ManagedOpen + '\n' + LayoutOpen + '\n' + ManagedClose + '\n');
  assert.throws(() => layoutSectionText(path.join(ws, ClaudeNotes)), {
    message: '<!-- polyforge:layout --> has no closing <!-- /polyforge:layout --> inside the polyforge-managed block — fix the file by hand, then re-run',
  });
  const dup = tempDir(t);
  writeFile(path.join(dup, AgentsNotes), 'x\n');
  writeFile(path.join(dup, ClaudeNotes), ManagedOpen + '\n');
  assert.throws(() => init(dup), {
    message: `${dup}/CLAUDE.md carries a polyforge-managed block, but AGENTS.md is the workspace notes file — remove the block from CLAUDE.md by hand, then re-run`,
  });
  const dangling = tempDir(t);
  fs.symlinkSync(path.join(dangling, 'missing.md'), path.join(dangling, ClaudeNotes));
  assert.throws(() => init(dangling), {
    message: `${dangling}/CLAUDE.md is a symlink that does not resolve: lstat ${dangling}/missing.md: no such file or directory`,
  });
  const scratchFile = tempDir(t);
  writeFile(path.join(scratchFile, ScratchDir), 'x');
  assert.throws(() => init(scratchFile), {
    message: `${scratchFile}/scratch exists and is not a plain directory (a symlink or a file)`,
  });
  assert.throws(() => init(path.join(scratchFile, 'missing')), {
    message: `stat ${scratchFile}/missing: no such file or directory`,
  });
  assert.throws(() => init(path.join(scratchFile, ScratchDir)), { message: `${scratchFile}/scratch is not a directory` });
  const link = tempDir(t);
  fs.symlinkSync(tempDir(t), path.join(link, ScratchDir));
  assert.throws(() => scratch(link, nowSec(), false), {
    message: `${link}/scratch is not a plain directory (a symlink or a file) — not scanned or pruned`,
  });
});

test('TS: invalid UTF-8 bytes in the human part survive init byte for byte', (t) => {
  const ws = tempDir(t);
  const human = Buffer.concat([Buffer.from('# notes \xe2\x80\x94 '), Buffer.from([0xff, 0xfe, 0xe2, 0x82, 0x0a, 0xc0, 0xaf, 0x0a])]);
  writeFile(path.join(ws, AgentsNotes), human);
  init(ws);
  const got = fs.readFileSync(path.join(ws, AgentsNotes));
  const want = Buffer.concat([Buffer.from(block() + '\n'), human]);
  assert.ok(got.equals(want), 'the human part changed');
  assert.equal(init(ws).notes_file, 'unchanged');
});

test('TS: layoutSectionText answers the section with \\n line endings, "" without a block or section, and exists=false for a missing file', (t) => {
  const ws = tempDir(t);
  const p = path.join(ws, ClaudeNotes);
  assert.deepEqual(layoutSectionText(p), { text: '', exists: false });
  writeFile(p, '# none\n');
  assert.deepEqual(layoutSectionText(p), { text: '', exists: true });
  writeFile(p, (ManagedOpen + '\n' + layoutBlock() + ManagedClose + '\n').replaceAll('\n', '\r\n'));
  assert.deepEqual(layoutSectionText(p), { text: layoutBlock().slice(0, -1), exists: true });
});

test('TS: strayEntries — Go\'s filepath.Ext (a dot name is its own extension), upper-case extensions, a .polyforge file', (t) => {
  const ws = tempDir(t);
  writeFile(path.join(ws, 'README.MD'), 'x');
  writeFile(path.join(ws, '.polyforge', '.md'), 'x');
  writeFile(path.join(ws, 'archive.tar.gz'), 'x');
  assert.deepEqual(strayEntries(ws), [
    { path: '.polyforge/.md', dest: DestAihub },
    { path: 'README.MD', dest: DestAihub },
    { path: 'archive.tar.gz', dest: DestScratch },
  ]);
  const gen = tempDir(t);
  writeFile(path.join(gen, '.polyforge'), 'a file');
  assert.deepEqual(strayEntries(gen), []);
  assert.throws(() => strayEntries(path.join(gen, 'missing')), { message: `open ${gen}/missing: no such file or directory` });
});

test('TS: a batch named with invalid UTF-8 is judged, reported and pruned by its bytes', (t) => {
  mtimeOnly(t);
  const ws = tempDir(t);
  const now = nowSec();
  const raw = Buffer.concat([Buffer.from(path.join(ws, ScratchDir, ScratchRawDir) + '/bad-'), Buffer.from([0xff]), Buffer.from('-b')]);
  fs.mkdirSync(raw, { recursive: true });
  fs.writeFileSync(Buffer.concat([raw, Buffer.from('/data.bin')]), 'x');
  for (const p of [Buffer.concat([raw, Buffer.from('/data.bin')]), raw]) fs.utimesSync(p, Number((now - 5n * DAY) / SEC), Number((now - 5n * DAY) / SEC));
  assert.deepEqual(scratch(ws, now, false).stale, ['raw/bad-\udcff-b']);
  assert.deepEqual(scratch(ws, now, true), { stale: ['raw/bad-\udcff-b'], stray: [], skipped: [] });
  assert.equal(fs.existsSync(raw), false, 'the batch was not removed');
});

test('TS: a relative workspace path works for scratch prune (the anchor resolves it)', (t) => {
  mtimeOnly(t);
  const ws = tempDir(t);
  const now = nowSec();
  scratchBatch(ws, ScratchRawDir + '/old', now - 5n * DAY);
  const rel = path.relative(process.cwd(), ws);
  assert.deepEqual(scratch(rel, now, true), { stale: ['raw/old'], stray: [], skipped: [] });
  assert.ok(enoent(path.join(ws, ScratchDir, ScratchRawDir, 'old')));
});

test('TS: init makes www/ and keeps what it holds; www/ is no stray; the layout block names it and its /files/ address', (t) => {
  const ws = tempDir(t);
  assert.equal(init(ws).www, 'created');
  assert.ok(fs.lstatSync(path.join(ws, WwwDir)).isDirectory(), 'www/ not created');
  fs.mkdirSync(path.join(ws, WwwDir, 'report'));
  fs.writeFileSync(path.join(ws, WwwDir, 'report', 'index.html'), '<p>kept</p>');
  assert.equal(init(ws).www, 'exists');
  assert.equal(fs.readFileSync(path.join(ws, WwwDir, 'report', 'index.html'), 'utf8'), '<p>kept</p>');
  assert.deepEqual(strayEntries(ws), []);
  const text = layoutBlock().split('\n').map((l) => l.trim()).join(' ');
  assert.ok(text.includes('`www/` — static pages for the browser'), text);
  assert.ok(text.includes('`/files/<workspace>/<folder>/`'), text);
  // A www that is not a plain directory is refused, as scratch is: never followed.
  const linked = tempDir(t);
  fs.symlinkSync(ws, path.join(linked, WwwDir));
  assert.throws(() => init(linked), /www exists and is not a plain directory/);
});
