import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { contextUsage, readPicks, usageStats } from '@polyforge/shared';
import type { ContextUsage, HarnessPicks, SubagentRun, SubagentWorktree, ToolArgs, ToolDiff, UsageStats } from '@polyforge/shared';
import { HttpError, record } from './http.ts';
import { isProfile, isProject } from './data-scope.ts';
import type { Data } from './http.ts';
import { completeLength, lastLineStarting, linesBackward, linesWith, withFile } from './history-tail.ts';
import { historyImage, imageFile, imageFileName, imageSize, isImageMime, maxHistoryImageBytes, maxSessionImageBytes } from './history-images.ts';
import type { HistoryImage, OmittedImage, StoredImage } from './history-images.ts';
import { matchesMime } from './images.ts';
import { allowAll, normalize, sameAccess } from '@polyforge/harness/access';
import type { Access } from '@polyforge/harness/access';
import { isPermissionProfile, rollbackProfile, storedAccess } from './permissions.ts';
import type { PermissionProfile } from './permissions.ts';

export type Harness = 'pi' | 'claude';
export type Session = {
  id: string;
  harness: Harness;
  cwd: string;
  createdAt: number;
  firstMessage?: string;
  inFlight: boolean;
  requested?: HarnessPicks;
  /**
   * The session's authorization point (permissions.ts), normalized; without one the session runs 全部放行. meta.json
   * keeps it with dev.30's `permissionProfile` beside it, its rollback projection (sessionMeta).
   */
  access?: Access;
  /** The runtime's last report, kept so an idle session still shows it; its statistics are `usageStats`. */
  contextUsage?: Omit<ContextUsage, 'stats'>;
  /**
   * The statistics of that report. A key of its own: an older service reads `contextUsage` strictly and would refuse
   * to start on extra fields there, while it carries an unknown key along.
   */
  usageStats?: UsageStats;
  /** The owner's name for the session (the sidebar's 重命名); without one the list names it by its first message. */
  title?: string;
  /** 归档: listed apart until restored; the page keeps it read only. */
  archived?: boolean;
  /** The latest message time (`lastMessageAt`) the owner has seen, epoch ms: a later message is unread. */
  seenAt?: number;
  /**
   * A workflow-author session (workflows.ts) edits the workflow draft `draftId` with only the wf_* tools; it is left out of
   * the session list and lives on the workflow editor's page. A butler session (butler.ts) is one project's 管家 in
   * one generation; it is left out of the list too and lives on the 运行态 panel. A session without `kind` is an
   * ordinary one.
   */
  kind?: 'workflow-author' | 'butler';
  draftId?: string;
  butler?: ButlerSessionKey;
};
/** The project a butler session looks after (its Cell and project) and its generation: a handover starts the next. */
export type ButlerSessionKey = { cell: string; project: string; generation: number };
/** A session's kind and draft or project, set once at creation (store.create). */
export type SessionKind = { kind: 'workflow-author'; draftId: string } | { kind: 'butler'; butler: ButlerSessionKey };
const draftIdPattern = /^[0-9a-f]{16}$/;
/** A butler session's key as meta.json keeps it: exactly the three fields. */
export const validButlerKey = (value: unknown): value is ButlerSessionKey => {
  const key = record(value);
  return key !== undefined && Object.keys(key).length === 3 && isProfile(key.cell) && isProject(key.project) && Number.isSafeInteger(key.generation) && (key.generation as number) >= 1;
};

/** A point as a session keeps it: 全部放行 is no point. */
const keptAccess = (access: Access | undefined) => access === undefined || sameAccess(access, allowAll) ? undefined : access;

/**
 * A session's meta.json: the session, and beside its point the dev.30 profile that rolls back to the same or stricter
 * (permissions.ts T2). Transitional: the `permissionProfile` key goes when v0.3.0 (the release) ships.
 */
function sessionMeta(session: Session): string {
  return JSON.stringify({ ...session, permissionProfile: rollbackProfile(session.harness, session.access) });
}

/** A stored point: undefined when absent, null when it does not read (the session is then left out). */
function readAccess(value: unknown): Access | undefined | null {
  if (value === undefined) return undefined;
  try { return normalize(value); }
  catch { return null; }
}
/** The longest session name the sidebar keeps. */
export const maxSessionTitle = 200;
/** A session name the store keeps: trimmed, one line, at most `maxSessionTitle` characters. */
export const validTitle = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && Array.from(value).length <= maxSessionTitle &&
  !/[\u0000-\u001f\u007f]/.test(value);
export type SessionInitialOptions = Pick<Session, 'requested' | 'access'>;
export type ToolProjection = { type: 'tool'; toolKey: string; toolName: string; args?: ToolArgs; agent?: SubagentRun } & (
  | { ended?: undefined }
  | { ended: true; isError?: boolean; output?: string; diff?: ToolDiff; worktree?: SubagentWorktree; images?: (StoredImage | OmittedImage)[] }
);
/** An assistant message keeps the model that wrote it (`model`, and Pi's `provider`), so a mid-session switch reads per message. */
export type MessageProjection = {
  role: 'user' | 'assistant';
  content: ({ type: 'text'; text: string } | HistoryImage | ThinkingProjection)[];
  model?: string;
  provider?: string;
};
/**
 * A row that is neither prompt nor reply: background work that ended and woke the agent (a Pi extension's
 * notification, or the Claude adapter's for a turn Claude starts by itself). The round it opens continues the turn
 * before it on the page. It is kept under `message` so a service without notices passes it through as a message of an
 * unknown role, which its page leaves out.
 */
export type NoticeProjection = { role: 'notice'; source: 'background_task' | 'subagent' | 'compaction' | 'wake'; content: { type: 'text'; text: string }[] };
// `at` is the native message time in epoch milliseconds. Rows without one have no known time.
// `requestId`: the page's request ID of the send a user message echoes (host.ts stamp).
type Entry = { id: string } & ({ message: MessageProjection | NoticeProjection; at?: number; requestId?: string } | { tool: ToolProjection });

function messageTime(input: unknown): number | undefined {
  const value = record(input)?.timestamp;
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

/** A reply's thinking summary, kept up to thinkingLimit; `durationMs`: how long the model thought, when it said. */
export type ThinkingProjection = { type: 'thinking'; thinking: string; durationMs?: number };
const thinkingLimit = 64 * 1024;

function projectThinking(block: Record<string, unknown>): ThinkingProjection | undefined {
  const { thinking, durationMs } = block;
  if (typeof thinking !== 'string' || !thinking.trim()) return;
  const bytes = Buffer.from(thinking);
  // Cut at a character's start: a continuation byte (10xxxxxx) never begins the rest.
  let end = thinkingLimit;
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  const kept = bytes.length > thinkingLimit ? `${bytes.subarray(0, end).toString('utf8')}\n…（思考已截断）` : thinking;
  return { type: 'thinking', thinking: kept,
    ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}) };
}

/** A message's content without its thinking: what the reply says. */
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
    // A kept image's reference or the reason it was left out (history-images.ts); a native block's bytes never.
    if (block?.type === 'image') content.push(historyImage(block));
  }
  if (!content.length) return;
  if (message.role === 'user') return { role: 'user', content };
  const { model, provider } = message;
  return { role: 'assistant', content, ...(modelLabel(model) ? { model } : {}), ...(modelLabel(provider) ? { provider } : {}) };
}

// The Pi extensions' wake-up messages (pi-extensions/PROTOCOL.md §6), by customType; the Claude adapter words its own so.
// Both adapters mark a compaction of the context the same way (adapters/types.ts compactionNotice), where a round of the
// turn starts on the page (#328); Claude marks a round it began with nothing to note (roundMark), which the page does not
// show.
const noticeSources = new Map<unknown, NoticeProjection['source']>([
  ['polyforge.bg-task-notification', 'background_task'], ['polyforge.subagent-notification', 'subagent'],
  ['polyforge.compaction-notification', 'compaction'], ['polyforge.wake-notification', 'wake']]);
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

/** A model or provider name worth keeping: Claude's placeholder for a reply it made up itself is no model. */
export const modelLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value) && value !== '<synthetic>';

export function toolResultText(result: unknown): string | undefined {
  const content = typeof result === 'string' ? result : record(result)?.content;
  const limit = 4_096; // Byte budget for the JSON-encoded preview.
  let text = '';
  if (typeof content === 'string') text = content.slice(0, limit + 1);
  else if (Array.isArray(content)) {
    for (const item of content) {
      const block = record(item);
      const part = block?.type === 'text' && typeof block.text === 'string' ? block.text : block?.type === 'image' ? '[图片]' : '';
      if (!part) continue;
      if (text) text += '\n';
      text += part.slice(0, limit + 1 - text.length);
      if (text.length > limit) break;
    }
  } else return;
  if (Buffer.byteLength(JSON.stringify(text)) <= limit) return text;
  const suffix = '\n…（输出已截断）';
  let preview = text.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/u, '');
  while (Buffer.byteLength(JSON.stringify(preview + suffix)) > limit) {
    preview = preview.slice(0, Math.floor(preview.length / 2)).replace(/[\uD800-\uDBFF]$/u, '');
  }
  return preview + suffix;
}

export const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// The names this store's mkdtempSync calls give their hidden directories: the prefix and six letters or digits.
// stage() publishes a session from a staging directory; remove() empties a session through a trash directory.
const leftoverNames = [['trash', /^\.removed-[A-Za-z0-9]{6}$/], ['staging', /^\.new-[A-Za-z0-9]{6}$/]] as const;
export const isHarness = (value: unknown): value is Harness => value === 'pi' || value === 'claude';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
/** A message's content as the native transcripts (pi-fork.ts, claude-fork.ts) know it: an image by its marker alone. */
const marked = (message: MessageProjection): MessageProjection =>
  ({ ...message, content: message.content.map(block => block.type === 'image' ? { type: 'image' } : block) });
const parseRow = (line: Buffer) => JSON.parse(line.toString('utf8')) as Entry;
const endedMark = Buffer.from('"ended":true');
const toolKeyMark = Buffer.from('"tool":{"type":"tool","toolKey":"');
/** A tool row's key read from its bytes (host.ts writes `type` and `toolKey` first); undefined when it does not read so. */
function toolKeyOf(line: Buffer): string | undefined {
  const at = line.indexOf(toolKeyMark);
  if (at < 0) return;
  const start = at + toolKeyMark.length;
  const end = line.indexOf(34, start);
  const key = end < 0 ? undefined : line.toString('utf8', start, end);
  return key === undefined || key.includes('\\') ? undefined : key;
}
/** The names of the kept images that history rows refer to. */
const referencedImages = (rows: readonly Entry[]) => new Set(rows
  .flatMap((row): readonly ({ type: string } | StoredImage)[] => 'message' in row ? row.message.content : row.tool.ended ? row.tool.images ?? [] : [])
  .flatMap(block => 'sha256' in block ? [imageFile(block)] : []));

export class SessionStore {
  readonly sessions = new Map<string, Session>();
  private readonly root: string;
  private readonly prepared = new Set<string>();
  /** The bytes each session's kept images take, read from its directory at its first image (imagesUsed). */
  private readonly imageUse = new Map<string, number>();

  constructor(state: string) {
    this.root = join(state, 'sessions');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new Error('Expected a private sessions directory.');
    const leftovers = new Map(leftoverNames.map(([kind]) => [kind, { found: 0, failed: 0 }]));
    const skipped: string[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      // Only real directories: a link is never followed, whatever its name.
      if (!entry.isDirectory()) continue;
      // A crash inside remove() leaves its trash directory behind, a crash between stage() and publish() (a fork
      // copying its transcript, say) its staging directory. Neither is a session; the next start removes both.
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
      catch { /* skipped below */ }
      // A session this version cannot read (a newer one wrote a value it does not know, say) is left out and left as it
      // is, so that version still finds it whole.
      const access = readAccess(value?.access);
      if (!value || value.id !== entry.name || !isHarness(value.harness) || typeof value.cwd !== 'string' || !isAbsolute(value.cwd) ||
          typeof value.createdAt !== 'number' || typeof value.inFlight !== 'boolean' ||
          (value.firstMessage !== undefined && typeof value.firstMessage !== 'string') ||
          (value.requested !== undefined && !readPicks(value.requested, value.harness === 'pi')) ||
          (value.permissionProfile !== undefined && !isPermissionProfile(value.permissionProfile)) || access === null ||
          (value.contextUsage !== undefined && (JSON.stringify(contextUsage(value.contextUsage)) !== JSON.stringify(value.contextUsage) ||
            record(value.contextUsage)?.stats !== undefined)) ||
          (value.kind === undefined ? value.draftId !== undefined || value.butler !== undefined
            : value.kind === 'butler' ? value.draftId !== undefined || !validButlerKey(value.butler)
            : value.kind !== 'workflow-author' || value.harness !== 'pi' || typeof value.draftId !== 'string' || !draftIdPattern.test(value.draftId) ||
              value.butler !== undefined)) {
        skipped.push(entry.name);
        continue;
      }
      // The point, or the one a dev.30 rollback left in the profile beside it (permissions.ts T3); the profile itself is
      // written again from the point (sessionMeta).
      const point = keptAccess(storedAccess(value.harness, access, value.permissionProfile as PermissionProfile | undefined));
      delete value.permissionProfile;
      if (point) value.access = point;
      else delete value.access;
      // Statistics are display-only: a part this version does not accept is dropped, never a start failure.
      if (value.usageStats !== undefined) {
        const stats = usageStats(value.usageStats);
        if (stats) value.usageStats = stats;
        else delete value.usageStats;
      }
      // So are the sidebar's name, archive mark and last-seen time.
      if (value.title !== undefined && !validTitle(value.title)) delete value.title;
      if (value.archived !== undefined && value.archived !== true) delete value.archived;
      if (value.seenAt !== undefined && !(Number.isSafeInteger(value.seenAt) && (value.seenAt as number) > 0)) delete value.seenAt;
      this.sessions.set(entry.name, value as Session);
    }
    for (const [kind, { found, failed }] of leftovers) {
      if (found) process.stdout.write(`Removed ${found - failed} of ${found} leftover session ${kind} directories.\n`);
    }
    if (skipped.length) process.stderr.write(`Skipped ${skipped.length} session directories with unreadable metadata: ${skipped.join(', ')}.\n`);
  }

  create(harness: Harness, cwd: string, options?: SessionInitialOptions, kind?: SessionKind): Session {
    const staged = this.stage(harness, cwd, options, kind);
    try { return staged.publish(); }
    catch (error) { staged.discard(); throw error; }
  }

  stage(harness: Harness, cwd: string, options?: SessionInitialOptions, kind?: SessionKind) {
    const session: Session = { id: randomUUID(), harness, cwd, createdAt: Date.now(), inFlight: false };
    if (kind?.kind === 'workflow-author') Object.assign(session, { kind: kind.kind, draftId: kind.draftId });
    if (kind?.kind === 'butler') Object.assign(session, { kind: kind.kind, butler: { ...kind.butler } });
    const { requested } = options ?? {};
    const access = keptAccess(options?.access);
    if (requested) session.requested = { ...requested, ...(requested.model ? { model: { ...requested.model } } : {}) };
    if (access) session.access = access;
    const staging = mkdtempSync(join(this.root, '.new-'));
    const stateDir = join(staging, 'runtime');
    const discard = () => rmSync(staging, { recursive: true, force: true });
    try { mkdirSync(stateDir, { mode: 0o700 }); }
    catch (error) { discard(); throw error; }
    return {
      id: session.id, stateDir, discard,
      /** `imagesFrom`: the session whose rows `history` copies (a fork): the images they name are copied with them. */
      publish: (history: Entry[] = [], imagesFrom?: string) => {
        if (imagesFrom) this.copyImages(imagesFrom, staging, history);
        for (const row of history) {
          if (!('message' in row) || row.message.role !== 'user') continue;
          const text = row.message.content.find(block => block.type === 'text')?.text.trim();
          if (!text) continue;
          session.firstMessage = text.slice(0, 160);
          break;
        }
        if (history.length) writeFileSync(join(staging, 'history.jsonl'), history.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
        writeFileSync(join(staging, 'meta.json'), sessionMeta(session), { mode: 0o600, flag: 'wx' });
        renameSync(staging, join(this.root, session.id));
        this.sessions.set(session.id, session);
        return session;
      },
    };
  }

  runtimeDir(id: string): string {
    const path = join(this.root, id, 'runtime');
    if (realpathSync(path) !== path || !statSync(path).isDirectory()) throw new Error('Invalid runtime directory.');
    return path;
  }

  update(session: Session, patch: Partial<Pick<Session, 'inFlight' | 'firstMessage' | 'requested' | 'access' | 'contextUsage' |
    'usageStats' | 'title' | 'archived' | 'seenAt'>>): void {
    const next = { ...session, ...patch };
    if ('access' in patch) next.access = keptAccess(patch.access);
    const dir = join(this.root, session.id);
    const tmp = join(dir, '.meta.tmp');
    rmSync(tmp, { force: true });
    writeFileSync(tmp, sessionMeta(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(dir, 'meta.json'));
    Object.assign(session, next);
  }

  /** A session nobody used: no message was sent to it and its history projection holds no row. */
  unused(session: Session): boolean {
    return session.firstMessage === undefined && !session.inFlight && session.contextUsage === undefined &&
      session.usageStats === undefined && withFile(this.historyFile(session.id), fd => fd === undefined || completeLength(fd).size === 0);
  }

  /**
   * Removes a session's directory; the caller checked that nothing uses it. The rename comes first, so the directory
   * is either complete under its id or gone from the next start's scan (hidden names are skipped).
   */
  remove(id: string): void {
    const trash = mkdtempSync(join(this.root, '.removed-'));
    renameSync(join(this.root, id), join(trash, id));
    this.sessions.delete(id);
    this.prepared.delete(id);
    this.imageUse.delete(id);
    try { rmSync(trash, { recursive: true, force: true }); }
    catch { /* The next start removes the hidden leftover; the session is already gone. */ }
  }

  /** The session's last activity in epoch ms: the later mtime of its history and metadata, else its creation time. */
  modified(session: Session): number {
    const times = ['history.jsonl', 'meta.json'].flatMap(name => {
      try { return [Math.floor(statSync(join(this.root, session.id, name)).mtimeMs)]; }
      catch { return []; }
    });
    return times.length ? Math.max(...times) : session.createdAt;
  }

  /**
   * The time of the session's latest message in epoch ms: its history's last write (each message and tool row is
   * appended as it completes), else its creation time. A rename, an archive or a read of it changes only the metadata.
   */
  lastMessageAt(session: Session): number {
    try { return Math.floor(statSync(this.historyFile(session.id)).mtimeMs); }
    catch { return session.createdAt; }
  }

  private historyFile(id: string): string { return join(this.root, id, 'history.jsonl'); }


  /** Appends a message or notice row under `entryId`; answers whether the history keeps anything of it. */
  append(id: string, input: unknown, entryId: string = randomUUID(), requestId?: string): boolean {
    const message = projectMessage(input) ?? projectNotice(input);
    const at = messageTime(input);
    if (!message) return false;
    this.appendEntry(id, { id: entryId, message, ...(at ? { at } : {}),
      ...(requestId && message.role === 'user' ? { requestId } : {}) });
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

  /**
   * Keeps image `input` (a runtime's base64 `data` and `mimeType`, history-images.ts RawImage) with session `id`'s history
   * as `images/<sha256>.<ext>`, written once (a repeat is the same file) through a rename. Answers its reference; an image
   * over maxHistoryImageBytes, or a new one past the session's maxSessionImageBytes, is left out with its reason. One that
   * is not PNG, JPEG, GIF or WebP of those bytes, or that cannot be written (the session gone meanwhile, a full disk),
   * stays the bare marker: a history row never fails over its picture.
   */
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
      // Not recursive: a session directory removed meanwhile is not made again.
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

  /** The path of session `id`'s kept image `name` (imageFile's form), whether or not it is there; undefined for no such session. */
  imagePath(id: string, name: string): string | undefined {
    if (!this.sessions.has(id) || !imageFileName.test(name)) return;
    return join(this.root, id, 'images', name);
  }

  /** The bytes session `id`'s kept images take: counted once from its directory, then kept up to date by saveImage. */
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

  /** Copies the kept images `rows` name from session `from` into the staging directory `staging`; one already gone is skipped. */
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
    // What the replies say decides: a reply's thinking is kept apart by one harness and with its text by another.
    const natives = nativePrefix.filter(message => spoken(message).length);
    let index = 0;
    for (const [at, row] of rows.entries()) {
      // The native prefix holds prompts and replies only.
      if (!('message' in row) || row.message.role === 'notice' || !spoken(row.message).length) continue;
      if (index === natives.length) {
        // Copy raw rows so start and end keep their cursors, and an end beyond the cut stays out.
        if (row.message.role === 'user' && isAnchor(marked(row.message))) return rows.slice(0, at);
        break;
      }
      // The text decides; a row's model, which the native prefix does not carry, does not, nor where its images are kept.
      const native = natives[index];
      if (row.message.role !== native.role || JSON.stringify(spoken(marked(row.message))) !== JSON.stringify(spoken(native))) break;
      index++;
    }
    // An abandoned branch or a missing projection cannot supply reliable tool previews.
    return nativePrefix.map(message => ({ id: randomUUID(), message }));
  }

  /** Every row: for a fork or an edit, which work on the rows up to a cut anywhere in the history. */
  private historyRows(id: string): Entry[] {
    let data: Buffer;
    try { data = readFileSync(this.historyFile(id)); }
    catch (error) { if (!missing(error)) throw error; return []; }
    const complete = data.lastIndexOf(10);
    return complete < 0 ? [] : data.subarray(0, complete).toString('utf8').split('\n').map(line => JSON.parse(line) as Entry);
  }

  /** The latest saved card of Claude sub-agent `agentId` (its `agent.agentId`), ended rows first: how it last ended. */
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

  /** The user messages up to and including history row `rowId`, which must be one (its native prompt is at the same position). */
  userRows(id: string, rowId: string): MessageProjection[] | undefined {
    const rows = this.historyRows(id);
    const at = rows.findIndex(row => row.id === rowId);
    const row = rows[at];
    if (!row || !('message' in row) || row.message.role !== 'user') return;
    return rows.slice(0, at + 1).flatMap(row => 'message' in row && row.message.role === 'user' ? [row.message] : []);
  }

  /**
   * Cuts the history projection before row `rowId` (「从此处编辑」 once the native branch moved). The rows are rewritten
   * through a temporary file and a rename, so a crash leaves the old or the new projection. Returns whether a user message
   * remains.
   */
  truncateHistory(id: string, rowId: string): boolean {
    const rows = this.historyRows(id);
    const at = rows.findIndex(row => row.id === rowId);
    if (at < 0) throw new HttpError(404, 'History cursor was not found.');
    const kept = rows.slice(0, at);
    const dir = join(this.root, id);
    const tmp = join(dir, '.history.tmp');
    rmSync(tmp, { force: true });
    writeFileSync(tmp, kept.map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.historyFile(id));
    this.prepared.delete(id);
    return kept.some(row => 'message' in row && row.message.role === 'user');
  }

  /**
   * The `tail` rows before row `before` (the latest without one), read from the file's end: the latest page costs its own
   * rows whatever the history's length, an older one also a scan without parsing of the rows after it.
   */
  history(id: string, tail: number, before?: string) {
    const page: Entry[] = [];
    let found = before === undefined;
    let hasMore = false;
    // Both records of a call keep their cursor, and each shows its confirmed outcome. An outcome is written after its
    // start, so it is in the page or after it.
    const tools = new Map<string, ToolProjection>();
    withFile(this.historyFile(id), fd => {
      if (fd === undefined) return;
      const { complete } = completeLength(fd);
      // Where the rows after the page begin: the cursor's row. Each row is written by JSON.stringify with `id` its first
      // key, so its bytes find it; a row written otherwise is found by parsing each row.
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
        if (page.length === tail) {
          hasMore = true;
          return false;
        }
        page.push(parseRow(line));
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
    if (!found) throw new HttpError(404, 'History cursor was not found.');
    return {
      messages: page.map(row => 'message' in row
        ? { ...row.message, ...(row.at ? { timestamp: row.at } : {}), ...(row.requestId ? { requestId: row.requestId } : {}) }
        : tools.get(row.tool.toolKey) ?? row.tool),
      entryIds: page.map(row => row.id),
      hasMore, oldestEntryId: page[0]?.id,
    };
  }

  /**
   * Stages a session brought over from another host (the v0.2 import, import-v02-sessions.ts): as stage(), with its
   * original creation time and name. The caller writes the native transcript (Pi's into `stateDir`, Claude's under its
   * own config) before publish(), which writes the history projection, dates history and metadata to the last message
   * (the list shows when the conversation happened, not when it was imported), and answers the session with the
   * fingerprint removeImported() compares.
   */
  importSession(harness: Harness, cwd: string, { createdAt, title, requested, access: imported }: ImportOptions) {
    const session: Session = { id: randomUUID(), harness, cwd, createdAt, inFlight: false };
    const access = keptAccess(imported);
    if (requested) session.requested = { ...requested, ...(requested.model ? { model: { ...requested.model } } : {}) };
    if (access) session.access = access;
    if (title) session.title = title;
    const staging = mkdtempSync(join(this.root, '.new-'));
    const stateDir = join(staging, 'runtime');
    const discard = () => rmSync(staging, { recursive: true, force: true });
    try { mkdirSync(stateDir, { mode: 0o700 }); }
    catch (error) { discard(); throw error; }
    return {
      id: session.id, stateDir, discard,
      publish: (rows: readonly ImportedRow[]): { session: Session; fingerprint: ImportFingerprint } => {
        const history: Entry[] = rows.map(({ message, at }) => ({ id: randomUUID(), message, ...(at !== undefined ? { at } : {}) }));
        for (const { message } of rows) {
          const text = message.role === 'user' ? message.content.find(block => block.type === 'text')?.text.trim() : undefined;
          if (!text) continue;
          session.firstMessage = text.slice(0, 160);
          break;
        }
        const files = [join(staging, 'meta.json')];
        if (history.length) {
          files.push(join(staging, 'history.jsonl'));
          writeFileSync(files[1], history.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
        }
        writeFileSync(files[0], sessionMeta(session), { mode: 0o600, flag: 'wx' });
        const last = new Date(rows.reduce((latest, row) => Math.max(latest, row.at ?? 0), 0) || createdAt);
        for (const file of files) utimesSync(file, last, last);
        // Taken in the staging directory: the published session is the same files under its id.
        const fingerprint = importFingerprint(staging, session);
        renameSync(staging, join(this.root, session.id));
        this.sessions.set(session.id, session);
        return { session, fingerprint };
      },
    };
  }

  /**
   * Removes session `id` of an import (importSession) if it is still as publish() left it — the same history
   * projection, runtime directory and metadata but for the owner's last-seen time and archive mark — through `drop`
   * (remove() unless the caller has more to drop with it). The caller checked that nothing runs it. Answers 'missing'
   * for a session already gone and 'changed' for one it keeps.
   */
  removeImported(id: string, expected: ImportFingerprint, drop: (id: string) => void = gone => this.remove(gone)): 'removed' | 'changed' | 'missing' {
    const session = this.sessions.get(id);
    if (!session) return 'missing';
    if (!sameFingerprint(importFingerprint(join(this.root, id), session), expected)) return 'changed';
    drop(id);
    return 'removed';
  }
}

/** A session importSession() stages: its original creation time and name, and the options a new session starts with. */
export type ImportOptions = SessionInitialOptions & { createdAt: number; title?: string };
/** One history row of an imported session; `at` is its native time in epoch ms. */
export type ImportedRow = { message: MessageProjection | NoticeProjection; at?: number };
/** The sha256 of an imported session's history projection, its runtime directory, and its metadata but seenAt and archived. */
export type ImportFingerprint = { history: string; runtime: string; meta: string };

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const byName = (a: { name: string }, b: { name: string }) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
/** JSON with every object's keys sorted: the same value always reads the same, whatever order its keys were set in. */
const canonical = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => record(item)
  ? Object.fromEntries(Object.entries(item as Data).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

/**
 * What removeImported() compares for the session in directory `dir`: history.jsonl's bytes ('absent' without one), the
 * runtime directory's names and its files' bytes (a native transcript the harness wrote to), and the metadata without
 * the owner's last-seen time and archive mark (reading or archiving it is no change; a rename, a prompt or a new model is).
 */
export function importFingerprint(dir: string, session: Session): ImportFingerprint {
  let history = 'absent';
  try { history = sha256(readFileSync(join(dir, 'history.jsonl'))); }
  catch (error) { if (!missing(error)) throw error; }
  const runtime = createHash('sha256');
  for (const entry of readdirSync(join(dir, 'runtime'), { withFileTypes: true }).sort(byName)) {
    const content = entry.isFile() ? sha256(readFileSync(join(dir, 'runtime', entry.name))) : entry.isDirectory() ? 'directory' : 'other';
    runtime.update(`${JSON.stringify(entry.name)} ${content}\n`);
  }
  return { history, runtime: runtime.digest('hex'), meta: sha256(canonical({ ...session, seenAt: undefined, archived: undefined })) };
}

export const sameFingerprint = (a: ImportFingerprint, b: ImportFingerprint) =>
  a.history === b.history && a.runtime === b.runtime && a.meta === b.meta;
