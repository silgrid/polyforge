import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  truncateSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { RunsScope, contextUsage, firstWords, handoverPrompt, harnessLabel, isCandidateHarness, isRunID, namedBy, readLetter, readPicks, turnTextLimit, usageStats, validWorkItem, workflowIdPattern } from '@polyforge/contract';
import type { AgentModel, CandidateHarness, ContextUsage, HarnessPicks, ModelRef, SubagentRun, SubagentWorktree, ToolArgs, ToolDiff, TurnWord, UsageStats, WorkflowSessionKey } from '@polyforge/contract';
import { object as record } from '@polyforge/contract';
import { errorText, failure, utf8Prefix } from '@polyforge/kernel';
import { isProfile, isProject } from '@polyforge/workspace';
import type { Data } from './errors.ts';
import { completeLength, lastLineStarting, linesBackward, linesWith, withFile } from './history-tail.ts';
import { historyImage, imageFile, imageFileName, imageSize, isImageMime, maxHistoryImageBytes, maxSessionImageBytes } from './history-images.ts';
import type { HistoryImage, OmittedImage, StoredImage } from './history-images.ts';
import { MessageCounts, type Tally } from './message-count.ts';
import { matchesMime } from '@polyforge/contract/host';
import { allowAll, sameAccess } from './access/index.ts';
import type { Access } from './access/index.ts';
import { storedAccess } from './permissions.ts';
import { workflowAccess } from './workflow.ts';
import { boundedText, toolTexts } from './tool-projection.ts';
import { isTruncationNotice } from './adapters/types.ts';

export type Harness = CandidateHarness;
export type Carried = { records: string[]; files: string[]; command?: string; stopped?: string[]; said: { own: boolean; text: string }[]; short?: boolean };
export type Session = {
  id: string;
  harness: Harness;
  cwd: string;
  createdAt: number;
  firstMessage?: string;
  inFlight: boolean;
  /** What a round was opened with, whole, until one ends well: what is still to be done should its model fail. */
  doing?: string;
  /** What the user asked last of the session it took over from. */
  asked?: string;
  turnWord?: TurnWord;
  dispatch?: 'step';
  requested?: HarnessPicks;
  access?: Access;
  agent?: { id: string; name: string; project?: string; prompt: string; models?: AgentModel[] };
  startedBy?: string;
  timer?: string;
  handedTo?: string;
  taking?: string;
  continues?: string;
  switchedBy?: string;
  carried?: Carried;
  stoppedTasks?: string[];
  /** The `since` of the settings under which it was still short enough: only such a session is handed over by itself. */
  shortSince?: number;
  contextUsage?: Omit<ContextUsage, 'stats'>;
  /** A key of its own: an older service reads `contextUsage` strictly and would refuse to start on extra fields there. */
  usageStats?: UsageStats;
  title?: string;
  archived?: boolean;
  public?: boolean | 'host';
  seenAt?: number;
  pinnedAt?: number;
  kind?: 'butler' | 'workflow';
  butler?: ButlerSessionKey;
  workflow?: WorkflowSessionKey;
};
export type ButlerSessionKey = { cell: string; project: string; generation: number; wi: string; book?: string };
export type { WorkflowSessionKey };
export type SessionKind =
  | { kind: 'butler'; butler: ButlerSessionKey }
  | { kind: 'workflow'; workflow: WorkflowSessionKey };
const handbookHash = /^[0-9a-f]{64}$/;
export const validButlerKey = (value: unknown): value is ButlerSessionKey => {
  const key = record(value);
  if (key === undefined) return false;
  const keys = Object.keys(key);
  if (keys.some(name => !['cell', 'project', 'generation', 'wi', 'book'].includes(name))) return false;
  if (keys.length !== 4 + (key.book !== undefined ? 1 : 0)) return false;
  const ticket = isProfile(key.cell) && isProject(key.project) && validWorkItem(key.wi);
  return (ticket || key.cell === RunsScope.hub && key.project === RunsScope.project && isRunID(key.wi)) && Number.isSafeInteger(key.generation) && (key.generation as number) >= 1 &&
    (key.book === undefined || (typeof key.book === 'string' && handbookHash.test(key.book)));
};
export const validWorkflowKey = (value: unknown): value is WorkflowSessionKey => {
  const key = record(value);
  return key !== undefined && Object.keys(key).length === 1 && typeof key.id === 'string' && workflowIdPattern.test(key.id);
};

const keptAccess = (access: Access | undefined) => access === undefined || sameAccess(access, allowAll) ? undefined : access;

export const maxSessionTitle = 200;
export const validTitle = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && Array.from(value).length <= maxSessionTitle &&
  !/[\u0000-\u001f\u007f]/.test(value);
export type SessionInitialOptions = Pick<Session, 'requested' | 'access'>;
export type SessionStartOptions = SessionInitialOptions & Pick<Session, 'public' | 'agent' | 'startedBy' | 'timer' | 'taking' | 'carried'>;
export type ToolProjection = { type: 'tool'; toolKey: string; toolName: string; args?: ToolArgs; agent?: SubagentRun } & (
  | { ended?: undefined }
  | { ended: true; isError?: boolean; output?: string; diff?: ToolDiff; worktree?: SubagentWorktree; images?: (StoredImage | OmittedImage)[] }
);
export type MessageProjection = {
  role: 'user' | 'assistant';
  content: ({ type: 'text'; text: string } | HistoryImage | ThinkingProjection)[];
  model?: string;
  provider?: string;
};
export type NoticeProjection = {
  role: 'notice'; source: 'background_task' | 'subagent' | 'compaction' | 'wake' | 'error' | 'account';
  content: { type: 'text'; text: string }[]; timestamp?: number;
};
/** `opener`: on an answer, who opened its turn. `worked`: on an answer, the milliseconds since the one before it in its turn. */
type Entry = { id: string } & (
  { message: MessageProjection | NoticeProjection; at?: number; requestId?: string; opener?: string; worked?: number }
  | { tool: ToolProjection }
);

function messageTime(input: unknown): number | undefined {
  const value = record(input)?.timestamp;
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

export type ThinkingProjection = { type: 'thinking'; thinking: string; durationMs?: number };
const thinkingLimit = 64 * 1024;

function projectThinking(block: Record<string, unknown>): ThinkingProjection | undefined {
  const { thinking, durationMs } = block;
  if (typeof thinking !== 'string' || !thinking.trim()) return;
  const cut = utf8Prefix(thinking, thinkingLimit);
  const kept = cut === thinking ? thinking : `${cut}\n…（思考已截断）`;
  return { type: 'thinking', thinking: kept,
    ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}) };
}

export const spoken = (message: MessageProjection) => message.content.filter(block => block.type !== 'thinking');

export function projectMessage(input: unknown): MessageProjection | undefined {
  const message = record(input);
  if (message?.role !== 'user' && message?.role !== 'assistant') return;
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  if (!Array.isArray(blocks)) return;
  const content: MessageProjection['content'] = [];
  for (const input of blocks) {
    const block = record(input);
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) content.push({ type: 'text', text: block.text });
    const thought = message.role === 'assistant' && block?.type === 'thinking' ? projectThinking(block) : undefined;
    if (thought) content.push(thought);
    if (block?.type === 'image') content.push(historyImage(block));
  }
  if (!content.length) return;
  if (message.role === 'user') return { role: 'user', content };
  const { model, provider } = message;
  return { role: 'assistant', content, ...(modelLabel(model) ? { model } : {}), ...(modelLabel(provider) ? { provider } : {}) };
}

const noticeSources = new Map<unknown, NoticeProjection['source']>([
  ['polyforge.bg-task-notification', 'background_task'], ['polyforge.subagent-notification', 'subagent'],
  ['polyforge.compaction-notification', 'compaction'], ['polyforge.wake-notification', 'wake'],
  ['polyforge.turn-error-notification', 'error'], ['polyforge.account-notification', 'account']]);
const noticeLimit = 4_000;

export function projectNotice(input: unknown): NoticeProjection | undefined {
  const message = record(input);
  const source = message?.role === 'custom' ? noticeSources.get(message.customType) : undefined;
  if (!message || !source) return;
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  const text = (Array.isArray(blocks) ? blocks : []).map(block => record(block))
    .flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n').trim();
  if (!text) return;
  const clipped = text.length > noticeLimit ? `${text.slice(0, noticeLimit).replace(/[\uD800-\uDBFF]$/u, '')}…` : text;
  return { role: 'notice', source, content: [{ type: 'text', text: clipped }] };
}

export const modelLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value) && value !== '<synthetic>';

export function toolResultText(result: unknown): string | undefined {
  const content = typeof result === 'string' ? result : record(result)?.content;
  const pieces = typeof content === 'string' ? [content]
    : Array.isArray(content) ? toolTexts({ content }, true) : undefined;
  if (!pieces) return;
  return boundedText(pieces.join('\n'), 4_096, '\n…（输出已截断）');
}

export const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const leftoverNames = [['trash', /^\.removed-[A-Za-z0-9]{6}$/], ['staging', /^\.new-[A-Za-z0-9]{6}$/]] as const;
export const isHarness = (value: unknown): value is Harness => isCandidateHarness(value);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const marked = (message: MessageProjection): MessageProjection =>
  ({ ...message, content: message.content.map(block => block.type === 'image' ? { type: 'image' } : block) });
const parseRow = (line: Buffer) => JSON.parse(line.toString('utf8')) as Entry;
const endedMark = Buffer.from('"ended":true');
const userMark = Buffer.from('"message":{"role":"user"');
const noticeMark = Buffer.from('"message":{"role":"notice"');
const isRound = (row: Entry): row is Extract<Entry, { message: unknown }> & { message: MessageProjection } => 'message' in row && row.message.role === 'user';
const roundOpener = (row: Entry) => 'message' in row && (isRound(row) ||
  (row.message.role === 'notice' && row.message.source !== 'compaction' && row.message.source !== 'error')) ? row.message : undefined;
const rowModel = (row: Entry): ModelRef | undefined => 'message' in row && row.message.role === 'assistant' && row.message.model
  ? { id: row.message.model, provider: row.message.provider } : undefined;
const toolKeyMark = Buffer.from('"tool":{"type":"tool","toolKey":"');
function toolKeyOf(line: Buffer): string | undefined {
  const at = line.indexOf(toolKeyMark);
  if (at < 0) return;
  const start = at + toolKeyMark.length;
  const end = line.indexOf(34, start);
  const key = end < 0 ? undefined : line.toString('utf8', start, end);
  return key === undefined || key.includes('\\') ? undefined : key;
}
const referencedImages = (rows: readonly Entry[]) => new Set(rows
  .flatMap((row): readonly ({ type: string } | StoredImage)[] => 'message' in row ? row.message.content : row.tool.ended ? row.tool.images ?? [] : [])
  .flatMap(block => 'sha256' in block ? [imageFile(block)] : []));

export class SessionStore {
  readonly sessions = new Map<string, Session>();
  onChange?: () => void;
  private readonly root: string;
  private readonly prepared = new Set<string>();
  private readonly imageUse = new Map<string, number>();
  private readonly messageCounts = new MessageCounts('"message":{"role":"', (line, tally) => {
    const row = parseRow(line);
    if (!('message' in row)) return;
    if (row.message.role !== 'notice' && spoken(row.message).length > 0) tally.messages++;
    if (isRound(row)) tally.rounds++;
    if (row.message.role === 'assistant') tally.worked += row.worked ?? (row.at && tally.at ? Math.max(0, row.at - tally.at) : 0);
    else if (!roundOpener(row)) return;
    tally.at = row.at;
  });

  constructor(state: string) {
    this.root = join(state, 'sessions');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new Error('Expected a private sessions directory.');
    const leftovers = new Map(leftoverNames.map(([kind]) => [kind, { found: 0, failed: 0 }]));
    const skipped: string[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const kind = leftoverNames.find(([, name]) => name.test(entry.name))?.[0];
      if (kind) {
        const count = leftovers.get(kind)!;
        count.found++;
        try { rmSync(join(this.root, entry.name), { recursive: true, force: true }); }
        catch { count.failed++; }
        continue;
      }
      if (!uuid.test(entry.name)) continue;
      let value: Data | undefined;
      try { value = record(JSON.parse(readFileSync(join(this.root, entry.name, 'meta.json'), 'utf8'))); }
      catch {}
      const harness = value && isHarness(value.harness) ? value.harness : undefined;
      if (!value || !harness || value.id !== entry.name || typeof value.cwd !== 'string' || !isAbsolute(value.cwd) ||
          typeof value.createdAt !== 'number' || typeof value.inFlight !== 'boolean' ||
          (value.firstMessage !== undefined && typeof value.firstMessage !== 'string') ||
          (value.requested !== undefined && !readPicks(value.requested, harness)) ||
          (value.contextUsage !== undefined && (JSON.stringify(contextUsage(value.contextUsage)) !== JSON.stringify(value.contextUsage) ||
            record(value.contextUsage)?.stats !== undefined)) ||
          !(value.kind === undefined
            ? value.butler === undefined && value.workflow === undefined
            : value.kind === 'butler'
              ? validButlerKey(value.butler) && value.workflow === undefined
              : value.kind === 'workflow'
                ? validWorkflowKey(value.workflow) && value.butler === undefined
                : false)) {
        skipped.push(entry.name);
        continue;
      }
      const stored = storedAccess(value.access);
      const point = value.kind === 'workflow' ? workflowAccess(stored?.autonomy ?? 'full') : keptAccess(stored);
      if (point) value.access = point;
      else delete value.access;
      if (value.usageStats !== undefined) {
        const stats = usageStats(value.usageStats);
        if (stats) value.usageStats = stats;
        else delete value.usageStats;
      }
      for (const key of ['doing', 'asked']) if (typeof value[key] !== 'string') delete value[key];
      if (value.turnWord !== undefined && value.turnWord !== 'own' && value.turnWord !== 'mate') delete value.turnWord;
      if (value.timer !== undefined && !validId(value.timer)) delete value.timer;
      if (value.title !== undefined && !validTitle(value.title)) delete value.title;
      if (value.archived !== undefined && value.archived !== true) delete value.archived;
      if (value.public !== undefined && value.public !== 'host' && typeof value.public !== 'boolean') delete value.public;
      if (value.seenAt !== undefined && !(Number.isSafeInteger(value.seenAt) && (value.seenAt as number) > 0)) delete value.seenAt;
      if (value.pinnedAt !== undefined && !(Number.isSafeInteger(value.pinnedAt) && (value.pinnedAt as number) > 0)) delete value.pinnedAt;
      const session = value as Session;
      // Older hosts stored the letter as it was sent for a name; delete once no such session is left.
      if (session.firstMessage?.startsWith('[local message id=')) {
        session.firstMessage = namedBy(this.turns(session.id).find(({ text }) => text)?.text ?? session.firstMessage);
      }
      this.sessions.set(session.id, session);
    }
    for (const session of this.sessions.values()) {
      if (session.taking) this.remove(session.id);
      else this.takeOver(session);
    }
    for (const [kind, { found, failed }] of leftovers) {
      if (found) process.stdout.write(`Removed ${found - failed} of ${found} leftover session ${kind} directories.\n`);
    }
    if (skipped.length) process.stderr.write(`Skipped ${skipped.length} session directories with unreadable metadata: ${skipped.join(', ')}.\n`);
  }

  create(harness: Harness, cwd: string, options?: SessionStartOptions, kind?: SessionKind): Session {
    const staged = this.stage(harness, cwd, options, kind);
    try { return staged.publish(); }
    catch (error) { staged.discard(); throw error; }
  }

  stage(harness: Harness, cwd: string, options?: SessionStartOptions, kind?: SessionKind, dispatch?: Session['dispatch']) {
    const session: Session = { id: randomUUID(), harness, cwd, createdAt: Date.now(), inFlight: false };
    if (dispatch) session.dispatch = dispatch;
    if (kind?.kind === 'butler') Object.assign(session, { kind: kind.kind, butler: { ...kind.butler } });
    else if (kind?.kind === 'workflow') Object.assign(session, { kind: kind.kind, workflow: { ...kind.workflow } });
    const { requested } = options ?? {};
    const access = kind?.kind === 'workflow' ? workflowAccess(options?.access?.autonomy ?? 'full') : keptAccess(options?.access);
    const shared = options?.public ?? (kind || dispatch ? undefined : 'host');
    if (shared !== undefined) session.public = shared;
    if (requested) session.requested = { ...requested, ...(requested.model ? { model: { ...requested.model } } : {}) };
    if (access) session.access = access;
    if (options?.agent) session.agent = options.agent;
    if (options?.startedBy) session.startedBy = options.startedBy;
    if (options?.timer) session.timer = options.timer;
    if (options?.taking) session.taking = options.taking;
    if (options?.carried) session.carried = options.carried;
    const staging = mkdtempSync(join(this.root, '.new-'));
    const stateDir = join(staging, 'runtime');
    const discard = () => rmSync(staging, { recursive: true, force: true });
    try { mkdirSync(stateDir, { mode: 0o700 }); }
    catch (error) { discard(); throw error; }
    return {
      id: session.id, stateDir, discard,
      publish: (history: Entry[] = [], imagesFrom?: string) => {
        if (imagesFrom) this.copyImages(imagesFrom, staging, history);
        for (const row of history) {
          if (!('message' in row) || row.message.role !== 'user') continue;
          const text = firstWords(row.message.content.find(block => block.type === 'text')?.text ?? '');
          if (!text) continue;
          session.firstMessage = text;
          break;
        }
        if (history.length) writeFileSync(join(staging, 'history.jsonl'), history.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
        writeFileSync(join(staging, 'meta.json'), JSON.stringify(session), { mode: 0o600, flag: 'wx' });
        renameSync(staging, join(this.root, session.id));
        this.sessions.set(session.id, session);
        this.onChange?.();
        return session;
      },
    };
  }

  runtimeDir(id: string): string {
    const path = join(this.root, id, 'runtime');
    if (realpathSync(path) !== path || !statSync(path).isDirectory()) throw new Error('Invalid runtime directory.');
    return path;
  }

  update(session: Session, patch: Partial<Pick<Session, 'cwd' | 'inFlight' | 'doing' | 'asked' | 'turnWord' | 'firstMessage' | 'requested' | 'access' | 'contextUsage' |
    'usageStats' | 'title' | 'archived' | 'public' | 'seenAt' | 'pinnedAt' | 'butler' | 'startedBy' | 'handedTo' | 'shortSince' | 'stoppedTasks' | 'taking' | 'continues' | 'switchedBy'>>): void {
    const next = { ...session, ...patch };
    if ('access' in patch) {
      next.access = next.kind === 'workflow' ? workflowAccess(patch.access?.autonomy ?? 'full') : keptAccess(patch.access);
    }
    const dir = join(this.root, session.id);
    const tmp = join(dir, '.meta.tmp');
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(dir, 'meta.json'));
    Object.assign(session, next);
    this.onChange?.();
  }

  unused(session: Session): boolean {
    return session.firstMessage === undefined && !session.inFlight && session.contextUsage === undefined &&
      session.usageStats === undefined && this.silent(session);
  }

  blank(session: Session): boolean {
    return session.taking !== undefined || !session.kind && !session.dispatch && !session.agent && !session.title && session.firstMessage === undefined && this.silent(session);
  }

  private silent(session: Session): boolean {
    return withFile(this.historyFile(session.id), fd => fd === undefined || completeLength(fd).size === 0);
  }

  remove(id: string): void {
    const trash = mkdtempSync(join(this.root, '.removed-'));
    renameSync(join(this.root, id), join(trash, id));
    this.sessions.delete(id);
    this.onChange?.();
    this.prepared.delete(id);
    this.imageUse.delete(id);
    this.messageCounts.forget(this.historyFile(id));
    try { rmSync(trash, { recursive: true, force: true }); }
    catch {}
  }

  modified(session: Session): number {
    const times = ['history.jsonl', 'meta.json'].flatMap(name => {
      try { return [Math.floor(statSync(join(this.root, session.id, name)).mtimeMs)]; }
      catch { return []; }
    });
    return times.length ? Math.max(...times) : session.createdAt;
  }

  lastMessageAt(session: Session): number {
    try { return Math.floor(statSync(this.historyFile(session.id)).mtimeMs); }
    catch { return session.createdAt; }
  }

  tally(session: Session): Tally | undefined {
    return this.messageCounts.of(this.historyFile(session.id));
  }

  /** The session that took over last, itself when none did. */
  heir(id: string): string {
    const next = this.sessions.get(id)?.handedTo;
    return next ? this.heir(next) : id;
  }

  latestStretch(id: string): string {
    const next = this.sessions.get(id)?.handedTo;
    return next && this.sessions.get(next)?.continues === id ? this.latestStretch(next) : id;
  }

  stretches(id: string): string[] {
    const before = this.sessions.get(id)?.continues;
    return before && this.sessions.has(before) ? [id, ...this.stretches(before)] : [id];
  }

  takeOver(next: Session): void {
    const old = this.sessions.get(next.continues ?? '');
    if (!old) return;
    const put = (row: Session, patch: Pick<Session, 'startedBy' | 'archived' | 'handedTo'>) => {
      try { this.update(row, patch); }
      catch (error) {
        Object.assign(row, patch);
        process.stderr.write(`${row.id}: ${errorText(error)}\n`);
      }
    };
    if (old.handedTo !== next.id) put(old, { archived: true, handedTo: next.id });
    const last = this.heir(next.id);
    for (const row of this.sessions.values()) if (row.startedBy === old.id) put(row, { startedBy: last });
  }

  historyFile(id: string): string { return join(this.root, id, 'history.jsonl'); }

  append(id: string, input: unknown, entryId: string = randomUUID(), requestId?: string, opener?: string, worked?: number): boolean {
    const message = projectMessage(input) ?? projectNotice(input);
    const at = messageTime(input);
    if (!message) return false;
    const keepOpener = message.role === 'assistant' || (message.role === 'notice' && message.source === 'error');
    this.appendEntry(id, { id: entryId, message, ...(at ? { at } : {}),
      ...(requestId && message.role === 'user' ? { requestId } : {}),
      ...(keepOpener && opener ? { opener } : {}),
      ...(message.role === 'assistant' && worked !== undefined ? { worked } : {}) });
    return true;
  }

  appendTool(id: string, tool: ToolProjection): void {
    this.appendEntry(id, { id: randomUUID(), tool });
  }

  private appendEntry(id: string, entry: Entry): void {
    const path = this.historyFile(id);
    if (!this.prepared.has(id)) {
      const { size, complete } = withFile(path, fd => fd === undefined ? { size: 0, complete: 0 } : completeLength(fd));
      if (complete !== size) truncateSync(path, complete);
      this.prepared.add(id);
    }
    try { appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); }
    catch (error) { this.prepared.delete(id); throw error; }
  }

  saveImage(id: string, input: unknown): HistoryImage {
    const { mimeType, data } = record(input) ?? {};
    if (!isImageMime(mimeType) || typeof data !== 'string' || !data) return { type: 'image' };
    if (data.length > 4 * Math.ceil(maxHistoryImageBytes / 3)) return { type: 'image', omitted: 'too-large' };
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data || !matchesMime(bytes, mimeType)) return { type: 'image' };
    if (bytes.length > maxHistoryImageBytes) return { type: 'image', omitted: 'too-large' };
    const image: StoredImage = { type: 'image', sha256: createHash('sha256').update(bytes).digest('hex'), mimeType, size: bytes.length,
      ...imageSize(bytes, mimeType) };
    try {
      if (!validId(id) || !this.sessions.has(id)) return { type: 'image' };
      const dir = join(this.root, id, 'images');
      const path = join(dir, imageFile(image));
      if (existsSync(path)) return image;
      const used = this.imagesUsed(id);
      if (used + bytes.length > maxSessionImageBytes) return { type: 'image', omitted: 'session-limit' };
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const tmp = join(dir, `.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, path);
      } catch (error) { rmSync(tmp, { force: true }); throw error; }
      this.imageUse.set(id, used + bytes.length);
      return image;
    } catch { return { type: 'image' }; }
  }

  imagePath(id: string, name: string): string | undefined {
    if (!this.sessions.has(id) || !imageFileName.test(name)) return;
    const paths = this.stretches(id).map(at => join(this.root, at, 'images', name));
    return paths.find(path => existsSync(path)) ?? paths[0];
  }

  private imagesUsed(id: string): number {
    let used = this.imageUse.get(id);
    if (used !== undefined) return used;
    used = 0;
    try {
      for (const entry of readdirSync(join(this.root, id, 'images'), { withFileTypes: true })) {
        if (entry.isFile() && imageFileName.test(entry.name)) used += statSync(join(this.root, id, 'images', entry.name)).size;
      }
    } catch (error) { if (!missing(error)) throw error; }
    this.imageUse.set(id, used);
    return used;
  }

  private copyImages(from: string, staging: string, rows: readonly Entry[]): void {
    const names = referencedImages(rows);
    if (!names.size) return;
    mkdirSync(join(staging, 'images'), { mode: 0o700 });
    for (const name of names) {
      try { copyFileSync(join(this.root, from, 'images', name), join(staging, 'images', name)); }
      catch (error) { if (!missing(error)) throw error; }
    }
  }

  forkHistory(id: string, nativePrefix: MessageProjection[], isAnchor: (message: MessageProjection) => boolean): Entry[] {
    if (!nativePrefix.length) return [];
    const rows = this.historyRows(id);
    const natives = nativePrefix.filter(message => spoken(message).length);
    let index = 0;
    for (const [at, row] of rows.entries()) {
      if (!('message' in row) || row.message.role === 'notice' || !spoken(row.message).length) continue;
      if (index === natives.length) {
        if (row.message.role === 'user' && isAnchor(marked(row.message))) return rows.slice(0, at);
        break;
      }
      const native = natives[index];
      if (row.message.role !== native.role || JSON.stringify(spoken(marked(row.message))) !== JSON.stringify(spoken(native))) break;
      index++;
    }
    return nativePrefix.map(message => ({ id: randomUUID(), message }));
  }

  historyBefore(id: string, rowId: string): Entry[] {
    const rows = this.historyRows(id);
    return rows.slice(0, rows.findIndex(row => row.id === rowId));
  }

  private historyRows(id: string): Entry[] {
    let data: Buffer;
    try { data = readFileSync(this.historyFile(id)); }
    catch (error) { if (!missing(error)) throw error; return []; }
    const complete = data.lastIndexOf(10);
    return complete < 0 ? [] : data.subarray(0, complete).toString('utf8').split('\n').map(line => JSON.parse(line) as Entry);
  }

  agentTool(id: string, agentId: string): ToolProjection | undefined {
    const needle = Buffer.from(`"agentId":${JSON.stringify(agentId)}`);
    let latest: ToolProjection | undefined;
    let ended: ToolProjection | undefined;
    withFile(this.historyFile(id), fd => fd !== undefined && linesBackward(fd, line => {
      if (!line.includes(needle)) return;
      const row = parseRow(line);
      if (!('tool' in row) || row.tool.agent?.agentId !== agentId) return;
      latest ??= row.tool;
      if (row.tool.ended) ended = row.tool;
      return !ended;
    }));
    return ended ?? latest;
  }

  userRows(id: string, rowId: string): MessageProjection[] | undefined {
    const rows = this.historyRows(id);
    const at = rows.findIndex(row => row.id === rowId);
    const row = rows[at];
    if (!row || !('message' in row) || row.message.role !== 'user') return;
    return rows.slice(0, at + 1).flatMap(row => 'message' in row && row.message.role === 'user' ? [row.message] : []);
  }

  truncateHistory(id: string, rowId: string): boolean {
    const rows = this.historyRows(id);
    const at = rows.findIndex(row => row.id === rowId);
    if (at < 0) throw failure(404, 'History cursor was not found.');
    const kept = rows.slice(0, at);
    const dir = join(this.root, id);
    const tmp = join(dir, '.history.tmp');
    rmSync(tmp, { force: true });
    writeFileSync(tmp, kept.map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.historyFile(id));
    this.messageCounts.forget(this.historyFile(id));
    this.prepared.delete(id);
    return kept.some(row => 'message' in row && row.message.role === 'user');
  }

  /** What was answered since a message came, in the turns whose opener is known. `aside`: somebody had put a word in by then. */
  answersSince(id: string, requestId: string): { opener: string; text: string; aside?: true; truncated?: true }[] {
    const answers: { opener: string; text: string; aside?: true; truncated?: true }[] = [];
    const marked = Buffer.from('"opener":');
    withFile(this.historyFile(id), fd => fd !== undefined && linesBackward(fd, line => {
      if (!line.includes(userMark) && !line.includes(marked)) return;
      const row = parseRow(line);
      if (!('message' in row)) return;
      if (row.requestId === requestId) return false;
      if (row.message.role === 'user' && row.requestId !== answers[0]?.opener) for (const answer of answers) answer.aside = true;
      if (!row.opener) return;
      if (row.message.role === 'notice') {
        if (isTruncationNotice(row.message)) answers.unshift({ opener: row.opener, text: '', truncated: true });
        return;
      }
      const text = row.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim();
      if (text) answers.unshift({ opener: row.opener, text });
    }));
    return answers;
  }

  /** What its user asked last, whole: no letter, and nothing the host says. */
  lastAsked({ id, doing, asked }: Session): string | undefined {
    const byUser = (text: string) => (readLetter(text)?.source ?? 'user') === 'user';
    if (doing !== undefined && byUser(doing)) return doing;
    withFile(this.historyFile(id), fd => fd !== undefined && linesBackward(fd, line => {
      const row = line.includes(userMark) ? parseRow(line) : undefined;
      if (!row || !isRound(row) || row.requestId?.startsWith('go-on:')) return;
      const text = row.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
      if (!byUser(text) || text === handoverPrompt) return;
      asked = text;
      return false;
    }));
    return asked;
  }

  hasReply(id: string): boolean {
    return this.newest(id, row => 'tool' in row ? true : rowModel(row)) !== undefined;
  }

  replyModel(id: string): ModelRef | undefined {
    const model = this.newest(id, rowModel);
    return model && (this.sessions.get(id)!.harness === 'pi' ? model : { id: model.id });
  }

  private newest<T>(id: string, read: (row: Entry) => T | undefined): T | undefined {
    let found: T | undefined;
    withFile(this.historyFile(id), fd => fd !== undefined && linesBackward(fd, line => {
      found = read(parseRow(line));
      return found === undefined;
    }));
    return found;
  }

  turns(id: string): { entryId: string; text: string; requestId?: string }[] {
    const turns: { entryId: string; text: string; requestId?: string }[] = [];
    for (const at of this.stretches(id).reverse()) withFile(this.historyFile(at), fd => fd !== undefined && linesWith(fd, 0, completeLength(fd).complete, userMark, line => {
      const row = parseRow(line);
      if (!isRound(row)) return;
      const text = row.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
      turns.push({ entryId: row.id, text: text.slice(0, turnTextLimit), ...(row.requestId && { requestId: row.requestId }) });
    }));
    return turns;
  }

  history(id: string, tail: number, before?: string, from?: string) {
    const all = this.stretches(id);
    let at = 0, page = this.page(all[at]!, tail, before, from);
    while (!page.found && ++at < all.length) page = this.page(all[at]!, tail, before, from);
    while (at < all.length - 1 && !page.hasMore && (from === undefined ? page.messages.length < tail : !page.reached)) {
      const later = all[at]!, { harness, createdAt } = this.sessions.get(later)!, line = `从这里起用 ${harnessLabel(harness)}`;
      const more = this.page(all[++at]!, tail - page.messages.length, undefined, from);
      page = { ...more, messages: [...more.messages, { role: 'notice', source: 'account', content: [{ type: 'text', text: line }], timestamp: createdAt }, ...page.messages],
        entryIds: [...more.entryIds, `from-${later}`, ...page.entryIds] };
    }
    if (!page.found || !page.reached) throw failure(404, 'History cursor was not found.');
    const { messages, entryIds, wake } = page;
    return { messages, entryIds, hasMore: page.hasMore || at < all.length - 1, oldestEntryId: entryIds[0], ...(wake && { wake }) };
  }

  private page(id: string, tail: number, before?: string, from?: string) {
    const page: Entry[] = [];
    let found = before === undefined;
    let reached = from === undefined;
    let hasMore = false;
    let wake: { entryId: string; message: NoticeProjection } | undefined;
    const tools = new Map<string, ToolProjection>();
    withFile(this.historyFile(id), fd => {
      if (fd === undefined) return;
      const { complete } = completeLength(fd);
      // `id` must stay the first key of a row's JSON: its bytes find the row.
      let after = before === undefined ? complete : lastLineStarting(fd, Buffer.from(`{"id":${JSON.stringify(before)},`), complete);
      if (after === undefined) {
        linesBackward(fd, (line, start) => {
          if (parseRow(line).id !== before) return;
          after = start;
          return false;
        }, complete);
      }
      if (after === undefined) return;
      found = true;
      linesBackward(fd, line => {
        if (from === undefined ? page.length < tail : !reached) {
          const row = parseRow(line);
          page.push(row);
          if (row.id === from) reached = true;
          return;
        }
        hasMore = true;
        if (roundOpener(page.at(-1)!)) return false;
        if (!line.includes(userMark) && !line.includes(noticeMark)) return;
        const row = parseRow(line);
        const opener = roundOpener(row);
        if (opener?.role === 'notice' && opener.source !== 'account') wake = { entryId: row.id, message: opener };
        return !opener;
      }, after);
      page.reverse();
      for (const row of page) if ('tool' in row && (row.tool.ended || !tools.get(row.tool.toolKey)?.ended)) tools.set(row.tool.toolKey, row.tool);
      if (!tools.size) return;
      linesWith(fd, after, complete, endedMark, line => {
        const key = toolKeyOf(line);
        if (key !== undefined && !tools.has(key)) return;
        const row = parseRow(line);
        if ('tool' in row && row.tool.ended && tools.has(row.tool.toolKey)) tools.set(row.tool.toolKey, row.tool);
      });
    });
    const harness = this.latestStretch(id) !== id && this.sessions.get(id)?.harness;
    return { found, reached, hasMore, wake,
      messages: page.map(row => 'message' in row
        ? { ...row.message, ...(harness && { harness }), ...(row.at ? { timestamp: row.at } : {}), ...(row.requestId ? { requestId: row.requestId } : {}) }
        : { ...(tools.get(row.tool.toolKey) ?? row.tool), ...(harness && { harness }) }),
      entryIds: page.map(row => row.id),
    };
  }
}
