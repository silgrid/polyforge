// The layout ports against the Go code's frozen answers (polyforge#286
// dev.29 B2). conformance/tables/b2-layout-xval-vectors.json was frozen from
// conformance/go/b2layoutxval at ac290ede (the tool is deleted with the Go
// pf): the Go functions (workspace, cellcfg, atomicfile) ran on the fixtures
// this test builds, its clock pinned to the table's "now", and the table
// keeps per case the tree as built, the write ops (reads, init /
// initLayout / prune / taskScratch / atomic writes, reads again) with Go's
// answers, the tree Go left behind and the read ops with Go's answers on
// that tree. This test builds each fixture in a fresh temp dir (T/<case>,
// under the table's umask) and checks:
//
//   1. the fixture is the one Go ran on (names, types, modes, bytes, link
//      targets);
//   2. writes: TS runs the write ops in order and answers as Go did (paths
//      normalized to the table's placeholders), and leaves Go's tree;
//   3. reads: TS reading the tree it wrote answers as Go did reading its
//      own — the two trees are equal by 2.
//
// The other direction the live test ran, Go reading the TS-written tree,
// follows from 2: TS leaves Go's tree byte for byte, and Go's reads of that
// tree are the frozen ones. Every string answer is compared as Go's %q
// (strconv.Quote / goQuote), lossless for invalid UTF-8.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { byteText as decodeGoString, diagnosticString as q } from '@polyforge/kernel';
import { diskBytes as encodeGoString } from '../src/layout/entries.ts';
import {
  LayoutClose, LayoutOpen, ManagedClose, ManagedOpen, hubDir, checkLayout, init, initLayout,
  isRepoClone, layoutBlock, layoutSection, layoutSectionText, notes, oldLayoutItems, readLayoutVersion, repoCloneDir,
  scratch, scratchSeams, strayEntries, taskScratch, ZeroTimeNs,
} from '../src/layout/index.ts';
import { readMode, write as atomicWrite } from '@polyforge/kernel';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// --- ops: the request vocabulary of the frozen vectors ---

interface Op {
  op: string;
  /** relative to the case root, or absolute */
  path?: string;
  name?: string;
  now?: string;
  prune?: boolean;
  mtime_only?: boolean;
  data?: string;
  perm?: number;
  /** pass the resolved path relative to the process cwd */
  relative?: boolean;
}
type Result = Record<string, unknown>;


async function runTS(o: Op): Promise<Result> {
  const p = o.path ?? '';
  try {
    switch (o.op) {
      case 'init': {
        const r = init(p);
        return { workspace: q(r.workspace), scratch: q(r.scratch), notes_file: q(r.notes_file), notes_path: q(r.notes_path) };
      }
      case 'notes': {
        const r = notes(p);
        return { name: q(r.name), dup: r.dup };
      }
      case 'layoutSection':
        return { ...layoutSection(p) };
      case 'layoutSectionText': {
        const r = layoutSectionText(p);
        return { text: q(r.text), exists: r.exists };
      }
      case 'layoutBlock':
        return { text: q(layoutBlock()) };
      case 'strayEntries':
        return { strays: strayEntries(p).map((s) => [q(s.path), q(s.dest)]) };
      case 'isRepoClone':
        return { clone: isRepoClone(p) };
      case 'repoCloneDir':
        return { dir: q(repoCloneDir(p, o.name ?? '')) };
      case 'scratch': {
        const orig = scratchSeams.changeTime;
        if (o.mtime_only) scratchSeams.changeTime = () => ZeroTimeNs;
        try {
          const r = scratch(p, BigInt(o.now!), o.prune ?? false);
          return { stale: r.stale.map(q), stray: r.stray.map(q), skipped: r.skipped.map(q) };
        } finally {
          scratchSeams.changeTime = orig;
        }
      }
      case 'taskScratch': {
        const r = await taskScratch(p, o.name ?? '', BigInt(o.now!));
        return { task_dir: q(r.taskDir), raw_dir: q(r.rawDir) };
      }
      case 'readLayoutVersion':
        return { version: q(readLayoutVersion(p)) };
      case 'oldLayoutItems':
        return { items: oldLayoutItems(p).map(q) };
      case 'checkLayout':
        return { ...checkLayout(p) };
      case 'initLayout':
        initLayout(p);
        return {};
      case 'cellDir':
        return { dir: q(hubDir(p, o.name ?? '')) };
      case 'atomicWrite':
        atomicWrite(p, Buffer.from(o.data ?? '', 'base64'), o.perm ?? 0);
        return {};
      case 'readMode': {
        const m = readMode(p);
        return { mode: m ?? 0, ok: m !== undefined };
      }
    }
    return { err: q(`unknown op ${q(o.op)}`) };
  } catch (err) {
    return { err: q((err as Error).message) };
  }
}

// --- fixtures ---

const SEC = 1_000_000_000n;
const HOUR = 3600n * SEC;
const DAY = 24n * HOUR;
interface Vector {
  op: Op;
  go: Result;
}
interface Frozen {
  name: string;
  fixture: string[];
  writes: Vector[];
  tree: string[];
  reads: Vector[];
}
const table = JSON.parse(fs.readFileSync(path.join(repoRoot, 'conformance', 'tables', 'b2-layout-xval-vectors.json'), 'utf8')) as {
  now: string;
  umask: string;
  cases: Frozen[];
};
const NOW = BigInt(table.now); // the clock Go's run was pinned to: a whole second, so utimes lands exactly

/** A builder over one case root; rel names are Go strings (lone surrogates = raw bytes). */
class Fx {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }
  abs(rel: string): Buffer {
    return encodeGoString(path.join(this.root, rel));
  }
  dir(rel: string, mode = 0o755): this {
    fs.mkdirSync(this.abs(rel), { recursive: true, mode });
    return this;
  }
  file(rel: string, body: string | Buffer, mode = 0o644): this {
    fs.mkdirSync(encodeGoString(path.dirname(path.join(this.root, rel))), { recursive: true });
    const p = this.abs(rel);
    fs.writeFileSync(p, typeof body === 'string' ? encodeGoString(body) : body);
    fs.chmodSync(p, mode);
    return this;
  }
  link(rel: string, target: string): this {
    fs.mkdirSync(encodeGoString(path.dirname(path.join(this.root, rel))), { recursive: true });
    fs.symlinkSync(target, this.abs(rel));
    return this;
  }
  age(rel: string, atNs: bigint): this {
    const s = Number(atNs / SEC);
    fs.utimesSync(this.abs(rel), s, s);
    return this;
  }
  batch(rel: string, atNs: bigint): this {
    this.file(rel + '/data.bin', 'x');
    return this.age(rel + '/data.bin', atNs).age(rel, atNs);
  }
}

/** A fixture: its name (the table's case) and the tree it builds. */
type Case = [name: string, build: (f: Fx) => void];

/** runTS over ops, one after the other (the writes build on each other). */
async function inOrder(ops: Op[]): Promise<Result[]> {
  const out: Result[] = [];
  for (const o of ops) out.push(await runTS(o));
  return out;
}

const LB = () => layoutBlock();
const managed = (inner: string, nl = '\n') => ManagedOpen + nl + inner + ManagedClose + nl;
const BAD = '\udcff\udcfe \udce2\udc82 \udcc0\udcaf'; // invalid UTF-8: ff fe, a truncated e2 82, an overlong c0 af

// A notes-file case's writes are the notes reads, init, the reads again,
// init again (idempotency); its reads are the notes reads.
const cases: Case[] = [
  ['notes absent', (f) => f.dir('ws')],
  ['empty AGENTS.md', (f) => f.file('ws/AGENTS.md', '')],
  ['empty CLAUDE.md only', (f) => f.file('ws/CLAUDE.md', '')],
  ['CRLF CLAUDE.md, managed block without layout', (f) =>
    f.file('ws/CLAUDE.md', managed('## Workspace\r\nlisting\r\n', '\r\n') + '\r\n# mine\r\n')],
  ['managed block without layout, listing without a final newline', (f) =>
    f.file('ws/AGENTS.md', ManagedOpen + '\nlisting' + ManagedClose + '\n\n# human\n')],
  ['outdated layout section', (f) =>
    f.file('ws/AGENTS.md', managed('## Workspace\n\n' + LayoutOpen + '\nold convention\n' + LayoutClose + '\n') + '\n# human\n')],
  ['current layout section (unchanged)', (f) => f.file('ws/AGENTS.md', managed(LB()) + '\n# human\n')],
  ['outdated CRLF section at the very end, no final newline', (f) =>
    f.file('ws/CLAUDE.md', ManagedOpen + '\r\n' + LayoutOpen + '\r\nold\r\n' + LayoutClose + ManagedClose)],
  ['symlinked CLAUDE.md (relative, 0640) with invalid UTF-8 in the human part', (f) => {
    f.file('shared/notes.md', '# shared ' + BAD + '\n', 0o640).dir('ws').link('ws/CLAUDE.md', '../shared/notes.md');
  }],
  ['invalid UTF-8 in the human part, no managed block', (f) => f.file('ws/AGENTS.md', '# notes — ' + BAD + '\n\nmore\n')],
  ['invalid UTF-8 before the block and inside the listing, outdated layout', (f) =>
    f.file('ws/AGENTS.md', BAD + '\n' + managed('listing ' + BAD + '\n\n' + LayoutOpen + '\nold\n' + LayoutClose + '\n') + BAD)],
  ['unclosed managed block (refused)', (f) => f.file('ws/AGENTS.md', 'x\n' + ManagedOpen + '\nno end\n')],
  ['two layout sections (refused)', (f) => f.file('ws/CLAUDE.md', managed(LB() + LB()))],
  ['stray layout close (refused)', (f) => f.file('ws/AGENTS.md', managed('a\n' + LayoutClose + '\n'))],
  ['unclosed layout section (refused)', (f) => f.file('ws/AGENTS.md', managed(LayoutOpen + '\nno end\n'))],
  ['duplicate block in CLAUDE.md beside AGENTS.md (refused)', (f) =>
    f.file('ws/AGENTS.md', '# agents\n').file('ws/CLAUDE.md', managed('listing\n'))],
  ['AGENTS.md symlinked to CLAUDE.md (one file)', (f) =>
    f.file('ws/CLAUDE.md', managed('listing\n')).link('ws/AGENTS.md', 'CLAUDE.md')],
  ['dangling CLAUDE.md symlink (refused)', (f) => f.dir('ws').link('ws/CLAUDE.md', '../missing/notes.md')],
  ['scratch is a file (refused)', (f) => f.file('ws/scratch', 'a file')],
  ['scratch/tasks is a symlink (refused)', (f) => f.dir('ws/scratch/raw').dir('elsewhere').link('ws/scratch/tasks', '../../elsewhere')],
  ['layout markers quoted in the human part only', (f) =>
    f.file('ws/CLAUDE.md', '# notes\n\nstarts at `' + LayoutOpen + '`, ends at `' + LayoutClose + '`\n')],
  ['managed block of another version (prefix match)', (f) =>
    f.file('ws/AGENTS.md', '<!-- polyforge:managed:version="0.9" -->\nlisting\n' + ManagedClose + '\n')],
  ['stray entries of every kind', (f) => {
    for (const d of ['.repo/a', 'capsules/x', '.polyforge/repo-map', '.polyforge/workflows/l', '.pi', 'docs', 'clone/.git']) f.dir('ws/' + d);
    for (const n of ['.polyforge.yaml', '.polyforge.yaml.bak-v270', 'notes.md', 'run.log', 'README.MD', 'bad\udcff.md', 'archive.tar.gz',
      '.polyforge/design.md', '.polyforge/.md', '.polyforge/state.json', 'go.work', 'CLAUDE.local.md']) f.file('ws/' + n, 'x');
    f.file('ws/.repo/r2/.git', 'gitdir: /elsewhere\n').link('ws/linkdir', 'docs');
  }],
  ['workspace root missing / a file (refused)', (f) => f.file('afile', 'x')],
  ['repo clones and pure paths', (f) =>
    f.dir('ws/.repo/ra/.git').file('ws/.repo/rb/.git', 'gitdir: x\n').dir('ws/.repo/rc').link('ws/.repo/rd/.git', '../ra/.git')],
  // --- scratch ---
  ['scratch: a conforming tree, pruned', (f) => {
    for (const c of ['raw', 'tasks', 'sessions']) f.batch(`ws/scratch/${c}/b1`, NOW - HOUR);
  }],
  ['scratch: strays of every kind, symlinked category and batch, pruned', (f) => {
    f.file('ws/scratch/loose.log', 'x').file('ws/scratch/unknown-dir/keep.txt', 'x').file('ws/scratch/raw/notes.log', 'x');
    f.file('outside/keep.txt', 'x').age('outside/keep.txt', NOW - 30n * DAY);
    f.link('ws/scratch/tasks', '../../outside').link('ws/scratch/raw/link-batch', '../../../outside');
    f.file('ws/scratch/\udcffloose', 'x').dir('ws/scratch/sessions');
    for (const p of ['ws/scratch/loose.log', 'ws/scratch/unknown-dir', 'ws/scratch/raw/notes.log']) f.age(p, NOW - 30n * DAY);
  }],
  ['scratch: retention per category, the boundary kept, prune twice', (f) => {
    f.batch('ws/scratch/raw/old-batch', NOW - 4n * DAY).batch('ws/scratch/raw/new-batch', NOW - 2n * DAY);
    f.batch('ws/scratch/raw/edge-batch', NOW - 3n * DAY).batch('ws/scratch/tasks/old-b', NOW - 15n * DAY);
    f.batch('ws/scratch/tasks/new-b', NOW - 13n * DAY).batch('ws/scratch/sessions/old-b', NOW - 15n * DAY);
    f.batch('ws/scratch/sessions/new-b', NOW - 13n * DAY).batch('ws/scratch/raw/mixed-b', NOW - 10n * DAY);
    f.file('ws/scratch/raw/mixed-b/new.txt', 'x').age('ws/scratch/raw/mixed-b/new.txt', NOW - HOUR);
    f.batch('ws/scratch/raw/bad-\udcff-batch', NOW - 9n * DAY);
    // a stale batch holding a symlink to the outside: removed, the target kept
    f.file('outside/precious', 'x').batch('ws/scratch/sessions/linky', NOW - 20n * DAY);
    f.link('ws/scratch/sessions/linky/out', '../../../../outside').age('ws/scratch/sessions/linky', NOW - 20n * DAY);
  }],
  ['scratch: a symlinked scratch (refused), no scratch at all', (f) => f.dir('target').link('ws/scratch', '../target').dir('empty')],
  ['scratch: a backdated-mtime arrival judged by its ctime', (f) =>
    f.batch('ws/scratch/raw/arrival', NOW - 30n * DAY).batch('ws/scratch/tasks/arrival', NOW - 30n * DAY)],
  ['taskScratch: dirs made, unsafe ids and a broken scratch refused', (f) => f.dir('ws').file('broken/scratch', 'x')],
  ['a workspace named by a relative path (EvalSymlinks keeps it relative)', (f) => {
    f.file('shared/notes.md', '# shared\n', 0o600).dir('ws').link('ws/CLAUDE.md', '../shared/notes.md');
    f.batch('ws/scratch/raw/old', NOW - 9n * DAY).dir('ws/scratch/tasks').dir('ws/scratch/sessions').link('dangling/CLAUDE.md', 'nowhere.md');
  }],
  // --- the Host data dir ---
  ['data dir: empty → fresh → initialized', (f) => f.dir('data')],
  ['data dir: the pre-Cell layout (refused)', (f) => f.file('data/daemon-id', 'm-x\n', 0o600).dir('data/events').link('data/git', '/nonexistent')],
  ['data dir: another layout version (refused)', (f) => f.file('data/layout-version', 'cells-v9\n')],
  ['data dir: layout-version is a directory', (f) => f.dir('data/layout-version')],
  ['data dir: a version padded with Go spaces', (f) => f.file('data/layout-version', '\u0085\t cells-v1 \r\n')],
  ['data dir: missing', (f) => f.dir('.')],
  ['data dir: a file', (f) => f.file('data', 'x')],
  // --- atomicfile ---
  ['atomicfile: create, replace read-only, rename over a directory, a file in the parent path', (f) => f.dir('t/target/sub').file('t/file', 'x')],
];

// --- running ---

function resolveOps(ops: Op[], root: string): Op[] {
  return ops.map((o) => {
    if (o.path === undefined || path.isAbsolute(o.path)) return o;
    const abs = path.join(root, o.path) + (o.path.endsWith('/') ? '/' : '');
    const { relative, ...rest } = o;
    return { ...rest, path: relative ? path.relative(process.cwd(), abs) : abs };
  });
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The table's normalization: side (the dir holding the case dirs) → <root>,
 * its form relative to the cwd → <rel-root>, a temp name's random digits →
 * N, a raw batch's random suffix → SSSSSSSS.
 */
function normalize(v: unknown, side: string): unknown {
  const rel = path.relative(process.cwd(), side);
  return JSON.parse(
    JSON.stringify(v)
      .replace(new RegExp('(?<!/)' + esc(rel + '/'), 'g'), '<rel-root>/')
      .replaceAll(side + '/', '<root>/')
      .replace(/(\/\.[^/"\\]*\.)\d+(\.tmp)/g, '$1N$2')
      .replace(/(\.tmp-)\d+/g, '$1N')
      .replace(/(\d{4}-\d{2}-\d{2}-\d{6}-[^/]*?-)[0-9a-f]{8}/g, '$1SSSSSSSS'),
  );
}

/** The tree under root: per entry its Go-quoted relative name, type, mode and bytes or link target. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: Buffer, rel: string): void => {
    const names = fs.readdirSync(abs, { encoding: 'buffer' }).sort(Buffer.compare);
    for (const n of names) {
      const p = Buffer.concat([abs, Buffer.from('/'), n]);
      const r = rel === '' ? decodeGoString(n) : rel + '/' + decodeGoString(n);
      const st = fs.lstatSync(p);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) out.push(`${q(r)} link ${q(decodeGoString(fs.readlinkSync(p, { encoding: 'buffer' })))}`);
      else if (st.isDirectory()) {
        out.push(`${q(r)} dir ${mode}`);
        walk(p, r);
      } else out.push(`${q(r)} file ${mode} ${fs.readFileSync(p).toString('base64')}`);
    }
  };
  walk(encodeGoString(root), '');
  return out.map((s) => s.replace(/(\d{4}-\d{2}-\d{2}-\d{6}-[^/]*?-)[0-9a-f]{8}/g, '$1SSSSSSSS'));
}

test('layout xval: TS against Go\'s frozen answers on the same fixtures', { timeout: 600_000 }, async (t: TestContext) => {
  const umask = process.umask(parseInt(table.umask, 8));
  t.after(() => process.umask(umask));
  assert.deepEqual(cases.map(([name]) => name), table.cases.map((c) => c.name), 'the fixtures are the table\'s cases');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-layout-xval-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const side = path.join(base, 'T');
  const T = cases.map((_, i) => path.join(side, String(i).padStart(2, '0')));
  cases.forEach(([, build], i) => build(new Fx(T[i]!)));
  for (const [i, c] of table.cases.entries()) {
    await t.test(`${c.name}: the fixture is the one Go ran on`, { timeout: 60_000 }, () => assert.deepEqual(snapshot(T[i]!), c.fixture));
  }
  /** TS's answers, checked to survive JSON (the comparison goes through it), normalized. */
  const answers = (got: Result[]): unknown => {
    assert.deepEqual(JSON.parse(JSON.stringify(got)), got);
    return normalize(got, side);
  };

  // 1. writes
  const tsW = await inOrder(table.cases.flatMap((c, i) => resolveOps(c.writes.map((v) => v.op), T[i]!)));
  let at = 0;
  let compared = 0;
  for (const [i, c] of table.cases.entries()) {
    const n = c.writes.length;
    const s = answers(tsW.slice(at, at + n));
    at += n;
    await t.test(`${c.name}: TS answers as Go did while writing`, { timeout: 60_000 }, () => assert.deepEqual(s, c.writes.map((v) => v.go)));
    await t.test(`${c.name}: TS leaves the tree Go left`, { timeout: 60_000 }, () => assert.deepEqual(snapshot(T[i]!), c.tree));
    compared += n;
  }

  // 2. reads: TS on its tree, Go (frozen) on its own — the trees are equal
  const tsR = await inOrder(table.cases.flatMap((c, i) => resolveOps(c.reads.map((v) => v.op), T[i]!)));
  at = 0;
  for (const c of table.cases) {
    const n = c.reads.length;
    const s = answers(tsR.slice(at, at + n));
    at += n;
    await t.test(`${c.name}: TS reads its files as Go read Go's`, { timeout: 60_000 }, () => assert.deepEqual(s, c.reads.map((v) => v.go)));
    compared += n;
  }
  t.diagnostic(`${cases.length} fixtures and trees, ${compared} answers compared with Go's frozen ones`);
});
