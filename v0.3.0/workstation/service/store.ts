import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HttpError, record } from './http.ts';
import { readPicks } from './harness-options.ts';
import type { Picks } from './harness-options.ts';
import { isPermissionProfile } from './permissions.ts';
import type { PermissionProfile } from './permissions.ts';
import { contextUsage } from './tool-projection.ts';
import type { ContextUsage, SubagentProjection, ToolArgs, ToolDiff } from './tool-projection.ts';

export type Harness = 'pi' | 'claude';
export type Session = {
  id: string;
  harness: Harness;
  cwd: string;
  createdAt: number;
  firstMessage?: string;
  inFlight: boolean;
  requested?: Picks;
  permissionProfile?: PermissionProfile;
  /** The runtime's last report, kept so an idle session still shows it. */
  contextUsage?: ContextUsage;
};
export type SessionInitialOptions = Pick<Session, 'requested' | 'permissionProfile'>;
export type ToolProjection = { type: 'tool'; toolKey: string; toolName: string; args?: ToolArgs; agent?: SubagentProjection } & (
  | { ended?: undefined }
  | { ended: true; isError?: boolean; output?: string; diff?: ToolDiff }
);
export type MessageProjection = { role: 'user' | 'assistant'; content: ({ type: 'text'; text: string } | { type: 'image' })[] };
// `at` is the native message time in epoch milliseconds. Rows without one have no known time.
type Entry = { id: string } & ({ message: MessageProjection; at?: number } | { tool: ToolProjection });

function messageTime(input: unknown): number | undefined {
  const value = record(input)?.timestamp;
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

export function projectMessage(input: unknown): MessageProjection | undefined {
  const message = record(input);
  if (message?.role !== 'user' && message?.role !== 'assistant') return;
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  if (!Array.isArray(blocks)) return;
  const content: MessageProjection['content'] = [];
  for (const input of blocks) {
    const block = record(input);
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) content.push({ type: 'text', text: block.text });
    if (block?.type === 'image') content.push({ type: 'image' });
  }
  if (content.length) return { role: message.role, content };
}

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

export class SessionStore {
  readonly sessions = new Map<string, Session>();
  private readonly root: string;
  private readonly prepared = new Set<string>();

  constructor(state: string) {
    this.root = join(state, 'sessions');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new Error('Expected a private sessions directory.');
    const leftovers = new Map(leftoverNames.map(([kind]) => [kind, { found: 0, failed: 0 }]));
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
      const value = record(JSON.parse(readFileSync(join(this.root, entry.name, 'meta.json'), 'utf8')));
      if (!value || value.id !== entry.name || !isHarness(value.harness) || typeof value.cwd !== 'string' || !isAbsolute(value.cwd) ||
          typeof value.createdAt !== 'number' || typeof value.inFlight !== 'boolean' ||
          (value.firstMessage !== undefined && typeof value.firstMessage !== 'string') ||
          (value.requested !== undefined && !readPicks(value.requested, value.harness === 'pi')) ||
          (value.permissionProfile !== undefined && !isPermissionProfile(value.permissionProfile)) ||
          (value.contextUsage !== undefined && JSON.stringify(contextUsage(value.contextUsage)) !== JSON.stringify(value.contextUsage))) {
        throw new Error('Invalid station session metadata.');
      }
      this.sessions.set(entry.name, value as Session);
    }
    for (const [kind, { found, failed }] of leftovers) {
      if (found) process.stdout.write(`Removed ${found - failed} of ${found} leftover session ${kind} directories.\n`);
    }
  }

  create(harness: Harness, cwd: string, options?: SessionInitialOptions): Session {
    const staged = this.stage(harness, cwd, options);
    try { return staged.publish(); }
    catch (error) { staged.discard(); throw error; }
  }

  stage(harness: Harness, cwd: string, options?: SessionInitialOptions) {
    const session: Session = { id: randomUUID(), harness, cwd, createdAt: Date.now(), inFlight: false };
    const { requested, permissionProfile } = options ?? {};
    if (requested) session.requested = { ...requested, ...(requested.model ? { model: { ...requested.model } } : {}) };
    if (permissionProfile) session.permissionProfile = permissionProfile;
    const staging = mkdtempSync(join(this.root, '.new-'));
    const stateDir = join(staging, 'runtime');
    const discard = () => rmSync(staging, { recursive: true, force: true });
    try { mkdirSync(stateDir, { mode: 0o700 }); }
    catch (error) { discard(); throw error; }
    return {
      id: session.id, stateDir, discard,
      publish: (history: Entry[] = []) => {
        for (const row of history) {
          if (!('message' in row) || row.message.role !== 'user') continue;
          const text = row.message.content.find(block => block.type === 'text')?.text.trim();
          if (!text) continue;
          session.firstMessage = text.slice(0, 160);
          break;
        }
        if (history.length) writeFileSync(join(staging, 'history.jsonl'), history.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
        writeFileSync(join(staging, 'meta.json'), JSON.stringify(session), { mode: 0o600, flag: 'wx' });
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

  update(session: Session, patch: Partial<Pick<Session, 'inFlight' | 'firstMessage' | 'requested' | 'permissionProfile' | 'contextUsage'>>): void {
    const next = { ...session, ...patch };
    const dir = join(this.root, session.id);
    const tmp = join(dir, '.meta.tmp');
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(dir, 'meta.json'));
    Object.assign(session, next);
  }

  /** A session nobody used: no message was sent to it and its history projection holds no row. */
  unused(session: Session): boolean {
    return session.firstMessage === undefined && !session.inFlight && session.contextUsage === undefined &&
      this.historyBytes(session.id).length === 0;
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

  private historyFile(id: string): string { return join(this.root, id, 'history.jsonl'); }

  private historyBytes(id: string): Buffer {
    try { return readFileSync(this.historyFile(id)); }
    catch (error) { if (!missing(error)) throw error; return Buffer.alloc(0); }
  }

  append(id: string, input: unknown): void {
    const message = projectMessage(input);
    const at = messageTime(input);
    if (message) this.appendEntry(id, { id: randomUUID(), message, ...(at ? { at } : {}) });
  }

  appendTool(id: string, tool: ToolProjection): void {
    this.appendEntry(id, { id: randomUUID(), tool });
  }

  private appendEntry(id: string, entry: Entry): void {
    const path = this.historyFile(id);
    if (!this.prepared.has(id)) {
      const existing = this.historyBytes(id);
      const complete = existing.lastIndexOf(10) + 1;
      if (complete !== existing.length) truncateSync(path, complete);
      this.prepared.add(id);
    }
    try { appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); }
    catch (error) { this.prepared.delete(id); throw error; }
  }

  forkHistory(id: string, nativePrefix: MessageProjection[], isAnchor: (message: MessageProjection) => boolean): Entry[] {
    if (!nativePrefix.length) return [];
    const rows = this.historyRows(id);
    let index = 0;
    for (const [at, row] of rows.entries()) {
      if (!('message' in row)) continue;
      if (index === nativePrefix.length) {
        // Copy raw rows so start and end keep their cursors, and an end beyond the cut stays out.
        if (row.message.role === 'user' && isAnchor(row.message)) return rows.slice(0, at);
        break;
      }
      if (JSON.stringify(row.message) !== JSON.stringify(nativePrefix[index])) break;
      index++;
    }
    // An abandoned branch or a missing projection cannot supply reliable tool previews.
    return nativePrefix.map(message => ({ id: randomUUID(), message }));
  }

  private historyRows(id: string): Entry[] {
    const data = this.historyBytes(id);
    const complete = data.lastIndexOf(10);
    return complete < 0 ? [] : data.subarray(0, complete).toString('utf8').split('\n').map(line => JSON.parse(line) as Entry);
  }

  history(id: string, tail: number, before?: string) {
    const rows = this.historyRows(id);
    const end = before === undefined ? rows.length : rows.findIndex(row => row.id === before);
    if (end < 0) throw new HttpError(404, 'History cursor was not found.');
    const start = Math.max(0, end - tail);
    const page = rows.slice(start, end);
    // Both records keep their cursor. An older page can still show the confirmed outcome.
    const tools = new Map(page.flatMap(row => 'tool' in row ? [[row.tool.toolKey, row.tool] as const] : []));
    if (tools.size) {
      for (const row of rows) {
        if ('tool' in row && row.tool.ended && tools.has(row.tool.toolKey)) tools.set(row.tool.toolKey, row.tool);
      }
    }
    return {
      messages: page.map(row => 'message' in row
        ? row.at ? { ...row.message, timestamp: row.at } : row.message
        : tools.get(row.tool.toolKey) ?? row.tool),
      entryIds: page.map(row => row.id),
      hasMore: start > 0, oldestEntryId: page[0]?.id,
    };
  }
}
