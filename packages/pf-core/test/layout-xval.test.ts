// The layout ports against the Go code itself (polyforge#286 dev.29 B2):
// conformance/go/b2layoutxval runs the Go functions (workspace,
// cellcfg, atomicfile) on fixtures this test builds twice in a fresh temp
// dir — G/<case> for Go, T/<case> for TS, byte-identical — and every
// answer is compared, both directions:
//
//   1. writes: the same op list (reads, init / initLayout / prune /
//      taskScratch / atomic writes, reads again) runs on G by Go and on T
//      by TS; the answers match (paths normalized G|T → X) and the trees
//      left behind are identical (names, types, modes, bytes, link
//      targets);
//   2. cross reads: Go and TS each read both G (Go-written) and T
//      (TS-written); TS's answers on G equal Go's on G, Go's on T equal
//      TS's on T.
//
// Every string answer is compared as Go's %q (strconv.Quote / goQuote),
// lossless for invalid UTF-8. The Go tool is built once per run; the test
// is skipped, visibly, only when `go` is not on PATH.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeGoString, encodeGoString, goQuote } from '../src/config/go/text.ts';
import {
  ClaudeNotes, AgentsNotes, LayoutClose, LayoutOpen, ManagedClose, ManagedOpen, cellDir, checkLayout, init, initLayout,
  isRepoClone, layoutBlock, layoutSection, layoutSectionText, notes, oldLayoutItems, readLayoutVersion, repoCloneDir,
  scratch, scratchSeams, strayEntries, taskScratch, ZeroTimeNs,
} from '../src/layout/index.ts';
import { readMode, write as atomicWrite } from '../src/atomicfile/index.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const goOnPath = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;

// --- ops: the request vocabulary both sides answer ---

interface Op {
  op: string;
  /** relative to the case root (resolved per side), or absolute */
  path?: string;
  name?: string;
  now?: string;
  prune?: boolean;
  mtime_only?: boolean;
  data?: string;
  perm?: number;
  /** pass the resolved path relative to the process cwd (both sides share it) */
  relative?: boolean;
}
type Result = Record<string, unknown>;

const q = goQuote;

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
        return { dir: q(cellDir(p, o.name ?? '')) };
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
const NOW = BigInt(Math.floor(Date.now() / 1000)) * SEC; // a whole second: utimes lands exactly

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

interface Case {
  name: string;
  build(f: Fx): void;
  /** phase 1: run on its own side by each implementation (may write) */
  writes: Op[];
  /** phase 2: read-only, run on both sides by both implementations */
  reads: Op[];
}

const notesReads = (ws = 'ws'): Op[] => [
  { op: 'notes', path: ws },
  { op: 'layoutSection', path: `${ws}/${AgentsNotes}` },
  { op: 'layoutSection', path: `${ws}/${ClaudeNotes}` },
  { op: 'layoutSectionText', path: `${ws}/${AgentsNotes}` },
  { op: 'layoutSectionText', path: `${ws}/${ClaudeNotes}` },
  { op: 'strayEntries', path: ws },
  { op: 'scratch', path: ws, now: String(NOW), mtime_only: true },
];

/** A notes-file case: reads, init, reads, init again (idempotency). */
/** runTS over ops, one after the other (the writes build on each other). */
async function inOrder(ops: Op[]): Promise<Result[]> {
  const out: Result[] = [];
  for (const o of ops) out.push(await runTS(o));
  return out;
}

function notesCase(name: string, build: (f: Fx) => void): Case {
  return {
    name,
    build,
    writes: [...notesReads(), { op: 'init', path: 'ws' }, ...notesReads(), { op: 'init', path: 'ws' }],
    reads: notesReads(),
  };
}

const LB = () => layoutBlock();
const managed = (inner: string, nl = '\n') => ManagedOpen + nl + inner + ManagedClose + nl;
const BAD = '\udcff\udcfe \udce2\udc82 \udcc0\udcaf'; // invalid UTF-8: ff fe, a truncated e2 82, an overlong c0 af

const cases: Case[] = [
  notesCase('notes absent', (f) => f.dir('ws')),
  notesCase('empty AGENTS.md', (f) => f.file('ws/AGENTS.md', '')),
  notesCase('empty CLAUDE.md only', (f) => f.file('ws/CLAUDE.md', '')),
  notesCase('CRLF CLAUDE.md, managed block without layout', (f) =>
    f.file('ws/CLAUDE.md', managed('## Workspace\r\nlisting\r\n', '\r\n') + '\r\n# mine\r\n')),
  notesCase('managed block without layout, listing without a final newline', (f) =>
    f.file('ws/AGENTS.md', ManagedOpen + '\nlisting' + ManagedClose + '\n\n# human\n')),
  notesCase('outdated layout section', (f) =>
    f.file('ws/AGENTS.md', managed('## Workspace\n\n' + LayoutOpen + '\nold convention\n' + LayoutClose + '\n') + '\n# human\n')),
  notesCase('current layout section (unchanged)', (f) => f.file('ws/AGENTS.md', managed(LB()) + '\n# human\n')),
  notesCase('outdated CRLF section at the very end, no final newline', (f) =>
    f.file('ws/CLAUDE.md', ManagedOpen + '\r\n' + LayoutOpen + '\r\nold\r\n' + LayoutClose + ManagedClose)),
  notesCase('symlinked CLAUDE.md (relative, 0640) with invalid UTF-8 in the human part', (f) => {
    f.file('shared/notes.md', '# shared ' + BAD + '\n', 0o640).dir('ws').link('ws/CLAUDE.md', '../shared/notes.md');
  }),
  notesCase('invalid UTF-8 in the human part, no managed block', (f) => f.file('ws/AGENTS.md', '# notes — ' + BAD + '\n\nmore\n')),
  notesCase('invalid UTF-8 before the block and inside the listing, outdated layout', (f) =>
    f.file('ws/AGENTS.md', BAD + '\n' + managed('listing ' + BAD + '\n\n' + LayoutOpen + '\nold\n' + LayoutClose + '\n') + BAD)),
  notesCase('unclosed managed block (refused)', (f) => f.file('ws/AGENTS.md', 'x\n' + ManagedOpen + '\nno end\n')),
  notesCase('two layout sections (refused)', (f) => f.file('ws/CLAUDE.md', managed(LB() + LB()))),
  notesCase('stray layout close (refused)', (f) => f.file('ws/AGENTS.md', managed('a\n' + LayoutClose + '\n'))),
  notesCase('unclosed layout section (refused)', (f) => f.file('ws/AGENTS.md', managed(LayoutOpen + '\nno end\n'))),
  notesCase('duplicate block in CLAUDE.md beside AGENTS.md (refused)', (f) =>
    f.file('ws/AGENTS.md', '# agents\n').file('ws/CLAUDE.md', managed('listing\n'))),
  notesCase('AGENTS.md symlinked to CLAUDE.md (one file)', (f) =>
    f.file('ws/CLAUDE.md', managed('listing\n')).link('ws/AGENTS.md', 'CLAUDE.md')),
  notesCase('dangling CLAUDE.md symlink (refused)', (f) => f.dir('ws').link('ws/CLAUDE.md', '../missing/notes.md')),
  notesCase('scratch is a file (refused)', (f) => f.file('ws/scratch', 'a file')),
  notesCase('scratch/tasks is a symlink (refused)', (f) => f.dir('ws/scratch/raw').dir('elsewhere').link('ws/scratch/tasks', '../../elsewhere')),
  notesCase('layout markers quoted in the human part only', (f) =>
    f.file('ws/CLAUDE.md', '# notes\n\nstarts at `' + LayoutOpen + '`, ends at `' + LayoutClose + '`\n')),
  notesCase('managed block of another version (prefix match)', (f) =>
    f.file('ws/AGENTS.md', '<!-- polyforge:managed:version="0.9" -->\nlisting\n' + ManagedClose + '\n')),
  notesCase('stray entries of every kind', (f) => {
    for (const d of ['.repo/a', 'capsules/x', '.polyforge/repo-map', '.polyforge/workflows/l', '.pi', 'docs', 'clone/.git']) f.dir('ws/' + d);
    for (const n of ['.polyforge.yaml', '.polyforge.yaml.bak-v270', 'notes.md', 'run.log', 'README.MD', 'bad\udcff.md', 'archive.tar.gz',
      '.polyforge/design.md', '.polyforge/.md', '.polyforge/state.json', 'go.work', 'CLAUDE.local.md']) f.file('ws/' + n, 'x');
    f.file('ws/.repo/r2/.git', 'gitdir: /elsewhere\n').link('ws/linkdir', 'docs');
  }),
  {
    name: 'workspace root missing / a file (refused)',
    build: (f) => f.file('afile', 'x'),
    writes: [{ op: 'init', path: 'missing' }, { op: 'init', path: 'afile' }, { op: 'strayEntries', path: 'missing' }, { op: 'notes', path: 'afile' }],
    reads: [{ op: 'strayEntries', path: 'afile' }, { op: 'scratch', path: 'afile', now: String(NOW) }],
  },
  {
    name: 'repo clones and pure paths',
    build: (f) => f.dir('ws/.repo/ra/.git').file('ws/.repo/rb/.git', 'gitdir: x\n').dir('ws/.repo/rc').link('ws/.repo/rd/.git', '../ra/.git'),
    writes: [{ op: 'layoutBlock' }],
    reads: [
      ...['ra', 'rb', 'rc', 'rd', 'missing'].map((r) => ({ op: 'isRepoClone', path: `ws/.repo/${r}` })),
      { op: 'repoCloneDir', path: 'ws', name: 'ra' },
      { op: 'repoCloneDir', path: 'ws/', name: 'x/../y/' },
      { op: 'cellDir', path: 'data', name: 'default' },
      { op: 'cellDir', path: 'data/', name: 'a//b/' },
    ],
  },
  // --- scratch ---
  {
    name: 'scratch: a conforming tree, pruned',
    build: (f) => {
      for (const c of ['raw', 'tasks', 'sessions']) f.batch(`ws/scratch/${c}/b1`, NOW - HOUR);
    },
    writes: [{ op: 'scratch', path: 'ws', now: String(NOW), prune: true, mtime_only: true }],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true }],
  },
  {
    name: 'scratch: strays of every kind, symlinked category and batch, pruned',
    build: (f) => {
      f.file('ws/scratch/loose.log', 'x').file('ws/scratch/unknown-dir/keep.txt', 'x').file('ws/scratch/raw/notes.log', 'x');
      f.file('outside/keep.txt', 'x').age('outside/keep.txt', NOW - 30n * DAY);
      f.link('ws/scratch/tasks', '../../outside').link('ws/scratch/raw/link-batch', '../../../outside');
      f.file('ws/scratch/\udcffloose', 'x').dir('ws/scratch/sessions');
      for (const p of ['ws/scratch/loose.log', 'ws/scratch/unknown-dir', 'ws/scratch/raw/notes.log']) f.age(p, NOW - 30n * DAY);
    },
    writes: [
      { op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true },
      { op: 'scratch', path: 'ws', now: String(NOW), prune: true, mtime_only: true },
    ],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true }],
  },
  {
    name: 'scratch: retention per category, the boundary kept, prune twice',
    build: (f) => {
      f.batch('ws/scratch/raw/old-batch', NOW - 4n * DAY).batch('ws/scratch/raw/new-batch', NOW - 2n * DAY);
      f.batch('ws/scratch/raw/edge-batch', NOW - 3n * DAY).batch('ws/scratch/tasks/old-b', NOW - 15n * DAY);
      f.batch('ws/scratch/tasks/new-b', NOW - 13n * DAY).batch('ws/scratch/sessions/old-b', NOW - 15n * DAY);
      f.batch('ws/scratch/sessions/new-b', NOW - 13n * DAY).batch('ws/scratch/raw/mixed-b', NOW - 10n * DAY);
      f.file('ws/scratch/raw/mixed-b/new.txt', 'x').age('ws/scratch/raw/mixed-b/new.txt', NOW - HOUR);
      f.batch('ws/scratch/raw/bad-\udcff-batch', NOW - 9n * DAY);
      // a stale batch holding a symlink to the outside: removed, the target kept
      f.file('outside/precious', 'x').batch('ws/scratch/sessions/linky', NOW - 20n * DAY);
      f.link('ws/scratch/sessions/linky/out', '../../../../outside').age('ws/scratch/sessions/linky', NOW - 20n * DAY);
    },
    writes: [
      { op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true },
      { op: 'scratch', path: 'ws', now: String(NOW), prune: true, mtime_only: true },
      { op: 'scratch', path: 'ws', now: String(NOW), prune: true, mtime_only: true },
    ],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true }],
  },
  {
    name: 'scratch: a symlinked scratch (refused), no scratch at all',
    build: (f) => f.dir('target').link('ws/scratch', '../target').dir('empty'),
    writes: [
      { op: 'scratch', path: 'ws', now: String(NOW), prune: true },
      { op: 'scratch', path: 'empty', now: String(NOW), prune: true },
      { op: 'scratch', path: 'ws/scratch', now: String(NOW) },
    ],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW) }, { op: 'scratch', path: 'empty', now: String(NOW) }],
  },
  {
    name: 'scratch: a backdated-mtime arrival judged by its ctime',
    build: (f) => f.batch('ws/scratch/raw/arrival', NOW - 30n * DAY).batch('ws/scratch/tasks/arrival', NOW - 30n * DAY),
    writes: [{ op: 'scratch', path: 'ws', now: String(NOW + 5n * SEC), prune: true }],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW + 5n * SEC) }],
  },
  {
    name: 'taskScratch: dirs made, unsafe ids and a broken scratch refused',
    build: (f) => f.dir('ws').file('broken/scratch', 'x'),
    writes: [
      { op: 'taskScratch', path: 'ws', name: 'tk_1', now: String(NOW) },
      { op: 'taskScratch', path: 'ws', name: 'tk_2', now: String(NOW + 1234567890n) },
      ...['', '.', '..', 'a/b', 'a\\b', '/abs', 'é\t"'].map((name) => ({ op: 'taskScratch', path: 'ws', name, now: String(NOW) })),
      { op: 'taskScratch', path: 'broken', name: 'tk_3', now: String(NOW) },
    ],
    reads: [{ op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true }],
  },
  {
    name: 'a workspace named by a relative path (EvalSymlinks keeps it relative)',
    build: (f) => {
      f.file('shared/notes.md', '# shared\n', 0o600).dir('ws').link('ws/CLAUDE.md', '../shared/notes.md');
      f.batch('ws/scratch/raw/old', NOW - 9n * DAY).dir('ws/scratch/tasks').dir('ws/scratch/sessions').link('dangling/CLAUDE.md', 'nowhere.md');
    },
    writes: [
      { op: 'init', path: 'ws', relative: true },
      { op: 'init', path: 'dangling', relative: true },
      { op: 'scratch', path: 'ws', now: String(NOW), prune: true, mtime_only: true, relative: true },
    ],
    reads: [
      { op: 'notes', path: 'ws', relative: true },
      { op: 'layoutSectionText', path: 'ws/CLAUDE.md', relative: true },
      { op: 'scratch', path: 'ws', now: String(NOW), mtime_only: true, relative: true },
      { op: 'strayEntries', path: 'nothing', relative: true },
    ],
  },
  // --- the Host data dir ---
  ...([
    ['data dir: empty → fresh → initialized', (f: Fx) => f.dir('data')],
    ['data dir: the pre-Cell layout (refused)', (f: Fx) => f.file('data/daemon-id', 'm-x\n', 0o600).dir('data/events').link('data/git', '/nonexistent')],
    ['data dir: another layout version (refused)', (f: Fx) => f.file('data/layout-version', 'cells-v9\n')],
    ['data dir: layout-version is a directory', (f: Fx) => f.dir('data/layout-version')],
    ['data dir: a version padded with Go spaces', (f: Fx) => f.file('data/layout-version', '\u0085\t cells-v1 \r\n')],
    ['data dir: missing', (f: Fx) => f.dir('.')],
    ['data dir: a file', (f: Fx) => f.file('data', 'x')],
  ] as const).map(([name, build]): Case => ({
    name,
    build,
    writes: [
      { op: 'readLayoutVersion', path: 'data' }, { op: 'oldLayoutItems', path: 'data' }, { op: 'checkLayout', path: 'data' },
      { op: 'initLayout', path: 'data' }, { op: 'checkLayout', path: 'data' }, { op: 'readLayoutVersion', path: 'data' },
    ],
    reads: [{ op: 'readLayoutVersion', path: 'data' }, { op: 'oldLayoutItems', path: 'data' }, { op: 'checkLayout', path: 'data' }],
  })),
  // --- atomicfile ---
  {
    name: 'atomicfile: create, replace read-only, rename over a directory, a file in the parent path',
    build: (f) => f.dir('t/target/sub').file('t/file', 'x'),
    writes: [
      { op: 'readMode', path: 't/sub/f.json' },
      { op: 'atomicWrite', path: 't/sub/f.json', data: encodeGoString('one ' + BAD).toString('base64'), perm: 0o600 },
      { op: 'readMode', path: 't/sub/f.json' },
      { op: 'atomicWrite', path: 't/ro', data: Buffer.from('x').toString('base64'), perm: 0o444 },
      { op: 'atomicWrite', path: 't/ro', data: Buffer.from('y').toString('base64'), perm: 0o444 },
      { op: 'atomicWrite', path: 't/target', data: '', perm: 0o644 },
      { op: 'atomicWrite', path: 't/file/a/b', data: '', perm: 0o644 },
      { op: 'atomicWrite', path: 't/new/deep/x', data: '', perm: 0o640 },
    ],
    reads: [{ op: 'readMode', path: 't/sub/f.json' }, { op: 'readMode', path: 't/ro' }, { op: 'readMode', path: 't/missing' }],
  },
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

function runGo(bin: string, base: string, ops: Op[]): Result[] {
  const r = spawnSync(bin, [], {
    input: JSON.stringify({ ops }),
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(base, 'home'),
      XDG_CONFIG_HOME: path.join(base, 'xdg'),
      POLYFORGE_DATA_DIR: path.join(base, 'pfdata'),
    },
  });
  assert.equal(r.status, 0, `b2layoutxval failed: ${r.stderr}`);
  const out = JSON.parse(r.stdout) as { results: Result[] };
  assert.equal(out.results.length, ops.length);
  return out.results;
}

/** Paths G|T → X, a temp name's random digits → N, a raw batch's random suffix → S. */
function normalize(v: unknown, base: string): unknown {
  return JSON.parse(
    JSON.stringify(v)
      .replaceAll(`${base}/G/`, `${base}/X/`)
      .replaceAll(`${base}/T/`, `${base}/X/`)
      .replaceAll(`${base.slice(1)}/G/`, `${base.slice(1)}/X/`)
      .replaceAll(`${base.slice(1)}/T/`, `${base.slice(1)}/X/`)
      .replace(/(\/\.[^/"\\]*\.)\d+(\.tmp)/g, '$1N$2')
      .replace(/(\.tmp-)\d+/g, '$1N')
      .replace(/(\d{8}T\d{6}Z-[^/]*?-)[0-9a-f]{8}/g, '$1SSSSSSSS'),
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
  return out.map((s) => s.replace(/(\d{8}T\d{6}Z-[^/]*?-)[0-9a-f]{8}/g, '$1SSSSSSSS'));
}

test('layout xval: Go ↔ TS on the same fixtures, both directions', { skip: goOnPath ? false : 'go is not on PATH — the Go↔TS layout cross-check did NOT run', timeout: 600_000 }, async (t: TestContext) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-layout-xval-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['home', 'xdg', 'pfdata', 'bin']) fs.mkdirSync(path.join(base, d));
  const bin = path.join(base, 'bin', 'b2layoutxval');
  const build = spawnSync('go', ['build', '-o', bin, './conformance/go/b2layoutxval'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, GOWORK: 'off' },
  });
  assert.equal(build.status, 0, `go build failed:\n${build.stderr}`);

  const roots = (side: 'G' | 'T') => cases.map((_, i) => path.join(base, side, String(i).padStart(2, '0')));
  const G = roots('G');
  const T = roots('T');
  cases.forEach((c, i) => {
    c.build(new Fx(G[i]!));
    c.build(new Fx(T[i]!));
  });
  cases.forEach((_, i) => assert.deepEqual(snapshot(G[i]!), snapshot(T[i]!), `fixture ${i} built differently`));

  // 1. writes: Go on G, TS on T
  const goW = runGo(bin, base, cases.flatMap((c, i) => resolveOps(c.writes, G[i]!)));
  const tsW = await inOrder(cases.flatMap((c, i) => resolveOps(c.writes, T[i]!)));
  let at = 0;
  let compared = 0;
  for (const [i, c] of cases.entries()) {
    const n = c.writes.length;
    const g = normalize(goW.slice(at, at + n), base);
    const s = normalize(tsW.slice(at, at + n), base);
    at += n;
    await t.test(`${c.name}: Go and TS answer the same while writing`, () => assert.deepEqual(s, g));
    await t.test(`${c.name}: Go and TS leave identical trees`, () => assert.deepEqual(snapshot(T[i]!), snapshot(G[i]!)));
    compared += n;
  }

  // 2. cross reads: both read G (Go-written) and T (TS-written)
  const readsOn = (rs: string[]) => cases.flatMap((c, i) => resolveOps(c.reads, rs[i]!));
  const goG = runGo(bin, base, readsOn(G));
  const goT = runGo(bin, base, readsOn(T));
  const tsG = await inOrder(readsOn(G));
  const tsT = await inOrder(readsOn(T));
  at = 0;
  for (const c of cases) {
    const n = c.reads.length;
    const sl = (r: Result[]) => r.slice(at, at + n);
    await t.test(`${c.name}: TS reads Go's files as Go does`, () => assert.deepEqual(sl(tsG), sl(goG)));
    await t.test(`${c.name}: Go reads TS's files as TS does`, () => assert.deepEqual(sl(goT), sl(tsT)));
    at += n;
    compared += 4 * n;
  }
  t.diagnostic(`${cases.length} fixtures, ${compared} answers compared (writes: Go vs TS; reads: Go and TS on both sides)`);
});
