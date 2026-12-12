// workspace.ts — the workspace runtime-artifact convention (polyforge#286
// dev.29 B2: a port of internal/polyforge/workspace/layout.go, minus
// Scratch, which lives in scratch.ts; polyforge#177, #121).
//
// Anything meant to be SHARED — designs, reviews, decision sheets,
// audits, experience — lives in aihub (a work item's content or a
// memory), never in a file of the workspace. The workspace itself holds
// only what is local:
//
//	<workspace>/
//	  .polyforge.yaml   the human-written model candidates and memory policy
//	  AGENTS.md         the workspace notes (polyforge-managed block + human part);
//	                    a workspace without AGENTS.md keeps them in CLAUDE.md (notes)
//	  .repo/<repo>/     clones for humans and interactive agents
//	  capsules/<wi>/    work item workspaces (daemon-managed)
//	  .polyforge/       polyforge-generated files only (no documents) —
//	                    and workflows/<lane>/, the workspace's user lanes
//	  scratch/          disposable output in fixed categories (polyforge#121):
//	                    raw/ (raw data, 3 days), tasks/ (background
//	                    tasks, 14 days), sessions/ (sessions, 14 days);
//	                    no loose file at its top level
//	  www/              static pages for the browser, served by the host at
//	                    /files/<workspace>/…; never cleaned
//
// `pf init` applies it (init); `pf doctor` lints it (strayEntries, notes,
// layoutSection, layoutSectionText, scratch). Nothing here moves or
// deletes anything except scratch with prune.
//
// A notes file is a Go string: read as bytes (decodeGoString: an invalid
// UTF-8 byte becomes a lone surrogate) and written back with
// encodeGoString, so the human part's bytes survive a rewrite untouched.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { decodeGoString, encodeGoString, goToLower, fsPath } from '../../../pf-core/src/gostd/text.ts';
import { GoOSError, errnoCode, isNotExist, pathError, pathErrorText } from '../../../pf-core/src/gostd/oserr.ts';
import { go, type GoType } from '../../../contract/index.ts';
import { ErrDirSync, write as atomicWrite } from '@polyforge/kernel';
import { evalSymlinks, mkdir, mkdirAsync, readDir, readFile, sameFile, stat, type DirEntry } from '../../../pf-core/src/gostd/fs.ts';
import { ext, join } from '../../../pf-core/src/gostd/filepath.ts';

// The local layout's names.
export const ScratchDir = 'scratch';
export const CapsulesDir = 'capsules';
export const ReposDir = '.repo';
export const GeneratedDir = '.polyforge';
export const WwwDir = 'www';

// The two names the workspace notes file goes by (notes picks one).
export const AgentsNotes = 'AGENTS.md';
export const ClaudeNotes = 'CLAUDE.md';

// The scratch categories: scratch/'s fixed subdirectories, each named by
// who writes into it and how long it keeps a batch (polyforge#121). A
// category's immediate subdirectory is one batch — the unit doctor judges
// and --prune-scratch removes. Everything else under scratch/ is only
// ever reported, never removed.
export const ScratchRawDir = 'raw';
export const ScratchTasksDir = 'tasks';
export const ScratchSessionsDir = 'sessions';

const HOUR_NS = 3_600_000_000_000n;
/** The retentions, as Go's time.Duration: nanoseconds. */
export const RawMaxAge = 3n * 24n * HOUR_NS;
export const TasksMaxAge = 14n * 24n * HOUR_NS;
export const SessionsMaxAge = 14n * 24n * HOUR_NS;

/** workspace.go's FileName: the workspace-level defaults file. */
const WorkspaceFileName = '.polyforge.yaml';

/**
 * isRepoClone reports whether dir is a git clone: its .git is a directory
 * (a clone) or a regular file (a linked worktree's pointer file). It is
 * the ONE clone-presence rule every check matches by.
 */
export function isRepoClone(dir: string): boolean {
  try {
    const fi = fs.lstatSync(fsPath(join(dir, '.git')));
    return fi.isDirectory() || fi.isFile();
  } catch {
    return false;
  }
}

/** repoCloneDir answers the clone location of repo name under the workspace at ws: <ws>/.repo/<name>. */
export function repoCloneDir(ws: string, name: string): string {
  return join(ws, ReposDir, name);
}

/**
 * rootAllowed are the non-dot root entries of the convention. Every
 * dot-entry is tolerated too except the config backups strayEntries
 * names — those are disposable.
 */
const rootAllowed: ReadonlySet<string> = new Set([
  CapsulesDir, ScratchDir, WwwDir, AgentsNotes, ClaudeNotes, 'CLAUDE.local.md',
  // A Go workspace file at the root ties the .repo/ clones together.
  'go.work', 'go.work.sum',
]);

/**
 * generatedAllowed are the entries tolerated under .polyforge/: the user
 * lanes (workflows/) and legacy v1 artifacts nothing generates any more.
 */
const generatedAllowed: ReadonlySet<string> = new Set(['workflows', 'repo-map', 'watchers']);

/** Stray is one entry outside the convention and where it should go (Go's Stray{Path, Dest}). */
export interface Stray {
  /** workspace-relative, e.g. "notes.md" or ".polyforge/design.md" */
  path: string;
  /** the suggested destination (one of the Dest* values) */
  dest: string;
}

// The suggested destinations of a stray entry.
export const DestAihub = 'aihub (its work item\'s content, or a doc.* memory)';
export const DestScratch = 'scratch/';
export const DestRepo = '.repo/';
export const DestDir = 'scratch/ (share any documents in it through aihub)';

/** docExt are the extensions treated as prose documents. */
const docExt: ReadonlySet<string> = new Set(['.md', '.markdown', '.txt', '.pdf', '.html', '.rst', '.adoc']);

/**
 * strayEntries lists the entries of the workspace root and of .polyforge/
 * that sit outside the convention, sorted by path. It reads only; a
 * missing root throws, a missing (or non-directory) .polyforge/ answers
 * nothing.
 */
export function strayEntries(root: string): Stray[] {
  const out: Stray[] = [];
  for (const e of readDir(root)) {
    const name = e.name;
    if (rootAllowed.has(name)) continue;
    if (name.startsWith('.')) {
      if (name.startsWith(WorkspaceFileName + '.')) out.push({ path: name, dest: DestScratch }); // .polyforge.yaml.bak-…
      continue;
    }
    out.push({ path: name, dest: destFor(join(root, name), e) });
  }
  let gen: DirEntry[] = [];
  try {
    gen = readDir(join(root, GeneratedDir));
  } catch (err) {
    const code = errnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }
  for (const e of gen) {
    if (generatedAllowed.has(e.name)) continue;
    out.push({ path: GeneratedDir + '/' + e.name, dest: destFor(join(root, GeneratedDir, e.name), e) });
  }
  return out.sort((a, b) => Buffer.compare(encodeGoString(a.path), encodeGoString(b.path)));
}

function destFor(path: string, e: DirEntry): string {
  if (e.dirent.isDirectory()) {
    try {
      fs.statSync(fsPath(join(path, '.git')));
      return DestRepo;
    } catch {
      return DestDir;
    }
  }
  return docExt.has(goToLower(ext(e.name))) ? DestAihub : DestScratch;
}

// The notes file markers: the polyforge-managed block (shared with the
// repo listing a workspace may already carry) and, inside it, the layout
// section `pf init` owns. (Unexported in Go; exported here for the tests
// and the doctor port.)
export const ManagedOpen = '<!-- polyforge:managed:version="1.0" -->';
export const ManagedOpenPrefix = '<!-- polyforge:managed';
export const ManagedClose = '<!-- /polyforge:managed -->';
export const LayoutOpen = '<!-- polyforge:layout -->';
export const LayoutClose = '<!-- /polyforge:layout -->';

const LAYOUT_BLOCK = [
  LayoutOpen,
  '## Workspace layout (polyforge)',
  '',
  'Anything meant to be shared — designs, reviews, decision sheets, audits,',
  'experience — goes to aihub, never into a file here:',
  '',
  '- a design → its work item\'s content while the work item is open',
  '  (`pf file edit <wi> --content @file`), else a memory',
  '  `pf remember --project <p> --type doc.design --work-item <wi> @file`;',
  '- a review / decision sheet / audit → `pf remember --project <p> --type doc.review` /',
  '  `doc.decision` / `doc.audit` (with `--work-item` when it belongs to one);',
  '- experience → `experience.*` / `fact.*` memories.',
  '',
  'Locally only:',
  '',
  '- `.repo/<repo>/` — repository clones;',
  '- `capsules/<wi>/` — work item workspaces (the daemon manages them);',
  '- `scratch/` — disposable output; no loose file at its top',
  '  level. Its fixed categories, one directory per run, named by who',
  '  writes and how long it keeps:',
  '  - `scratch/raw/` — raw data (batch JSON, logs, downloaded',
  '    archives, history exports), whoever writes it; a run\'s directory',
  '    is `<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>` (UTC);',
  '    kept 3 days;',
  '  - `scratch/tasks/` — a background task\'s other disposable',
  '    output, one directory per task (`<task id>`); kept 14 days;',
  '  - `scratch/sessions/` — a session\'s other intermediate',
  '    output, one directory per run (`<yyyy-mm-dd-hhmmss>-<id>`, UTC), its',
  '    sub-agents under `agents/<id>/` inside it; kept 14 days.',
  '  `pf doctor` reports every entry outside the categories and',
  '  every batch past its retention; `pf doctor --prune-scratch`',
  '  removes only stale batches inside the categories, nothing else;',
  '- `www/` — static pages for the browser (reports, prototypes, charts),',
  '  one folder each with its files beside it; the host serves',
  '  `www/<folder>/` at `/files/<workspace>/<folder>/` (`<workspace>` is',
  '  this folder\'s name); nothing cleans it;',
  '- `.polyforge/` — polyforge-generated files only, and',
  '  `.polyforge/workflows/<lane>/` — this workspace\'s own workflow lanes (user lanes).',
  '',
  'Never write documents into the workspace root or `.polyforge/`;',
  '`pf doctor` warns about anything else found there.',
  LayoutClose,
  '',
].join('\n');

/**
 * layoutBlock is the convention as `pf init` writes it into the notes file
 * (markers included, a trailing newline). The scratch part is the one
 * source of the category names and retentions the contract tests hold the
 * skills and docs to.
 */
export function layoutBlock(): string {
  return LAYOUT_BLOCK;
}

/**
 * ensureScratch creates scratch/ and its fixed categories under root and
 * answers the scratch path; created reports whether scratch/ itself was
 * made now. A scratch or a category that exists as anything but a plain
 * directory is refused — never followed, never moved away (the one rule
 * init applies and taskScratch reuses).
 */
export function ensureScratch(root: string): { dir: string; created: boolean } {
  const dir = join(root, ScratchDir);
  let created = false;
  if (ensurePlainDir(dir)) created = true;
  for (const cat of [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir]) ensurePlainDir(join(dir, cat));
  return { dir, created };
}

/** ensureScratch on fs/promises (the engine side: no sync fs), the same steps and refusals. */
export async function ensureScratchAsync(root: string): Promise<{ dir: string; created: boolean }> {
  const dir = join(root, ScratchDir);
  let created = false;
  if (await ensurePlainDirAsync(dir)) created = true;
  for (const cat of [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir]) await ensurePlainDirAsync(join(dir, cat));
  return { dir, created };
}

/**
 * ensurePlainDir on fs/promises. Unlike the sync twin it can interleave with a concurrent caller (two task spawns):
 * one that made p between this lstat and this mkdir leaves a plain directory, which is accepted as the sync twin
 * would have found it; anything else keeps the mkdir error.
 */
async function ensurePlainDirAsync(p: string): Promise<boolean> {
  let st: fs.BigIntStats;
  try {
    st = await fsp.lstat(fsPath(p), { bigint: true });
  } catch (err) {
    if (!isNotExist(err)) throw pathError('lstat', p, err);
    try {
      await mkdirAsync(p, 0o755);
    } catch (e) {
      if ((await fsp.lstat(fsPath(p)).catch(() => undefined))?.isDirectory()) return false;
      throw e;
    }
    return true;
  }
  if (!st.isDirectory()) throw new Error(`${p} exists and is not a plain directory (a symlink or a file)`);
  return false;
}

/** A plain directory at p, made 0o755 when missing (true = made now); anything else there is refused. */
function ensurePlainDir(p: string): boolean {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(fsPath(p), { bigint: true });
  } catch (err) {
    if (!isNotExist(err)) throw pathError('lstat', p, err);
    mkdir(p, 0o755);
    return true;
  }
  if (!st.isDirectory()) throw new Error(`${p} exists and is not a plain directory (a symlink or a file)`);
  return false;
}

/** InitResult reports what init did (Go's workspace.InitResult, keyed by its JSON names). */
export interface InitResult {
  workspace: string;
  /** created | exists */
  scratch: string;
  /** created | exists */
  www: string;
  /** created | inserted | updated | unchanged */
  notes_file: string;
  /** the notes file chosen (notes): AGENTS.md | CLAUDE.md */
  notes_path: string;
}
export const InitResult: GoType<InitResult> = go.struct('workspace.InitResult', () => [
  go.field('workspace', go.string),
  go.field('scratch', go.string),
  go.field('www', go.string),
  go.field('notes_file', go.string),
  go.field('notes_path', go.string),
]);

/**
 * init gives an existing workspace directory its local layout: scratch/,
 * www/ and the layout section of the notes file notes() picks (upsertLayout;
 * written atomically with its mode kept, through a symlink to its
 * target). A CLAUDE.md that carries a second polyforge-managed block
 * beside AGENTS.md is refused before anything is written. Idempotent.
 */
export function init(root: string): InitResult {
  const res: InitResult = { workspace: root, scratch: '', www: '', notes_file: '', notes_path: '' };
  if (!stat(root).isDirectory()) throw new Error(`${root} is not a directory`);
  const { name, dup } = notes(root);
  if (dup) {
    throw new Error(`${join(root, ClaudeNotes)} carries a polyforge-managed block, but ${AgentsNotes} is the workspace notes file — remove the block from ${ClaudeNotes} by hand, then re-run`);
  }
  const { created } = ensureScratch(root);
  res.scratch = created ? 'created' : 'exists';
  res.www = ensurePlainDir(join(root, WwwDir)) ? 'created' : 'exists';

  let notesPath = join(root, name);
  let isLink = false;
  try {
    isLink = fs.lstatSync(fsPath(notesPath)).isSymbolicLink();
  } catch {
    isLink = false;
  }
  if (isLink) {
    try {
      notesPath = evalSymlinks(notesPath);
    } catch (err) {
      throw new GoOSError(`${notesPath} is a symlink that does not resolve: ${(err as Error).message}`, errnoCode(err));
    }
  }
  let raw: Buffer | null;
  let mode = 0o644;
  try {
    raw = readFile(notesPath);
  } catch (err) {
    if (!isNotExist(err)) throw err;
    raw = null;
  }
  if (raw !== null) {
    try {
      mode = fs.statSync(fsPath(notesPath)).mode & 0o777;
    } catch {
      // keep 0o644, as Go does when the Stat fails
    }
  }
  let up: { text: string; how: string };
  try {
    up = upsertLayout(raw === null ? '' : decodeGoString(raw), raw === null);
  } catch (err) {
    throw new Error(`${notesPath}: ${(err as Error).message}`);
  }
  res.notes_file = up.how;
  res.notes_path = name;
  if (up.how !== 'unchanged') writeLayoutFile(notesPath, encodeGoString(up.text), mode);
  return res;
}

/** The layout files' writer (Go's layoutWrite test seam). */
export const layoutSeams: { write: (path: string, data: Uint8Array, perm: number) => void } = {
  write: atomicWrite,
};

/**
 * writeLayoutFile replaces one file `pf init` owns. A failed directory
 * fsync after the rename is not an error: the file is in place, and a
 * lost rename is repaired by running `pf init` again.
 */
function writeLayoutFile(path: string, data: Uint8Array, mode: number): void {
  try {
    layoutSeams.write(path, data, mode);
  } catch (err) {
    if (!(err instanceof ErrDirSync)) throw err;
  }
}

/**
 * notes resolves the workspace notes file: AGENTS.md when it exists, else
 * CLAUDE.md when that exists, else AGENTS.md (the one `pf init` creates).
 * dup reports a CLAUDE.md that is a separate file beside AGENTS.md and
 * carries a polyforge-managed block of its own. Two names resolving to
 * the same file (a symlink either way) are one file, never a duplicate.
 */
export function notes(root: string): { name: string; dup: boolean } {
  const agents = join(root, AgentsNotes);
  const claude = join(root, ClaudeNotes);
  try {
    fs.lstatSync(fsPath(agents));
  } catch (err) {
    if (!isNotExist(err)) throw pathError('lstat', agents, err);
    try {
      fs.lstatSync(fsPath(claude));
      return { name: ClaudeNotes, dup: false };
    } catch {
      return { name: AgentsNotes, dup: false };
    }
  }
  let cfi: fs.BigIntStats;
  try {
    cfi = fs.statSync(fsPath(claude), { bigint: true });
  } catch (err) {
    if (isNotExist(err)) return { name: AgentsNotes, dup: false };
    throw pathError('stat', claude, err);
  }
  let afi: fs.BigIntStats;
  try {
    afi = fs.statSync(fsPath(agents), { bigint: true });
  } catch (err) {
    throw new GoOSError(`${agents}: ${pathErrorText('stat', agents, err)}`, errnoCode(err));
  }
  if (sameFile(afi, cfi)) return { name: AgentsNotes, dup: false };
  const { i } = managedBlock(decodeGoString(readFile(claude))); // an unclosed block is still a block
  return { name: AgentsNotes, dup: i >= 0 };
}

/**
 * layoutSection reports whether the notes file at path exists and, when
 * it does, whether its polyforge-managed block carries the layout section
 * (a layout marker outside the managed block does not count). A missing
 * file is {exists: false, has: false}. A managed block without its
 * closing marker throws, as init does.
 */
export function layoutSection(path: string): { exists: boolean; has: boolean } {
  let raw: Buffer;
  try {
    raw = readFile(path);
  } catch (err) {
    if (isNotExist(err)) return { exists: false, has: false };
    throw err;
  }
  const text = decodeGoString(raw);
  const { i, at, err } = managedBlock(text);
  if (err !== null) throw err;
  if (i < 0) return { exists: true, has: false };
  return { exists: true, has: text.slice(i, at).includes(LayoutOpen) };
}

/**
 * layoutSectionText answers the notes file's layout section — the text
 * from its opening to its closing marker, both included, line endings
 * normalized to \n — and whether the file exists. A file without a
 * managed block, or a block without a layout section, answers
 * {text: "", exists: true}; a missing file {text: "", exists: false}; an
 * unclosed block or section throws. `pf doctor` compares the answer with
 * layoutBlock(): anything else is an outdated section.
 */
export function layoutSectionText(path: string): { text: string; exists: boolean } {
  let raw: Buffer;
  try {
    raw = readFile(path);
  } catch (err) {
    if (isNotExist(err)) return { text: '', exists: false };
    throw err;
  }
  const text = decodeGoString(raw).replaceAll('\r\n', '\n');
  const { i, at, err } = managedBlock(text);
  if (err !== null) throw err;
  if (i < 0) return { text: '', exists: true };
  const s = text.slice(i, at).indexOf(LayoutOpen);
  if (s < 0) return { text: '', exists: true };
  const k = text.slice(i + s, at).indexOf(LayoutClose);
  if (k < 0) {
    throw new Error(`${LayoutOpen} has no closing ${LayoutClose} inside the polyforge-managed block — fix the file by hand, then re-run`);
  }
  return { text: text.slice(i + s, i + s + k + LayoutClose.length), exists: true };
}

/**
 * managedBlock locates the polyforge-managed block: its opening marker's
 * index and its closing marker's (-1, -1 when there is none). An unclosed
 * block answers its opening index, at = -1 and the refusal.
 */
function managedBlock(text: string): { i: number; at: number; err: Error | null } {
  const i = text.indexOf(ManagedOpenPrefix);
  if (i < 0) return { i: -1, at: -1, err: null };
  const j = text.slice(i).indexOf(ManagedClose);
  if (j < 0) {
    return { i, at: -1, err: new Error(`the polyforge-managed block has no closing ${ManagedClose} — fix the file by hand`) };
  }
  return { i, at: i + j, err: null };
}

/** strings.Count for a non-empty needle. */
function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

/**
 * upsertLayout answers the notes file text with the layout section in
 * place and how it got there (created | inserted | updated | unchanged).
 * The layout markers count only inside the polyforge-managed block (one
 * quoted in the human part is ignored); more than one layout section
 * there is refused. A CRLF file gets a CRLF section. absent = there is no
 * file (an empty file is not absent).
 */
export function upsertLayout(text: string, absent: boolean): { text: string; how: string } {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const block = LAYOUT_BLOCK.replaceAll('\n', nl);
  if (absent) return { text: ManagedOpen + nl + block + ManagedClose + nl, how: 'created' };
  const { i, at, err } = managedBlock(text);
  if (err !== null) throw new Error(`${err.message}, then re-run`);
  if (i < 0) {
    const sep = text === '' ? '' : nl;
    return { text: ManagedOpen + nl + block + ManagedClose + nl + sep + text, how: 'inserted' };
  }
  const inner = text.slice(i, at);
  const n = count(inner, LayoutOpen);
  if (n > 1) throw new Error(`the polyforge-managed block carries ${n} ${LayoutOpen} sections — keep one, then re-run`);
  if (n === 1) {
    const s = i + inner.indexOf(LayoutOpen);
    const k = text.slice(s, at).indexOf(LayoutClose);
    if (k < 0) {
      throw new Error(`${LayoutOpen} has no closing ${LayoutClose} inside the polyforge-managed block — fix the file by hand, then re-run`);
    }
    let end = s + k + LayoutClose.length;
    if (text.startsWith(nl, end)) end += nl.length;
    if (text.slice(s, end) === block) return { text, how: 'unchanged' };
    return { text: text.slice(0, s) + block + text.slice(end), how: 'updated' };
  }
  if (inner.includes(LayoutClose)) {
    throw new Error(`a stray ${LayoutClose} sits in the polyforge-managed block — fix the file by hand, then re-run`);
  }
  let before = text.slice(0, at);
  if (!before.endsWith('\n')) before += nl;
  if (!before.endsWith(nl + nl)) before += nl;
  return { text: before + block + text.slice(at), how: 'inserted' };
}
