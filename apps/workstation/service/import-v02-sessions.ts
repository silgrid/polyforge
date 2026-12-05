import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ClaudeForkError, conversation, listClaudeForkEntries } from './adapters/claude-fork.ts';
import { parsePiSession } from './adapters/pi-fork.ts';
import { contains } from './config.ts';
import type { Config } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import { importFingerprint, isHarness, projectMessage, sameFingerprint, validTitle } from './store.ts';
import type { Harness, ImportFingerprint, ImportOptions, ImportedRow, MessageProjection, Session, SessionInitialOptions, SessionStore } from './store.ts';

// The v0.2 → v0.3 migration's session import (lanes/D26-dist/MIG-VSESS/interface.md). The upload (V-UP) issues a
// token for one import; the import script, which the import conversation's AI runs on this host, sends each v0.2 Pi or
// Claude transcript as it was, and the host moves it to a new session in the import's workspace: Pi's header gets the
// new id and cwd, every Claude frame the new sessionId and cwd. Its undo removes only that import's sessions nobody
// changed since. The token, never the host login, opens these routes; the files under <state>/imports/<importId>/ are
// readable by the host's own user, as the session files are.

const tokenLifetime = 7 * 24 * 60 * 60 * 1000;
const maxRequestBytes = 96 * 1024 * 1024;
const maxTranscriptBytes = 64 * 1024 * 1024;
const importIdPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// The paths this module answers; any other /api/import-v02/… path is the upload's, behind the host login.
const route = /^\/api\/import-v02\/([^/]*)\/(?:sessions(?:\/([^/]*))?|(token))$/;
const requestFields = new Set(['harness', 'sourceKey', 'transcript', 'cwd', 'title', 'createdAt']);
// Claude's conversation rows: conversation() wants each in the session and its cwd.
const conversationRows = new Set(['user', 'assistant', 'attachment', 'system']);

/** What the station lends the routes: its session store and its view of the sessions' hosts. */
export type ImportContext = {
  state: string;
  store: SessionStore;
  /** The options a new session of `harness` starts with (设置's defaults), as /api/agent/new gives them. */
  initial(harness: Harness): SessionInitialOptions | undefined;
  /** A turn, an input request, a start, a fork or background work holds the session (station sessionBusy). */
  busy(id: string): boolean;
  /** Stops the session's idle runtime and waits for it (SessionHost.stopForDelete): Claude flushes its transcript. */
  stop(id: string): Promise<void> | undefined;
  /** Drops the session: its host, its streams and its directory (station dropSession). */
  drop(id: string): void;
};

type Grant = { importId: string; tokenSha256: string; workspace: string; issuedAt: number; expiresAt: number };
type Recorded = {
  sourceKey: string; sessionId: string; harness: Harness; cwd: string; importedAt: number; messages: number;
  fingerprint: ImportFingerprint;
  /** A Claude session's transcript as the import published it. */
  claude?: { path: string; sha256: string };
};
type Imported = { session: Session; fingerprint: ImportFingerprint; messages: number; claude?: Recorded['claude'] };

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const refuse = (status: number, code: string, message: string) => new HttpError(status, message, { ok: false, outcome: 'refused', code });
const invalidRequest = (message = '导入请求的字段无效。') => refuse(400, 'invalid-request', message);
const unreadable = (message: string) => refuse(422, 'invalid-transcript', message);
const tooLarge = () => refuse(413, 'too-large', `转录超过 ${maxTranscriptBytes / 1024 / 1024} MiB。`);
const importDir = (state: string, importId: string) => join(state, 'imports', importId);

function time(value: unknown): number | undefined {
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

/**
 * Claude Code's name for the project directory of `cwd` under ~/.claude/projects, as Claude 2.1.329 makes it: every
 * character but [A-Za-z0-9] becomes '-'; a name over 200 characters keeps 200 and appends '-' and the absolute value
 * of the path's 32-bit string hash in base 36 (lanes/D26-dist/MIG-VSESS/probe).
 */
export function claudeProjectDir(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (hash << 5) - hash + cwd.charCodeAt(index) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/** The station's loopback address: a listen address on every interface is reached on loopback. */
function loopbackUrl(host: string, port: number): string {
  const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' || host === '::0' ? '::1' : host;
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
}

/**
 * Issues the token of import `importId` (the package's sha256 in lowercase hex) into `workspace`, replacing any
 * earlier one: `<state>/imports/<importId>/token` (0600) is what the import script reads — the token, where to reach
 * this host and the Host it answers — and `grant.json` beside it what the host checks (the token's sha256 only). The
 * token creates sessions until `expiresAt`; listing and undoing work until it is revoked.
 */
export function issueImportToken({ state, importId, workspace, station, ttlMs = tokenLifetime }: {
  state: string; importId: string; workspace: string; station: Pick<Config, 'host' | 'port' | 'origin'>; ttlMs?: number;
}): { tokenFile: string; expiresAt: number } {
  if (!importIdPattern.test(importId)) throw new Error('The import id must be the package sha256 in lowercase hex.');
  if (!isAbsolute(workspace) || realpathSync(workspace) !== workspace || !statSync(workspace).isDirectory()) {
    throw new Error('The import workspace must be an existing canonical directory.');
  }
  const dir = importDir(state, importId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('base64url');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + ttlMs;
  writeFileAtomic(join(dir, 'grant.json'), JSON.stringify({ version: 1, importId, tokenSha256: sha256(token), workspace, issuedAt, expiresAt }));
  const tokenFile = join(dir, 'token');
  writeFileAtomic(tokenFile, `${JSON.stringify({ version: 1, importId, token, url: loopbackUrl(station.host, station.port),
    host: station.origin.host, workspace, expiresAt })}\n`);
  return { tokenFile, expiresAt };
}

/** Revokes the token of import `importId`; the record of its sessions stays, so a new token dedupes by source. */
export function revokeImportToken(state: string, importId: string): void {
  if (!importIdPattern.test(importId)) throw new Error('The import id must be the package sha256 in lowercase hex.');
  for (const name of ['grant.json', 'token']) rmSync(join(importDir(state, importId), name), { force: true });
}

function readGrant(state: string, importId: string): Grant | undefined {
  const file = readSmallFile(join(importDir(state, importId), 'grant.json'), 4096);
  if (file.kind !== 'file') return;
  let value: Data | undefined;
  try { value = record(JSON.parse(file.bytes.toString('utf8'))); } catch { return; }
  if (value?.version !== 1 || value.importId !== importId || typeof value.tokenSha256 !== 'string' || !importIdPattern.test(value.tokenSha256) ||
      typeof value.workspace !== 'string' || !isAbsolute(value.workspace) || !Number.isSafeInteger(value.issuedAt) ||
      !Number.isSafeInteger(value.expiresAt)) return;
  return value as Grant;
}

function authorize(req: IncomingMessage, state: string, importId: string, creating: boolean): Grant {
  const values = req.headersDistinct.authorization;
  const match = values?.length === 1 ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(values[0]) : null;
  if (!match) throw refuse(401, 'token-required', '需要本次导入的令牌（Authorization: Bearer）。');
  const grant = importIdPattern.test(importId) ? readGrant(state, importId) : undefined;
  if (!grant || !timingSafeEqual(Buffer.from(sha256(match[1]), 'hex'), Buffer.from(grant.tokenSha256, 'hex'))) {
    throw refuse(401, 'token-invalid', '导入令牌无效或已作废。');
  }
  if (creating && Date.now() >= grant.expiresAt) throw refuse(401, 'token-expired', '导入令牌已过期，请重新上传数据包。');
  return grant;
}

const recordedShape = (row: Data | undefined) => row && typeof row.sourceKey === 'string' && typeof row.sessionId === 'string' &&
  isHarness(row.harness) && typeof row.cwd === 'string' && Number.isSafeInteger(row.importedAt) && Number.isSafeInteger(row.messages) &&
  record(row.fingerprint) && ['history', 'runtime', 'meta'].every(key => typeof record(row.fingerprint)![key] === 'string') &&
  (row.claude === undefined || (typeof record(row.claude)?.path === 'string' && typeof record(row.claude)?.sha256 === 'string'));

/** The sessions import `importId` brought in and still answers for (sessions.json); a damaged record refuses everything. */
function readRecords(state: string, importId: string): Recorded[] {
  const file = readSmallFile(join(importDir(state, importId), 'sessions.json'), 64 * 1024 * 1024);
  if (file.kind === 'missing') return [];
  const damaged = () => refuse(500, 'import-failed', '本次导入的会话记录无法读取。');
  if (file.kind !== 'file' || file.changed) throw damaged();
  let value: Data | undefined;
  try { value = record(JSON.parse(file.bytes.toString('utf8'))); } catch { throw damaged(); }
  const rows = value?.version === 1 && Array.isArray(value.sessions) ? value.sessions.map(row => record(row)) : undefined;
  if (!rows?.every(recordedShape)) throw damaged();
  return rows as Recorded[];
}

function writeRecords(state: string, importId: string, sessions: Recorded[]): void {
  writeFileAtomic(join(importDir(state, importId), 'sessions.json'), JSON.stringify({ version: 1, importId, sessions }));
}

// One change at a time per import: a creation and an undo of the same import never interleave on its record.
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/** The session's working directory: the import's workspace, or a directory already in it, by its canonical path. */
function targetCwd(workspace: string, input: unknown): string {
  const path = input ?? workspace;
  const refused = () => refuse(400, 'invalid-cwd', '工作目录须是导入的工作空间或其中已有的子目录。');
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || !isAbsolute(path)) throw refused();
  let canonical: string;
  try { canonical = realpathSync(path); } catch { throw refused(); }
  if (canonical !== path || (path !== workspace && !contains(workspace, path)) || !statSync(path).isDirectory()) throw refused();
  return path;
}

/** Pi: the header (the first record) gets the new id and cwd, every other line stays as written. */
function importPi(store: SessionStore, transcript: string, cwd: string, options: Omit<ImportOptions, 'createdAt'> & { createdAt?: number }): Imported {
  const lines = transcript.split('\n');
  const at = lines.findIndex(line => line.trim());
  let header: Data | undefined;
  try { header = at < 0 ? undefined : record(JSON.parse(lines[at])); } catch { /* refused below */ }
  if (header?.type !== 'session') throw unreadable('Pi 转录缺少会话头行。');
  const staged = store.importSession('pi', cwd, { ...options, createdAt: options.createdAt ?? time(header.timestamp) ?? Date.now() });
  try {
    lines[at] = JSON.stringify({ ...header, id: staged.id, cwd });
    const joined = lines.join('\n');
    const text = joined.endsWith('\n') ? joined : `${joined}\n`;
    if (Buffer.byteLength(text) > maxTranscriptBytes) throw tooLarge();
    let session;
    try { session = parsePiSession(text); } catch { throw unreadable('Pi 转录不是 version 3 的会话文件，或条目的父链不完整。'); }
    const rows = session.branch.flatMap((entry): ImportedRow[] => {
      if (entry.value.type !== 'message') return [];
      const message = projectMessage(entry.value.message);
      const when = time(record(entry.value.message)?.timestamp) ?? time(entry.value.timestamp);
      return message ? [{ message, ...(when !== undefined ? { at: when } : {}) }] : [];
    });
    if (!rows.length) throw unreadable('转录里没有任何消息。');
    writeFileSync(join(staged.stateDir, `${staged.id}.jsonl`), text, { mode: 0o600, flag: 'wx' });
    return { ...staged.publish(rows), messages: rows.length };
  } catch (error) {
    staged.discard();
    throw error;
  }
}

/**
 * Claude: every frame with a sessionId or a cwd gets the new ones (a conversation row gets both), and the transcript is
 * published under the station HOME's ~/.claude/projects/<the cwd's project directory>/, where claude.start() resumes it.
 * The history holds the prompts the fork and edit anchors list and the replies' text, as the live adapter projects them.
 */
async function importClaude(store: SessionStore, transcript: string, cwd: string,
  options: Omit<ImportOptions, 'createdAt'> & { createdAt?: number }): Promise<Imported> {
  const frames: Data[] = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    let frame: Data | undefined;
    try { frame = record(JSON.parse(line)); } catch { /* refused below */ }
    if (!frame || typeof frame.type !== 'string') throw unreadable('Claude 转录不是完整的 JSONL。');
    frames.push(frame);
  }
  const first = frames.find(frame => (frame.type === 'user' || frame.type === 'assistant') && time(frame.timestamp));
  const staged = store.importSession('claude', cwd, { ...options, createdAt: options.createdAt ?? time(first?.timestamp) ?? Date.now() });
  let published: string | undefined;
  try {
    const id = staged.id;
    const text = frames.map(frame => JSON.stringify(conversationRows.has(frame.type as string) ? { ...frame, sessionId: id, cwd }
      : { ...frame, ...('sessionId' in frame && { sessionId: id }), ...('cwd' in frame && { cwd }) })).join('\n') + '\n';
    if (Buffer.byteLength(text) > maxTranscriptBytes) throw tooLarge();
    let chain;
    try { ({ chain } = conversation(text, { id, cwd, stateDir: staged.stateDir })); }
    catch (error) { throw error instanceof ClaudeForkError ? unreadable(`Claude 转录无法校验：${error.message}`) : error; }
    const project = join(homedir(), '.claude', 'projects', claudeProjectDir(cwd));
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const path = join(project, `${id}.jsonl`);
    const staging = mkdtempSync(join(project, '.import-'));
    try {
      writeFileSync(join(staging, 'transcript.jsonl'), text, { mode: 0o600, flag: 'wx' });
      linkSync(join(staging, 'transcript.jsonl'), path);
      published = path;
    } finally { rmSync(staging, { recursive: true, force: true }); }
    const prompts = new Map((await listClaudeForkEntries({ id, cwd, stateDir: staged.stateDir })).map(entry => [entry.entryId, entry.content]));
    const rows = chain.flatMap(({ id: entryId, frame }): ImportedRow[] => {
      let message: MessageProjection | undefined;
      if (frame.type === 'user') {
        const content = prompts.get(entryId);
        if (content) message = { role: 'user', content };
      } else if (frame.type === 'assistant') {
        const projected = projectMessage(frame.message);
        const content = projected?.content.filter(block => block.type === 'text');
        if (projected && content?.length) message = { ...projected, content };
      }
      const when = time(frame.timestamp);
      return message ? [{ message, ...(when !== undefined ? { at: when } : {}) }] : [];
    });
    if (!rows.length) throw unreadable('转录里没有任何消息。');
    return { ...staged.publish(rows), messages: rows.length, claude: { path, sha256: sha256(text) } };
  } catch (error) {
    try { if (published) rmSync(published, { force: true }); }
    finally { staged.discard(); }
    throw error;
  }
}

type State = 'unchanged' | 'changed' | 'running' | 'missing';

/** Whether a recorded session is as the import left it: its files by fingerprint and, for Claude, its transcript. */
function stateOf(ctx: ImportContext, row: Recorded): State {
  const session = ctx.store.sessions.get(row.sessionId);
  if (!session) return 'missing';
  if (ctx.busy(row.sessionId)) return 'running';
  let current: ImportFingerprint;
  try { current = importFingerprint(join(ctx.state, 'sessions', row.sessionId), session); }
  catch { return 'changed'; }
  if (!sameFingerprint(current, row.fingerprint)) return 'changed';
  if (!row.claude) return 'unchanged';
  // A transcript gone is nothing to keep; one Claude wrote to again is the owner's.
  const file = readSmallFile(row.claude.path, maxTranscriptBytes);
  if (file.kind === 'missing') return 'unchanged';
  return file.kind === 'file' && !file.changed && sha256(file.bytes) === row.claude.sha256 ? 'unchanged' : 'changed';
}

async function createSession(req: IncomingMessage, res: ServerResponse, ctx: ImportContext, importId: string, grant: Grant): Promise<void> {
  const input = await readJson(req, maxRequestBytes).catch((error: unknown) => {
    if (error instanceof HttpError) throw error.status === 413 ? refuse(413, 'too-large', '请求体超过 96 MiB。') : invalidRequest(error.message);
    throw error;
  });
  const { harness, sourceKey, transcript, createdAt } = input;
  const title = typeof input.title === 'string' ? input.title.trim() : input.title;
  if (Object.keys(input).some(key => !requestFields.has(key)) || !isHarness(harness) || typeof transcript !== 'string' ||
      typeof sourceKey !== 'string' || !sourceKey || sourceKey.length > 512 || /[\u0000-\u001f\u007f]/.test(sourceKey) ||
      (title !== undefined && !validTitle(title)) ||
      (createdAt !== undefined && !(typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt > 0 && createdAt <= Date.now()))) {
    throw invalidRequest();
  }
  const cwd = targetCwd(grant.workspace, input.cwd);
  if (Buffer.byteLength(transcript) > maxTranscriptBytes) throw tooLarge();
  const reply = await serialized(`${ctx.state}\0${importId}`, async () => {
    const sessions = readRecords(ctx.state, importId);
    const known = sessions.find(row => row.sourceKey === sourceKey);
    const existing = known && ctx.store.sessions.get(known.sessionId);
    if (known && existing) {
      return { ok: true, created: false, sessionId: existing.id, harness: existing.harness, cwd: existing.cwd, messages: known.messages,
        ...(known.claude && { claudeTranscript: known.claude.path }) };
    }
    const options = { ...ctx.initial(harness), ...(title !== undefined && { title }), ...(createdAt !== undefined && { createdAt }) };
    const imported = harness === 'pi' ? importPi(ctx.store, transcript, cwd, options) : await importClaude(ctx.store, transcript, cwd, options);
    const { session, fingerprint, messages, claude } = imported;
    const row: Recorded = { sourceKey, sessionId: session.id, harness, cwd, importedAt: Date.now(), messages, fingerprint, ...(claude && { claude }) };
    try { writeRecords(ctx.state, importId, [...sessions.filter(item => item.sourceKey !== sourceKey), row]); }
    catch {
      // A session the record does not name could never be undone: take it back.
      try { if (claude) rmSync(claude.path, { force: true }); }
      finally { ctx.store.remove(session.id); }
      throw refuse(500, 'import-failed', '无法写入本次导入的会话记录，会话未导入。');
    }
    return { ok: true, created: true, sessionId: session.id, harness, cwd, messages, ...(claude && { claudeTranscript: claude.path }) };
  });
  json(res, 200, reply);
}

async function removeSession(res: ServerResponse, ctx: ImportContext, importId: string, sessionId: string): Promise<void> {
  if (!uuidPattern.test(sessionId)) throw invalidRequest('会话 id 无效。');
  const reply = await serialized(`${ctx.state}\0${importId}`, async () => {
    const sessions = readRecords(ctx.state, importId);
    const row = sessions.find(item => item.sessionId === sessionId);
    if (!row) throw refuse(404, 'not-imported', '这个会话不是本次导入的。');
    const forget = (outcome: 'removed' | 'missing') => {
      writeRecords(ctx.state, importId, sessions.filter(item => item !== row));
      return { ok: true, outcome, sessionId };
    };
    const check = () => {
      const state = stateOf(ctx, row);
      if (state === 'running') throw refuse(409, 'session-running', '会话正在运行，已保留。');
      if (state === 'changed') throw refuse(409, 'session-changed', '会话导入后有改动，已保留。');
      return state;
    };
    if (check() === 'missing') return forget('missing');
    // An idle runtime still open on it stops first; Claude flushes its transcript on the way out.
    try { await ctx.stop(sessionId); }
    catch (error) { throw error instanceof HttpError ? refuse(409, 'session-running', error.message) : error; }
    // No await from here on: nothing starts or changes the session between the checks and the removal.
    if (check() === 'missing') return forget('missing');
    const outcome = ctx.store.removeImported(sessionId, row.fingerprint, id => {
      if (row.claude) {
        try { unlinkSync(row.claude.path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(500, 'import-failed', '无法删除 Claude Code 的会话文件，会话已保留。');
        }
        rmSync(join(dirname(row.claude.path), id), { recursive: true, force: true });
      }
      ctx.drop(id);
    });
    if (outcome === 'changed') throw refuse(409, 'session-changed', '会话导入后有改动，已保留。');
    return forget(outcome);
  });
  json(res, 200, reply);
}

/**
 * The import routes, ahead of the host login (station.ts): POST and GET /api/import-v02/<importId>/sessions, DELETE
 * …/sessions/<sessionId> and DELETE …/token, each with `Authorization: Bearer <the import's token>`. Answers whether
 * the path was one of them.
 */
export async function importV02Sessions(req: IncomingMessage, res: ServerResponse, url: URL, ctx: ImportContext): Promise<boolean> {
  const matched = route.exec(url.pathname);
  if (!matched) return false;
  const [, importId, sessionId, token] = matched;
  const { method } = req;
  const grant = authorize(req, ctx.state, importId, method === 'POST' && !token && sessionId === undefined);
  const allowed = token || sessionId !== undefined ? ['DELETE'] : ['GET', 'POST'];
  if (!allowed.includes(method ?? '')) throw refuse(405, 'method-not-allowed', 'Method not allowed.');
  if (token) {
    revokeImportToken(ctx.state, importId);
    json(res, 200, { ok: true, revoked: true });
  } else if (sessionId !== undefined) await removeSession(res, ctx, importId, sessionId);
  else if (method === 'POST') await createSession(req, res, ctx, importId, grant);
  else {
    const sessions = readRecords(ctx.state, importId).map(row => ({ sourceKey: row.sourceKey, sessionId: row.sessionId,
      harness: row.harness, cwd: row.cwd, importedAt: row.importedAt, state: stateOf(ctx, row) }));
    json(res, 200, { ok: true, importId, workspace: grant.workspace, expiresAt: grant.expiresAt, sessions });
  }
  return true;
}
