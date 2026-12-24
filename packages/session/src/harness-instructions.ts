import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { failure, PfError } from '@polyforge/kernel';
import type { Data } from './errors.ts';
import { readSmallFile, writeFileAtomic } from '@polyforge/settings';
import { isCandidateHarness, type CandidateHarness } from '@polyforge/contract';

// 设置 › Harness › AGENTS.md: the global instructions file of each harness, the one its native sessions read at start
// (and a `claude` or `pi` run in a terminal). Work-item steps and tasks do not read it: Claude runs under
// --safe-mode and Pi uses its own agent directory through PI_CODING_AGENT_DIR. Hosted sessions do not read it.
// - Claude Code: ~/.claude/AGENTS.md (the station runs on the default config dir: src.ts drops CLAUDE_CONFIG_DIR).
//   Claude Code itself reads only ~/.claude/CLAUDE.md, so a save makes that file import AGENTS.md; its own rules stay.
// - Pi: the first of Pi's own candidates that is a file in ~/.pi/agent (Pi's loadContextFileFromDir reads that one and
//   no other), else AGENTS.md; editing another would be hidden by it, and creating AGENTS.md beside a CLAUDE.md would
//   hide the one Pi reads now.
// The route needs the host login cookie, which a step agent never holds, so a step agent can neither read nor write it.

export type InstructionsHarness = CandidateHarness;
/** `file`: the path as the page shows it; `version`: an opaque revision a save must carry; `error`: why it is not editable;
 * `claudeMdRules`: Claude Code's CLAUDE.md holds rules of its own, which still apply. */
export type InstructionsSide = { file: string; exists: boolean; content: string; version: string; error?: string; claudeMdRules?: true };
export type InstructionsRead = Record<InstructionsHarness, InstructionsSide>;

/** Antigravity's global instructions location. */
export const agyInstructionsLocation = Object.freeze({
  dir: '.gemini', file: 'AGENTS.md', shown: '~/.gemini/AGENTS.md',
});
/** Antigravity's global instructions file path. */
export function agyInstructionsPath(home: string): string {
  return join(home, agyInstructionsLocation.dir, agyInstructionsLocation.file);
}

export const maxInstructionsBytes = 256 * 1024;
// JSON may escape a control character to six bytes.
export const maxInstructionsRequestBytes = 6 * maxInstructionsBytes + 4096;
const piCandidates = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
const missingVersion = 'missing';
const claudeMdShown = '~/.claude/CLAUDE.md';
const besideImports = ['@AGENTS.md', '@./AGENTS.md'];
const homeImport = '@~/.claude/AGENTS.md';
const claudeImports = [...besideImports, homeImport];

const isHarness = (value: unknown): value is InstructionsHarness => isCandidateHarness(value);
const changed = (name = 'AGENTS.md') => failure(409, `${name} 已在别处修改，请重新读取后再保存。`);

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** The file the harness reads (it may not exist yet) and how the page names it. */
function locate(harness: InstructionsHarness): { path: string; shown: string } {
  if (harness === 'claude') return { path: join(homedir(), '.claude', 'AGENTS.md'), shown: '~/.claude/AGENTS.md' };
  if (harness === 'antigravity') return { path: agyInstructionsPath(homedir()), shown: agyInstructionsLocation.shown };
  const dir = join(homedir(), '.pi', 'agent');
  const name = piCandidates.find(candidate => isFile(join(dir, candidate))) ?? 'AGENTS.md';
  return { path: join(dir, name), shown: `~/.pi/agent/${name}` };
}

type Loaded = InstructionsSide & { path: string; target: string; bytes?: Buffer; mode?: number };

function loadFile({ path, shown }: { path: string; shown: string }, name?: string): Loaded {
  const blank = { file: shown, path, target: path, content: '' };
  let target: string;
  try { target = realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...blank, exists: false, version: missingVersion };
    return { ...blank, exists: true, version: '', error: '无法读取这个文件，请检查它的权限。' };
  }
  const file = readSmallFile(target, maxInstructionsBytes);
  const broken = (error: string) => ({ ...blank, target, exists: true, version: '', error });
  if (file.kind === 'missing') return { ...blank, exists: false, version: missingVersion };
  if (file.kind === 'too-large') return broken(`文件超过 ${maxInstructionsBytes / 1024} KiB，请直接编辑这个文件。`);
  if (file.kind === 'not-file') return broken('这不是普通文件。');
  if (file.kind !== 'file') return broken('无法读取这个文件，请检查它的权限。');
  if (file.changed) throw changed(name);
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes); }
  catch { return broken('文件不是 UTF-8 文本，请直接编辑这个文件。'); }
  // The name is part of the revision: Pi starting to read another candidate makes an earlier read stale.
  const version = createHash('sha256').update(`${basename(path)}\0`).update(file.bytes).digest('hex');
  return { ...blank, target, exists: true, content, version, bytes: file.bytes, mode: Number(file.stat.mode) & 0o7777 };
}

const load = (harness: InstructionsHarness): Loaded => loadFile(locate(harness));
const loadClaudeMd = (): Loaded => loadFile({ path: join(homedir(), '.claude', 'CLAUDE.md'), shown: claudeMdShown }, 'CLAUDE.md');

/** Replaces the file `current` was loaded from unless `reload` finds it changed since. */
function replace(current: Loaded, content: string, reload: () => Loaded, verify: () => void, name?: string): void {
  writeFileAtomic(current.target, content, {
    // A new file is private like the rest of the harness's directory; an existing one keeps its bits.
    mode: current.mode ?? 0o600,
    beforeRename: () => {
      verify();
      const latest = reload();
      if (latest.path !== current.path || latest.target !== current.target || latest.version !== current.version) throw changed(name);
    },
  });
}

const trimmedLines = (text: string): string[] => text.split('\n').map(line => line.trim());

/** The real path of a file that may not exist yet, in a directory that does. */
function realFile(path: string): string {
  try { return realpathSync(path); } catch { return join(realpathSync(dirname(path)), basename(path)); }
}

/** Appends the import of AGENTS.md to CLAUDE.md unless it has one or the two names are one file. */
function importAgents(agents: Loaded, verify: () => void): void {
  const file = loadClaudeMd();
  if (file.target === agents.target) return;
  const refuse = (reason: string) => failure(409, `无法在 ${claudeMdShown} 里引用 AGENTS.md：${reason}`);
  if (file.error !== undefined) throw refuse(file.error);
  // Claude Code resolves a relative import from the real directory of a linked CLAUDE.md, which may hold no AGENTS.md.
  const beside = realFile(join(dirname(file.target), 'AGENTS.md')) === realFile(agents.path);
  const working = beside ? claudeImports : [homeImport];
  if (trimmedLines(file.content).some(line => working.includes(line))) return;
  // From the bytes, not `content`: decoding drops a byte order mark.
  let text = file.bytes?.toString('utf8') ?? '';
  if (text && !text.endsWith('\n')) text += '\n';
  // A blank line before it: Claude Code expands no import inside an HTML block, which a last line like </rules> leaves open.
  if (text && !/(^|\n)[ \t]*\r?\n$/.test(text)) text += '\n';
  try { replace(file, `${text}${working[0]}\n`, loadClaudeMd, verify, 'CLAUDE.md'); }
  catch (error) {
    if (error instanceof PfError) throw error;
    throw refuse('无法写入这个文件，请检查它的权限。');
  }
}

const side = ({ file, exists, content, version, error }: Loaded): InstructionsSide =>
  ({ file, exists, content, version, ...(error === undefined ? {} : { error }) });

function claudeSide(): InstructionsSide {
  const agents = load('claude');
  const file = loadClaudeMd();
  const rules = file.target !== agents.target && trimmedLines(file.content).some(line => line && !claudeImports.includes(line));
  return { ...side(agents), ...(rules ? { claudeMdRules: true as const } : {}) };
}

export function createHarnessInstructions() {
  function read(verify: () => void = () => {}): InstructionsRead {
    verify();
    return { claude: claudeSide(), pi: side(load('pi')), antigravity: side(load('antigravity')) };
  }

  /** Replaces one harness's file with `content` when `version` is still the file's; answers the read after it. */
  function write(input: Data, verify: () => void = () => {}): InstructionsRead {
    verify();
    const { harness, content, version } = input;
    if (!isHarness(harness) || typeof content !== 'string' || typeof version !== 'string' ||
        Object.keys(input).some(key => !['harness', 'content', 'version'].includes(key))) {
      throw failure(400, '不支持此 AGENTS.md 操作。');
    }
    if (content.includes('\0') || Buffer.byteLength(content) > maxInstructionsBytes) {
      throw failure(400, `内容不能包含空字符，最长 ${maxInstructionsBytes / 1024} KiB。`);
    }
    const current = load(harness);
    if (current.error !== undefined) throw failure(409, current.error);
    if (current.version !== version) throw changed();
    if (!current.exists) mkdirSync(join(current.path, '..'), { recursive: true, mode: 0o700 });
    // The import first: if it fails, AGENTS.md keeps its version and the same save can be repeated.
    if (harness === 'claude') importAgents(current, verify);
    replace(current, content, () => load(harness), verify);
    return read(verify);
  }

  return { read, write };
}
