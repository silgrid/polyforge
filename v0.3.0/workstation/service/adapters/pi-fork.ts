import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, mkdtempSync, openSync, readSync, readdirSync,
  realpathSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { record } from '../http.ts';

export type PiForkDestination = { id: string; stateDir: string };
export type PiForkSource = PiForkDestination & { cwd: string };
export type PiForkAnchor = { entryId: string; text: string; imageCount: number };
type PreviewBlock = { type: 'text'; text: string } | { type: 'image' };
export type PiForkMessage = { role: 'user' | 'assistant'; content: PreviewBlock[] };
export type PiForkResult = { sessionFile: string; history: PiForkMessage[] };

type ErrorCode = 'source-missing' | 'source-incompatible' | 'anchor-not-found' | 'destination-conflict';
export class PiForkError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'PiForkError';
    this.code = code;
  }
}

const sessionVersion = 3;
const workstationId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const nativeId = /^[a-zA-Z0-9_-]{1,128}$/;
const imageMime = /^image\/[a-z0-9][a-z0-9.+-]*$/i;
const imageBase64 = /^[a-z0-9+/]+={0,2}$/i;
const maxTranscriptBytes = 64 * 1024 * 1024;
const maxEntries = 100_000;
const previewLength = 240;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const incompatible = () => new PiForkError('source-incompatible', 'Unsupported or inconsistent Pi native transcript.');
const conflict = () => new PiForkError('destination-conflict', 'Pi fork requires a fresh workstation UUID and runtime directory.');

type Entry = {
  id: string;
  parentId: string | null;
  line: string;
  message?: Record<string, unknown>;
};

type Branch = { sessionFile: string; entries: Entry[]; ids: ReadonlySet<string>; terminated: boolean };

function readTranscript(path: string): string {
  // SessionManager.open can migrate/repair files. Read through a read-only fd
  // and reject non-regular files and changes observed during the read.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > maxTranscriptBytes) throw incompatible();
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw incompatible();
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw incompatible();
    try { return utf8.decode(bytes); }
    catch { throw incompatible(); }
  } finally {
    closeSync(fd);
  }
}

function loadBranch(source: PiForkSource): Branch | undefined {
  const dir = resolve(source.stateDir);
  if (!workstationId.test(source.id) || !isAbsolute(source.cwd) || realpathSync(dir) !== dir) throw incompatible();
  // The workstation gives each session a dedicated runtime directory. Refuse
  // ambiguity rather than choosing a file by mtime, a prefix match, or cwd alone.
  const files = readdirSync(dir, { withFileTypes: true }).filter(file => file.name.endsWith('.jsonl'));
  if (!files.length) return;
  if (files.length !== 1 || !files[0].isFile()) throw incompatible();
  const sessionFile = join(dir, files[0].name);
  const data = readTranscript(sessionFile);
  const byId = new Map<string, Entry>();
  let sawHeader = false;
  let leaf: Entry | undefined;
  for (let start = 0; start < data.length;) {
    const newline = data.indexOf('\n', start);
    const end = newline < 0 ? data.length : newline;
    const line = data.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    let value;
    try { value = record(JSON.parse(line)); }
    catch { throw incompatible(); }
    if (typeof value?.type !== 'string' || !value.type || typeof value.timestamp !== 'string' ||
        !Number.isFinite(Date.parse(value.timestamp))) throw incompatible();
    if (!sawHeader) {
      if (value.type !== 'session' || value.version !== sessionVersion || value.id !== source.id || value.cwd !== source.cwd) {
        throw incompatible();
      }
      sawHeader = true;
      continue;
    }
    const { id, parentId } = value;
    // Pi appends parents before children. This also rules out broken chains and cycles.
    if (value.type === 'session' || typeof id !== 'string' || !nativeId.test(id) || byId.has(id) ||
        (parentId !== null && (typeof parentId !== 'string' || !byId.has(parentId))) || byId.size >= maxEntries) {
      throw incompatible();
    }
    const message = value.type === 'message' ? record(value.message) : undefined;
    if (value.type === 'message' && typeof message?.role !== 'string') throw incompatible();
    leaf = { id, parentId, line, message };
    byId.set(id, leaf);
  }
  if (!sawHeader) throw incompatible();

  // Pi 1.4 rebuilds the persisted leaf from the last entry in append order.
  const entries: Entry[] = [];
  for (let entry = leaf; entry; entry = entry.parentId === null ? undefined : byId.get(entry.parentId)) {
    entries.push(entry);
  }
  return { sessionFile, entries: entries.reverse(), ids: new Set(byId.keys()), terminated: data.endsWith('\n') };
}

function projectMessage(entry: Entry): PiForkMessage | undefined {
  const { role, content } = entry.message ?? {};
  if (role !== 'user' && role !== 'assistant') return;
  const blocks: PreviewBlock[] = [];
  if (typeof content === 'string') {
    if (content) blocks.push({ type: 'text', text: content });
  } else if (Array.isArray(content)) {
    for (const value of content) {
      const block = record(value);
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (block.text) blocks.push({ type: 'text', text: block.text });
      } else if (block?.type === 'image' && typeof block.mimeType === 'string' && imageMime.test(block.mimeType) &&
          typeof block.data === 'string' && block.data.length % 4 === 0 && imageBase64.test(block.data)) {
        blocks.push({ type: 'image' });
      } else if (role === 'user') {
        throw incompatible();
      }
    }
  } else if (role === 'user') {
    throw incompatible();
  }
  if (!blocks.length) return;
  return { role, content: blocks };
}

function anchorFor(entry: Entry): PiForkAnchor | undefined {
  if (entry.message?.role !== 'user') return;
  const message = projectMessage(entry);
  if (!message) return;
  let text = '';
  let imageCount = 0;
  for (const block of message.content) {
    if (block.type === 'image') imageCount++;
    else if (text.length <= previewLength) {
      if (text) text += '\n';
      text += block.text.slice(0, previewLength + 1 - text.length);
    }
  }
  if (text.length > previewLength) text = `${text.slice(0, previewLength).replace(/[\uD800-\uDBFF]$/u, '')}…`;
  return { entryId: entry.id, text, imageCount };
}

export function listPiForkAnchors(source: PiForkSource): PiForkAnchor[] {
  const anchors: PiForkAnchor[] = [];
  for (const entry of loadBranch(source)?.entries ?? []) {
    const anchor = anchorFor(entry);
    if (anchor) anchors.push(anchor);
  }
  return anchors;
}

export function forkPiSession(source: PiForkSource, destination: PiForkDestination, entryId: string): PiForkResult {
  const branch = loadBranch(source);
  if (!branch) throw new PiForkError('source-missing', 'Pi native transcript has not been saved.');
  const index = branch.entries.findIndex(entry => entry.id === entryId);
  if (index < 0 || !anchorFor(branch.entries[index])) {
    throw new PiForkError('anchor-not-found', 'Pi user anchor was not found on the current branch.');
  }
  const prefix = branch.entries.slice(0, index);
  const history = prefix.flatMap(entry => projectMessage(entry) ?? []);
  const dir = resolve(destination.stateDir);
  if (!workstationId.test(destination.id) || destination.id === source.id || dir === resolve(source.stateDir) ||
      realpathSync(dir) !== dir || readdirSync(dir).some(name => name.endsWith('.jsonl'))) throw conflict();

  const header = { type: 'session', version: sessionVersion, id: destination.id, timestamp: new Date().toISOString(),
    cwd: source.cwd, parentSession: branch.sessionFile };
  // Pi finds the session by its header. A stable basename prevents two
  // writers targeting the same UUID from publishing different files.
  const sessionFile = join(dir, `${destination.id}.jsonl`);
  const staging = mkdtempSync(join(dir, '.pi-fork-'));
  try {
    const file = join(staging, 'transcript');
    writeFileSync(file, `${[JSON.stringify(header), ...prefix.map(entry => entry.line)].join('\n')}\n`, { mode: 0o600, flag: 'wx' });
    try { linkSync(file, sessionFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { sessionFile, history };
}

/**
 * 「从此处编辑」 in the same session: the next prompt continues from before user entry `entryId` on the active branch.
 * Pi's RPC has no tree navigation, and Pi 1.4 rebuilds its leaf from the last entry in append order, so this appends a
 * custom entry (never part of the model context) under the prompt's parent: the old turns stay in the file on a branch
 * of their own, as after Pi's own /tree. The caller has stopped the session's runtime: nothing else writes the file.
 */
export function rewindPiSession(source: PiForkSource, entryId: string): void {
  const branch = loadBranch(source);
  if (!branch) throw new PiForkError('source-missing', 'Pi native transcript has not been saved.');
  const entry = branch.entries.find(item => item.id === entryId);
  if (!entry || !anchorFor(entry)) throw new PiForkError('anchor-not-found', 'Pi user anchor was not found on the current branch.');
  let id: string;
  do id = randomBytes(4).toString('hex'); while (branch.ids.has(id));
  const line = JSON.stringify({ type: 'custom', id, parentId: entry.parentId, timestamp: new Date().toISOString(),
    customType: 'polyforge.rewind', data: { before: entryId } });
  const fd = openSync(branch.sessionFile, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try { writeSync(fd, `${branch.terminated ? '' : '\n'}${line}\n`); }
  finally { closeSync(fd); }
}
