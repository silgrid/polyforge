import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { byteText, ErrDirSync, write as atomicWrite } from '@polyforge/kernel';
import { diskBytes, codeOf, missing, layoutError, layoutEntries, layoutContents, notesTarget } from './entries.ts';

type DirEntry = ReturnType<typeof layoutEntries>[number];

export const ScratchDir = 'scratch';
export const CapsulesDir = 'capsules';
export const ReposDir = '.repo';
export const GeneratedDir = '.polyforge';
export const WwwDir = 'www';

export const AgentsNotes = 'AGENTS.md';
export const ClaudeNotes = 'CLAUDE.md';

export const ScratchRawDir = 'raw';
export const ScratchTasksDir = 'tasks';
export const ScratchSessionsDir = 'sessions';
export const ScratchKeepDir = 'keep';
const scratchDirs = [ScratchRawDir, ScratchTasksDir, ScratchSessionsDir, ScratchKeepDir];

const HOUR_NS = 3_600_000_000_000n;
export const RawMaxAge = 3n * 24n * HOUR_NS;
export const TasksMaxAge = 14n * 24n * HOUR_NS;
export const SessionsMaxAge = 14n * 24n * HOUR_NS;

export function isRepoClone(dir: string): boolean {
  try {
    const fi = fs.lstatSync(diskBytes(join(dir, '.git')));
    return fi.isDirectory() || fi.isFile();
  } catch {
    return false;
  }
}

export function repoCloneDir(ws: string, name: string): string {
  return join(ws, ReposDir, name).replace(/\/$/, '');
}

const rootAllowed: ReadonlySet<string> = new Set([
  CapsulesDir, ScratchDir, WwwDir, AgentsNotes, ClaudeNotes, 'CLAUDE.local.md',
  'go.work', 'go.work.sum',
]);

/** Tolerated under .polyforge/ though nothing generates them: earlier versions' lanes and artifacts. */
const generatedAllowed: ReadonlySet<string> = new Set(['workflows', 'repo-map', 'watchers']);

export interface Stray {
  path: string;
  dest: string;
}

export const DestAihub = 'aihub (its work item\'s content, or a doc.* memory)';
export const DestScratch = 'scratch/';
export const DestRepo = '.repo/';
export const DestDir = 'scratch/ (share any documents in it through aihub)';

const docExt: ReadonlySet<string> = new Set(['.md', '.markdown', '.txt', '.pdf', '.html', '.rst', '.adoc']);

export function strayEntries(root: string): Stray[] {
  const out: Stray[] = [];
  for (const e of layoutEntries(root)) {
    const name = e.name;
    if (rootAllowed.has(name)) continue;
    if (name.startsWith('.')) {
      if (name.startsWith('.polyforge.') && name.includes('.bak-')) out.push({ path: name, dest: DestScratch });
      continue;
    }
    out.push({ path: name, dest: destFor(join(root, name), e) });
  }
  let gen: DirEntry[] = [];
  try {
    gen = layoutEntries(join(root, GeneratedDir));
  } catch (err) {
    const code = codeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }
  for (const e of gen) {
    if (generatedAllowed.has(e.name)) continue;
    out.push({ path: GeneratedDir + '/' + e.name, dest: destFor(join(root, GeneratedDir, e.name), e) });
  }
  return out.sort((a, b) => Buffer.compare(diskBytes(a.path), diskBytes(b.path)));
}

function destFor(path: string, e: DirEntry): string {
  if (e.dirent.isDirectory()) {
    try {
      fs.statSync(diskBytes(join(path, '.git')));
      return DestRepo;
    } catch {
      return DestDir;
    }
  }
  return docExt.has(e.name.slice(e.name.lastIndexOf('.')).toLowerCase()) ? DestAihub : DestScratch;
}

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
  '  - `scratch/keep/` — scripts and data used again and again;',
  '    nothing cleans it.',
  '  `pf doctor` reports every entry outside the categories and',
  '  every batch past its retention; `pf doctor --prune-scratch`',
  '  removes only stale batches inside the categories, nothing else;',
  '- `www/` — static pages for the browser (reports, prototypes, charts),',
  '  one folder each with its files beside it; the host serves',
  '  `www/<folder>/` at `/files/<workspace>/<folder>/` (`<workspace>` is',
  '  this folder\'s name); nothing cleans it;',
  '- `.polyforge/` — polyforge-generated files only.',
  '',
  'Never write documents into the workspace root or `.polyforge/`;',
  '`pf doctor` warns about anything else found there.',
  LayoutClose,
  '',
].join('\n');

export function layoutBlock(): string {
  return LAYOUT_BLOCK;
}

export function ensureScratch(root: string): { dir: string; created: boolean } {
  const dir = join(root, ScratchDir);
  let created = false;
  if (ensurePlainDir(dir)) created = true;
  for (const cat of scratchDirs) ensurePlainDir(join(dir, cat));
  return { dir, created };
}

export async function ensureScratchAsync(root: string): Promise<{ dir: string; created: boolean }> {
  const dir = join(root, ScratchDir);
  let created = false;
  if (await ensurePlainDirAsync(dir)) created = true;
  for (const cat of scratchDirs) await ensurePlainDirAsync(join(dir, cat));
  return { dir, created };
}

async function ensurePlainDirAsync(p: string): Promise<boolean> {
  let st: fs.BigIntStats;
  try {
    st = await fsp.lstat(diskBytes(p), { bigint: true });
  } catch (err) {
    if (!missing(err)) throw layoutError('lstat', p, err);
    try {
      await fsp.mkdir(diskBytes(p), { mode: 0o755 });
    } catch (e) {
      if ((await fsp.lstat(diskBytes(p)).catch(() => undefined))?.isDirectory()) return false;
      throw layoutError('mkdir', p, e);
    }
    return true;
  }
  if (!st.isDirectory()) throw new Error(`${p} exists and is not a plain directory (a symlink or a file)`);
  return false;
}

function ensurePlainDir(p: string): boolean {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(diskBytes(p), { bigint: true });
  } catch (err) {
    if (!missing(err)) throw layoutError('lstat', p, err);
    try { fs.mkdirSync(diskBytes(p), { mode: 0o755 }); }
    catch (e) { throw layoutError('mkdir', p, e); }
    return true;
  }
  if (!st.isDirectory()) throw new Error(`${p} exists and is not a plain directory (a symlink or a file)`);
  return false;
}

export interface InitResult {
  workspace: string;
  scratch: string;
  www: string;
  notes_file: string;
  notes_path: string;
}

export function init(root: string): InitResult {
  const res: InitResult = { workspace: root, scratch: '', www: '', notes_file: '', notes_path: '' };
  let info: fs.Stats;
  try { info = fs.statSync(diskBytes(root)); }
  catch (e) { throw layoutError('stat', root, e); }
  if (!info.isDirectory()) throw new Error(`${root} is not a directory`);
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
    isLink = fs.lstatSync(diskBytes(notesPath)).isSymbolicLink();
  } catch {
    isLink = false;
  }
  if (isLink) notesPath = notesTarget(notesPath);
  let raw: Buffer | null;
  let mode = 0o644;
  try {
    raw = layoutContents(notesPath);
  } catch (err) {
    if (!missing(err)) throw err;
    raw = null;
  }
  if (raw !== null) {
    try {
      mode = fs.statSync(diskBytes(notesPath)).mode & 0o777;
    } catch {}
  }
  let up: { text: string; how: string };
  try {
    up = upsertLayout(raw === null ? '' : byteText(raw), raw === null);
  } catch (err) {
    throw new Error(`${notesPath}: ${(err as Error).message}`);
  }
  res.notes_file = up.how;
  res.notes_path = name;
  if (up.how !== 'unchanged') writeLayoutFile(notesPath, diskBytes(up.text), mode);
  return res;
}

export function refreshNotes(root: string): void {
  if (layoutSection(join(root, notes(root).name)).has) init(root);
}

export const layoutSeams: { write: (path: string, data: Uint8Array, perm: number) => void } = {
  write: atomicWrite,
};

function writeLayoutFile(path: string, data: Uint8Array, mode: number): void {
  try {
    layoutSeams.write(path, data, mode);
  } catch (err) {
    if (!(err instanceof ErrDirSync)) throw err;
  }
}

export function notes(root: string): { name: string; dup: boolean } {
  const agents = join(root, AgentsNotes);
  const claude = join(root, ClaudeNotes);
  try {
    fs.lstatSync(diskBytes(agents));
  } catch (err) {
    if (!missing(err)) throw layoutError('lstat', agents, err);
    try {
      fs.lstatSync(diskBytes(claude));
      return { name: ClaudeNotes, dup: false };
    } catch {
      return { name: AgentsNotes, dup: false };
    }
  }
  let cfi: fs.BigIntStats;
  try {
    cfi = fs.statSync(diskBytes(claude), { bigint: true });
  } catch (err) {
    if (missing(err)) return { name: AgentsNotes, dup: false };
    throw layoutError('stat', claude, err);
  }
  let afi: fs.BigIntStats;
  try {
    afi = fs.statSync(diskBytes(agents), { bigint: true });
  } catch (err) {
    throw layoutError(`${agents}: stat`, agents, err);
  }
  if (afi.dev === cfi.dev && afi.ino === cfi.ino) return { name: AgentsNotes, dup: false };
  const { i } = managedBlock(byteText(layoutContents(claude)));
  return { name: AgentsNotes, dup: i >= 0 };
}

export function layoutSection(path: string): { exists: boolean; has: boolean } {
  let raw: Buffer;
  try {
    raw = layoutContents(path);
  } catch (err) {
    if (missing(err)) return { exists: false, has: false };
    throw err;
  }
  const text = byteText(raw);
  const { i, at, err } = managedBlock(text);
  if (err !== null) throw err;
  if (i < 0) return { exists: true, has: false };
  return { exists: true, has: text.slice(i, at).includes(LayoutOpen) };
}

export function layoutSectionText(path: string): { text: string; exists: boolean } {
  let raw: Buffer;
  try {
    raw = layoutContents(path);
  } catch (err) {
    if (missing(err)) return { text: '', exists: false };
    throw err;
  }
  const text = byteText(raw).replaceAll('\r\n', '\n');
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

function managedBlock(text: string): { i: number; at: number; err: Error | null } {
  const i = text.indexOf(ManagedOpenPrefix);
  if (i < 0) return { i: -1, at: -1, err: null };
  const j = text.slice(i).indexOf(ManagedClose);
  if (j < 0) {
    return { i, at: -1, err: new Error(`the polyforge-managed block has no closing ${ManagedClose} — fix the file by hand`) };
  }
  return { i, at: i + j, err: null };
}

function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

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
