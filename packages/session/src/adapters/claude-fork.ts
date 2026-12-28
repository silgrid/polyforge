import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { object as record } from '@polyforge/contract';
import type { RuntimeInput } from './types.ts';

export type ClaudeForkSource = Pick<RuntimeInput, 'id' | 'cwd' | 'stateDir'>;
export type ClaudeForkDestination = Pick<RuntimeInput, 'id'>;
export interface ClaudeForkEntry {
  entryId: string;
  content: ({ type: 'text'; text: string } | { type: 'image' })[];
}
export interface ClaudeForkResult {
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

const validNativeCwd = (value: unknown, source: ClaudeForkSource): boolean => value === source.cwd;

async function locate(source: ClaudeForkSource, destinationId?: string) {
  if (!isUuid(source.id) || !isAbsolute(source.cwd)) {
    throw new ClaudeForkError('invalid-input', 'Claude fork needs a session UUID and an absolute cwd.');
  }
  const config = await realpath(join(homedir(), '.claude')).catch((error: unknown) => {
    if (errno(error) !== 'ENOENT') throw error;
    return undefined;
  });
  if (!config) return;
  const projects = join(config, 'projects');
  if (!(await lstatIfPresent(projects))) return;

  let project: string | undefined;
  for (const dir of await readdir(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const candidate = join(projects, dir.name);
    if (destinationId !== undefined && (await lstatIfPresent(join(candidate, `${destinationId}.jsonl`)) ||
        await lstatIfPresent(join(candidate, destinationId)))) throw collision();
    const info = await lstatIfPresent(join(candidate, `${source.id}.jsonl`));
    if (!info) continue;
    if (!info.isFile() || project) throw invalid('Claude source transcript is not a unique regular file.');
    project = candidate;
  }
  return project;
}

async function readTranscript(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw invalid('Claude source transcript is not a regular file.');
    const bytes = await file.readFile();
    const after = await file.stat({ bigint: true });
    // Claude may still be writing while a rewind reads.
    if (BigInt(bytes.length) !== before.size || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw invalid('Claude source transcript changed while it was being read.');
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

export type ClaudeConversation = ReturnType<typeof conversation>;

function conversation(text: string, source: ClaudeForkSource) {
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

export async function readClaudeConversation(source: ClaudeForkSource): Promise<ClaudeConversation> {
  const project = await locate(source);
  return conversation(project ? await readTranscript(join(project, `${source.id}.jsonl`)) : '', source);
}

export function claudeForkEntries({ chain }: ClaudeConversation): ClaudeForkEntry[] {
  return chain.flatMap(row => {
    const content = userContent(row.frame);
    return content ? [{ entryId: row.id, content }] : [];
  });
}

export async function listClaudeForkEntries(source: ClaudeForkSource): Promise<ClaudeForkEntry[]> {
  return claudeForkEntries(await readClaudeConversation(source));
}

function verifyPrefix(rows: Map<string, Row>, chain: Row[], at: number) {
  const prefix = chain.slice(0, at);
  const onChain = new Set(chain);
  const offChain: Row[] = [];
  for (const row of rows.values()) {
    if (row === chain[at]) break;
    if (!onChain.has(row)) offChain.push(row);
  }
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

export async function forkClaudeSession(
  source: ClaudeForkSource, destination: ClaudeForkDestination, entryId: string, read?: ClaudeConversation,
): Promise<ClaudeForkResult> {
  if (!isUuid(source.id) || !isUuid(destination.id) || source.id.toLowerCase() === destination.id.toLowerCase() || !isUuid(entryId)) {
    throw new ClaudeForkError('invalid-input', 'Claude fork needs distinct session UUIDs and a native entry UUID.');
  }
  const project = await locate(source, destination.id);
  if (!project) throw new ClaudeForkError('invalid-entry', 'Claude source has no native transcript.');
  const { rows, chain } = read ?? await readClaudeConversation(source);
  const at = chain.findIndex(row => row.id === entryId && userContent(row.frame));
  if (at < 0) throw new ClaudeForkError('invalid-entry', 'Claude fork point is not a user prompt on the active chain.');

  const prefix = verifyPrefix(rows, chain, at);
  if (!prefix.some(row => row.frame.type === 'assistant' || userContent(row.frame))) return { transcriptPath: null };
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

export async function claudeRewindPoint(source: ClaudeForkSource, entryId: string, read?: ClaudeConversation): Promise<string> {
  if (!isUuid(entryId)) throw new ClaudeForkError('invalid-input', 'Claude rewind needs a native entry UUID.');
  const { rows, chain } = read ?? await readClaudeConversation(source);
  const at = chain.findIndex(row => row.id === entryId && userContent(row.frame));
  if (at < 0) throw new ClaudeForkError('invalid-entry', 'Claude rewind point is not a user prompt on the active chain.');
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
