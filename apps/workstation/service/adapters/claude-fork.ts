import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { contains } from '../config.ts';
import { record } from '../http.ts';
import type { RuntimeInput } from './types.ts';

export type ClaudeForkSource = Pick<RuntimeInput, 'id' | 'cwd' | 'stateDir'>;
export type ClaudeForkDestination = Pick<RuntimeInput, 'id'>;
export interface ClaudeForkEntry {
  entryId: string;
  content: ({ type: 'text'; text: string } | { type: 'image' })[];
}
export interface ClaudeForkResult {
  /** Absolute path to the published transcript, or null for a fresh --session-id launch. */
  transcriptPath: string | null;
}

type Failure = 'invalid-input' | 'invalid-transcript' | 'invalid-entry' | 'unsafe-prefix' | 'destination-exists';
export class ClaudeForkError extends Error {
  readonly code: Failure;

  constructor(code: Failure, message: string) {
    super(message);
    this.name = 'ClaudeForkError';
    this.code = code;
  }
}

interface Frame { [field: string]: unknown }
interface Row {
  id: string;
  parent: Row | undefined;
  frame: Frame;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const errno = (error: unknown) => record(error)?.code;
const invalid = (message: string) => new ClaudeForkError('invalid-transcript', message);
const unsafe = (message: string) => new ClaudeForkError('unsafe-prefix', message);
const collision = () => new ClaudeForkError('destination-exists', 'Claude destination already exists.');

/**
 * Claude's own transcript of session `id`: `<config>/projects/<project>/<id>.jsonl` (config: the station HOME's
 * ~/.claude, as claude.start() uses), a regular file and never a link — the first one found. Starting a session resumes
 * it and deleting one removes it; a fork reads it through `locate`, which also wants it unique and protected.
 */
export async function claudeTranscript(id: string, config = join(homedir(), '.claude')): Promise<{ path: string; size: number } | undefined> {
  const projects = join(config, 'projects');
  const dirs = await readdir(projects, { withFileTypes: true }).catch((error: unknown) => {
    if (errno(error) === 'ENOENT') return [];
    throw error;
  });
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const path = join(projects, dir.name, `${id}.jsonl`);
    const info = await lstatIfPresent(path);
    if (info?.isFile()) return { path, size: info.size };
  }
}

async function lstatIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) { if (errno(error) !== 'ENOENT') throw error; }
}

const validNativeCwd = (value: unknown, source: ClaudeForkSource): boolean => {
  if (value === source.cwd) return true;
  if (typeof value !== 'string' || !isAbsolute(source.stateDir) || normalize(value) !== value) return false;
  // The isolated launcher mints these directories inside this session's private state.
  // Closed launches remove the directories, so validate the stored names lexically.
  const parts = relative(source.stateDir, value).split(sep);
  return parts.length === 2 && /^claude-restricted-[A-Za-z0-9]{6}$/.test(parts[0]) && parts[1] === 'cwd';
};

async function requireProtectedDirectory(path: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined || await realpath(path) !== path) throw invalid('Claude transcript directory must have a canonical, protected path.');
  for (let dir = path; ; dir = dirname(dir)) {
    const info = await lstat(dir);
    const sharedStickyParent = dir !== path && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || ((info.mode & 0o022) !== 0 && !sharedStickyParent)) {
      throw invalid('Claude transcript directory has an untrusted owner or writable ancestor.');
    }
    if (dir === dirname(dir)) return;
  }
}

async function locate(source: ClaudeForkSource, destinationId?: string, protectedConfig?: string) {
  if (!isUuid(source.id) || !isAbsolute(source.cwd)) {
    throw new ClaudeForkError('invalid-input', 'Claude fork needs a session UUID and an absolute cwd.');
  }
  // Match claude.start(). stateDir belongs to the workstation, while Claude owns this config.
  const config = protectedConfig ?? join(homedir(), '.claude');
  const canonicalConfig = await realpath(config).catch((error: unknown) => {
    if (errno(error) !== 'ENOENT') throw error;
    return undefined;
  });
  if (!canonicalConfig) return;
  const projects = join(canonicalConfig, 'projects');
  const projectsInfo = await lstatIfPresent(projects);
  if (!projectsInfo) return;
  if (!projectsInfo.isDirectory()) throw invalid('Claude projects must be a native directory.');
  if (protectedConfig) {
    if (protectedConfig !== canonicalConfig) throw invalid('Claude config must have a canonical path.');
    await requireProtectedDirectory(projects);
  }

  let project: string | undefined;
  // Claude project names are opaque. Search only ordinary child directories, as claude.start() does.
  for (const dir of await readdir(projects, { withFileTypes: true })) {
    if (protectedConfig && dir.isSymbolicLink()) throw invalid('Claude projects must not contain symbolic links.');
    if (!dir.isDirectory()) continue;
    const candidate = join(projects, dir.name);
    if (destinationId !== undefined && (await lstatIfPresent(join(candidate, `${destinationId}.jsonl`)) ||
        await lstatIfPresent(join(candidate, destinationId)))) throw collision();
    const info = await lstatIfPresent(join(candidate, `${source.id}.jsonl`));
    if (!info) continue;
    if (!info.isFile() || project) throw invalid('Claude source transcript is not a unique regular file.');
    if (protectedConfig) await requireProtectedDirectory(candidate);
    project = candidate;
  }
  return project;
}

async function readTranscript(path: string, forResume = false) {
  const file = await open(path, (forResume ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw invalid('Claude source transcript must be a single-link regular file.');
    if (forResume && (before.uid !== BigInt(process.getuid!()) || (before.mode & 0o022n) !== 0n || before.size === 0n || before.size > 64n * 1024n * 1024n)) {
      throw invalid('Claude transcript has an unsupported owner, mode or size.');
    }
    const bytes = await file.readFile();
    const after = await file.stat({ bigint: true });
    if (BigInt(bytes.length) !== before.size || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw invalid('Claude source transcript changed while it was being read.');
    }
    if (forResume) {
      const name = await lstat(path, { bigint: true });
      if (name.dev !== before.dev || name.ino !== before.ino || name.ctimeNs !== before.ctimeNs || name.nlink !== 1n) {
        throw invalid('Claude transcript path changed while being verified.');
      }
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw invalid('Claude source transcript is not UTF-8.'); }
  } finally {
    await file.close();
  }
}

const taskNotification = (value: unknown) => typeof value === 'string' && /^\s*<task-notification>/.test(value);

function userContent(frame: Frame): ClaudeForkEntry['content'] | undefined {
  if (frame.type !== 'user' || frame.isMeta === true || frame.isCompactSummary === true ||
      frame.isVisibleInTranscriptOnly === true || frame.turnCompanion === true || frame.sourceToolAssistantUUID ||
      frame.isSynthetic === true || frame.promptSource === 'system' || frame.turnOrigin === 'task_notification') return;
  const message = record(frame.message);
  if (message?.role !== 'user') return;
  const blocks: unknown[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content : [];
  const content: ClaudeForkEntry['content'] = [];
  for (const raw of blocks) {
    const block = record(raw);
    if (block?.type === 'image') content.push({ type: 'image' });
    else if (block?.type === 'text' && typeof block.text === 'string') {
      if (taskNotification(block.text) || (frame.promptSource !== 'sdk' &&
          /^\s*<(?:command-name|local-command-stdout|local-command-stderr|local-command-caveat)>/.test(block.text))) return;
      if (block.text) content.push({ type: 'text', text: block.text });
    } else return;
  }
  return content.length ? content : undefined;
}

/**
 * The conversation rows of transcript `text` and its active chain, root first. Every row must belong to session
 * `source` and its cwd, with a unique UUID and its parent before it; anything else throws `invalid-transcript`. The v0.2
 * import (import-v02-sessions.ts) checks a moved transcript with it before publishing.
 */
export function conversation(text: string, source: ClaudeForkSource) {
  const rows = new Map<string, Row>();
  let explicitLeaf: string | undefined;
  let last: Row | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let frame: Frame | undefined;
    try { frame = record(JSON.parse(line)); }
    catch { throw invalid('Claude source transcript contains incomplete or malformed JSONL.'); }
    if (!frame || typeof frame.type !== 'string') throw invalid('Claude source transcript contains an invalid row.');
    if (frame.isSidechain === true) continue;
    if (frame.sessionId !== undefined && frame.sessionId !== source.id) {
      throw invalid('Claude source transcript has a different session ID.');
    }
    if (frame.type === 'last-prompt') {
      // A native rewind can set a checkpoint without appending a message.
      if (frame.explicit === true && !isUuid(frame.leafUuid)) throw invalid('Invalid Claude rewind checkpoint.');
      explicitLeaf = isUuid(frame.leafUuid) && (frame.explicit === true || explicitLeaf === frame.leafUuid)
        ? frame.leafUuid : undefined;
      continue;
    }
    if (frame.type !== 'user' && frame.type !== 'assistant' && frame.type !== 'attachment' && frame.type !== 'system') continue;
    if (frame.sessionId !== source.id || !validNativeCwd(frame.cwd, source)) {
      throw invalid('Claude conversation row does not belong to the authorized session and cwd.');
    }
    if (!isUuid(frame.uuid) || rows.has(frame.uuid)) throw invalid('Claude conversation rows need unique UUIDs.');
    const compact = frame.type === 'system' && frame.subtype === 'compact_boundary';
    const parentId = compact && frame.parentUuid === null ? frame.logicalParentUuid : frame.parentUuid;
    const parent = isUuid(parentId) ? rows.get(parentId) : undefined;
    if ((!parent && parentId !== null) || (compact && !parent)) {
      throw invalid('Claude conversation has a missing or out-of-order parent.');
    }
    const row = { id: frame.uuid, parent, frame };
    rows.set(row.id, row);
    if (record(frame.attachment)?.type !== 'fork_briefing') {
      last = row;
      explicitLeaf = undefined;
    }
  }
  const anchor = explicitLeaf === undefined ? last : rows.get(explicitLeaf);
  if (explicitLeaf !== undefined && !anchor) throw invalid('Claude rewind checkpoint has no matching row.');
  const chain: Row[] = [];
  for (let row = anchor; row; row = row.parent) chain.push(row);
  chain.reverse();
  return { rows, chain };
}

/** Resolve the existing authoritative native file in the protected account directory. */
export async function locateClaudeResumeTranscript(source: ClaudeForkSource, config: string): Promise<string | undefined> {
  if (basename(source.stateDir) !== 'runtime' || basename(dirname(source.stateDir)) !== source.id) {
    throw invalid('Claude transcript requires the workstation-owned runtime directory for this session.');
  }
  if (!isAbsolute(config) || !isAbsolute(source.cwd) || await realpath(source.cwd) !== source.cwd ||
      [config, source.stateDir].some(path => contains(source.cwd, path) || contains(path, source.cwd))) {
    throw invalid('Claude transcript and runtime directories must be outside the authorized project.');
  }
  await requireProtectedDirectory(source.stateDir);
  const project = await locate(source, undefined, config);
  if (!project) return;
  const path = join(project, `${source.id}.jsonl`);
  const { chain } = conversation(await readTranscript(path, true), source);
  const firstPrompt = chain.find(row => userContent(row.frame));
  if (!firstPrompt || firstPrompt.frame.cwd !== source.cwd) throw invalid('Claude transcript needs an original prompt in the authorized project.');
  return path;
}

/** List native prompt UUIDs in active-chain order, using the workstation history content shape. */
export async function listClaudeForkEntries(source: ClaudeForkSource): Promise<ClaudeForkEntry[]> {
  const project = await locate(source);
  if (!project) return [];
  const { chain } = conversation(await readTranscript(join(project, `${source.id}.jsonl`)), source);
  return chain.flatMap(row => {
    const content = userContent(row.frame);
    return content ? [{ entryId: row.id, content }] : [];
  });
}

function verifyPrefix(rows: Map<string, Row>, chain: Row[], at: number) {
  const prefix = chain.slice(0, at);
  const onChain = new Set(chain);
  const offChain: Row[] = [];
  for (const row of rows.values()) {
    if (row === chain[at]) break;
    if (!onChain.has(row)) offChain.push(row);
  }
  // Resuming an abandoned branch can write hooks before its first prompt.
  // A wrapper is safe to omit if each of its child paths leads to an abandoned prompt.
  const leadsToPrompt = new Map<Row, boolean>();
  const branchRoots = new Set<Row>();
  for (let index = offChain.length - 1; index >= 0; index--) {
    const row = offChain[index];
    const wrapper = row.frame.type === 'attachment' || row.frame.type === 'system';
    const startsBranch = !!userContent(row.frame) || (wrapper && leadsToPrompt.get(row) === true);
    if (startsBranch) branchRoots.add(row);
    if (row.parent) leadsToPrompt.set(row.parent, startsBranch && leadsToPrompt.get(row.parent) !== false);
  }
  const abandoned = new Set<Row>();
  for (const row of offChain) {
    if (!branchRoots.has(row) && !(row.parent && abandoned.has(row.parent))) {
      // An off-chain tool/assistant row may still be part of a retained turn.
      throw unsafe('Claude prefix contains off-chain entries with an unknown turn boundary.');
    }
    abandoned.add(row);
  }

  const pending = new Set<string>();
  for (const { frame } of prefix) {
    if (userContent(frame) && pending.size) throw unsafe('Claude prefix crosses an unfinished tool exchange.');
    const receipt = record(frame.toolUseResult);
    const attachment = record(frame.attachment);
    if (frame.agentId || frame.turnOrigin === 'task_notification' || receipt?.agentId || receipt?.taskId ||
        receipt?.isAsync === true || receipt?.status === 'async_launched' ||
        attachment?.type === 'queued_command' || attachment?.type === 'fork_briefing') {
      throw unsafe('Claude prefix requires native task, subagent or queued-command state.');
    }
    const message = record(frame.message);
    if (frame.type === 'assistant' || frame.type === 'user') {
      if (message?.role !== frame.type || (typeof message.content !== 'string' && !Array.isArray(message.content))) {
        throw unsafe('Claude prefix contains a message of unknown shape.');
      }
    }
    if (frame.type === 'user' && taskNotification(message?.content)) {
      throw unsafe('Claude prefix requires native task state.');
    }
    if (!Array.isArray(message?.content)) continue;
    for (const raw of message.content as unknown[]) {
      const block = record(raw);
      if (frame.type === 'user' && block?.type === 'text' && taskNotification(block.text)) {
        throw unsafe('Claude prefix requires native task state.');
      }
      if (block?.type === 'tool_use' && frame.type === 'assistant') {
        const { id, name } = block;
        if (typeof id !== 'string' || !id || pending.has(id) || typeof name !== 'string' || !name) {
          throw unsafe('Claude prefix contains an invalid tool call.');
        }
        if (/^(?:Agent|Task(?:Output|Stop|Create|Get|List|Update)?|SendMessage|Monitor|TeamCreate|TeamDelete)$/i.test(name) ||
            record(block.input)?.run_in_background === true) {
          throw unsafe('Claude prefix requires native task or subagent state.');
        }
        pending.add(id);
      } else if (block?.type === 'tool_result' && frame.type === 'user') {
        if (typeof block.tool_use_id !== 'string' || !pending.delete(block.tool_use_id)) {
          throw unsafe('Claude prefix contains a tool result without its call.');
        }
      } else if (!block || (block.type !== 'text' && block.type !== 'image' && block.type !== 'thinking' &&
          block.type !== 'redacted_thinking')) {
        throw unsafe('Claude prefix contains an unrecognized message block.');
      }
    }
  }
  if (pending.size) throw unsafe('Claude fork point is inside an unfinished tool exchange.');
  return prefix;
}

/**
 * The caller authorizes cwd and the server-owned config, keeps the source idle,
 * reserves the destination UUID, and launches it in the same cwd and config.
 * Read a fresh native snapshot each time, then publish only the active prefix
 * preceding entryId. Workstation history and both runtime stateDirs are untouched.
 * The first prompt has no transcript to publish. Known unsafe boundaries refuse.
 */
export async function forkClaudeSession(
  source: ClaudeForkSource, destination: ClaudeForkDestination, entryId: string,
): Promise<ClaudeForkResult> {
  if (!isUuid(source.id) || !isUuid(destination.id) || source.id.toLowerCase() === destination.id.toLowerCase() || !isUuid(entryId)) {
    throw new ClaudeForkError('invalid-input', 'Claude fork needs distinct session UUIDs and a native entry UUID.');
  }
  const project = await locate(source, destination.id);
  if (!project) throw new ClaudeForkError('invalid-entry', 'Claude source has no native transcript.');
  const { rows, chain } = conversation(await readTranscript(join(project, `${source.id}.jsonl`)), source);
  const at = chain.findIndex(row => row.id === entryId && userContent(row.frame));
  if (at < 0) throw new ClaudeForkError('invalid-entry', 'Claude fork point is not a user prompt on the active chain.');

  const prefix = verifyPrefix(rows, chain, at);
  if (!prefix.some(row => row.frame.type === 'assistant' || userContent(row.frame))) return { transcriptPath: null };
  // Tree rows carry native context. Queue entries, last-prompt checkpoints, and
  // other unchained bookkeeping belong to the source's submissions and branch.
  const text = prefix.map(({ frame }) => JSON.stringify({ ...frame, sessionId: destination.id, cwd: source.cwd })).join('\n') + '\n';
  const transcriptPath = join(project, `${destination.id}.jsonl`);
  const staging = await mkdtemp(join(project, '.fork-'));
  try {
    const staged = join(staging, 'transcript.jsonl');
    const file = await open(staged, 'wx', 0o600);
    try { await file.writeFile(text); }
    finally { await file.close(); }
    await link(staged, transcriptPath).catch((error: unknown) => {
      if (errno(error) === 'EEXIST') throw collision();
      throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { transcriptPath };
}

/**
 * 「从此处编辑」 in the same session: the native entry a truncating resume (`--resume <id> --resume-session-at <entry>`)
 * keeps up to, included, so that the next prompt replaces user prompt `entryId` and everything after it on the active
 * chain. It is the chain entry right before the prompt; the prefix up to it must be as safe as a fork's. A first prompt
 * has nothing before it to resume at.
 */
export async function claudeRewindPoint(source: ClaudeForkSource, entryId: string): Promise<string> {
  if (!isUuid(entryId)) throw new ClaudeForkError('invalid-input', 'Claude rewind needs a native entry UUID.');
  const project = await locate(source);
  if (!project) throw new ClaudeForkError('invalid-entry', 'Claude source has no native transcript.');
  const { rows, chain } = conversation(await readTranscript(join(project, `${source.id}.jsonl`)), source);
  const at = chain.findIndex(row => row.id === entryId && userContent(row.frame));
  if (at < 0) throw new ClaudeForkError('invalid-entry', 'Claude rewind point is not a user prompt on the active chain.');
  // Claude resumes no further back than its latest compaction.
  if (chain.slice(at).some(row => row.frame.type === 'system' && row.frame.subtype === 'compact_boundary')) {
    throw unsafe('Claude cannot resume before its latest compaction.');
  }
  const prefix = verifyPrefix(rows, chain, at);
  const parent = prefix.at(-1);
  if (!parent || !prefix.some(row => row.frame.type === 'assistant' || userContent(row.frame))) {
    throw unsafe('Claude cannot resume before its first prompt.');
  }
  return parent.id;
}
