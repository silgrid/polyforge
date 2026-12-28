/**
 * What the Polyforge Pi extensions share. Node built-ins only: the extensions run inside Pi (loaded with `-e`) and the
 * unit tests import these modules with Node's own TypeScript support. Only extension API that Pi 1.4.0 and 1.7.0 both
 * declare is used (PROTOCOL.md).
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

/** PROTOCOL.md. */
export const PROTOCOL_VERSION = 2;
/** The registered workspace paths the host hands Pi, as a JSON array, for worktree isolation. */
export const WORKSPACES_ENV = 'PF_STATION_WORKSPACES';
/** The workspace AGENTS.md path a Pi step and its subagents append when the native loader does not already see it. */
export const STEP_WORKSPACE_RULES_ENV = 'PF_STEP_WORKSPACE_RULES';
/** In the order Pi's own loader tries them in one directory. */
export const CONTEXT_CANDIDATES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] as const;

/** As Pi's native context-file loader finds them: the first candidate of each directory, walking up from `cwd`. */
export function piLoadsContextFile(cwd: string, rulesPath: string): boolean {
  const target = resolve(rulesPath);
  let dir = resolve(cwd);
  while (true) {
    let found: string | undefined;
    for (const name of CONTEXT_CANDIDATES) {
      const file = join(dir, name);
      try {
        if (statSync(file).isFile()) { found = resolve(file); break; }
      } catch { /* absent candidate */ }
    }
    if (found === target) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Empty when Pi already loads the file by itself. */
export function workspaceRulesArgs(cwd: string, rulesPath: string | undefined): string[] {
  if (!rulesPath) return [];
  const target = resolve(rulesPath);
  try {
    if (!statSync(target).isFile()) return [];
  } catch { return []; }
  return piLoadsContextFile(cwd, target) ? [] : ['--append-system-prompt', target];
}
export const EXTENSION_VERSION = '2.0.0';

export type NotifyLevel = 'info' | 'warning' | 'error';

export interface PiContext {
  cwd: string;
  mode?: string;
  model?: { provider?: string; id?: string } | undefined;
  sessionManager: { getSessionId(): string };
  isIdle(): boolean;
  ui: {
    notify(message: string, type?: NotifyLevel): void;
    /** A question card; undefined when the user dismisses it or `signal` closes it. */
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  };
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  details?: unknown;
}

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  /** Plain JSON Schema: Pi validates it as it validates a TypeBox schema. */
  parameters: Record<string, unknown>;
  executionMode?: 'sequential' | 'parallel';
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined,
    ctx: PiContext,
  ): Promise<ToolResult>;
}

export interface CustomMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

export interface PiApi {
  registerTool(tool: ToolDefinition): void;
  on(event: 'session_start' | 'session_shutdown', handler: (event: unknown, ctx: PiContext) => unknown): unknown;
  sendMessage(message: CustomMessage, options?: { deliverAs?: 'followUp'; triggerTurn?: boolean }): void;
  appendEntry(customType: string, data?: unknown): void;
  getThinkingLevel?(): string;
}

/** Fixed, so the host can bound its reads to it; the host removes PI_CODING_AGENT_DIR before it starts Pi. */
export function polyforgeDataRoot(home: string = homedir()): string {
  return join(home, '.pi', 'agent', 'polyforge');
}

/** One plain path segment (a session, task or agent id): nothing that can leave its directory. */
export function isPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== '.' && value !== '..';
}

/** Strictly inside: the root itself is not. */
export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export function pathUnder(root: string, ...parts: string[]): string {
  for (const part of parts) {
    if (!isPathSegment(part)) throw new Error(`Invalid path segment: ${JSON.stringify(part)}`);
  }
  const path = join(root, ...parts);
  if (!isWithin(root, path)) throw new Error(`Path escapes the data root: ${path}`);
  return path;
}

/**
 * Fields 3 (state) and 22 (start time, clock ticks after boot) of a `/proc/<pid>/stat` text. A pid plus its start time
 * names one process: a recycled pid has a different start time.
 */
export function parseProcStat(stat: string): { state: string; start: string } | null {
  // The command name (field 2) may hold spaces, newlines and parentheses: count from its closing one.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return /^\d+$/.test(fields[19] ?? '') ? { state: fields[0], start: fields[19] } : null;
}

/** Dates in English and UTC. It throws when no process matches. */
export const macPs = {
  read: (args: readonly string[]): string => execFileSync('/bin/ps', args, {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000, killSignal: 'SIGKILL',
  }),
};

/**
 * A Mac has no /proc: `start` counts seconds since 1970, as in packages/host/src/hostop/platform.ts. Null only when ps
 * names no such process; a ps that fails itself throws.
 */
function macStat(pid: number): { state: string; start: string } | null {
  let row: string;
  try { row = macPs.read(['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)]).trim(); }
  catch (error) {
    if ((error as { status?: number | null }).status === 1) return null;
    throw error;
  }
  if (!row) return null;
  const [, state, started] = /^(\S)\S*\s+(.+)$/.exec(row) ?? [];
  const start = Date.parse(`${started} UTC`) / 1000;
  if (!Number.isSafeInteger(start)) throw new Error(`Cannot read the start time of process ${pid}`);
  return { state, start: String(start) };
}

/** Null when the process is gone or cannot be read. */
export function procStat(pid: number): { state: string; start: string } | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'darwin') return macStat(pid);
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

export function procStartTime(pid: number): number | null {
  const start = Number(procStat(pid)?.start);
  return Number.isSafeInteger(start) ? start : null;
}

export function sameProcess(pid: number | null | undefined, start: number | null | undefined): boolean {
  if (typeof pid !== 'number' || typeof start !== 'number') return false;
  return procStartTime(pid) === start;
}

/**
 * `sameProcess` for a caller about to delete what the process works in: undefined when a Mac's ps did not tell, because
 * it failed now or when the start time was to be recorded.
 */
export function stillRuns(pid: number, start: unknown): boolean | undefined {
  if (process.platform !== 'darwin') return typeof start === 'number' && sameProcess(pid, start);
  try {
    const stat = macStat(pid);
    if (stat === null) return false;
    return typeof start === 'number' ? Number(stat.start) === start : undefined;
  } catch { return undefined; }
}

/** EPERM still means the group exists. */
export function groupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Pi's own runtime when it is Node, else `node` from PATH: a Pi compiled with Bun cannot run `-e <script>` as Node. */
export function nodeExecutable(execPath: string = process.execPath): string {
  const name = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return /^node(?:\.exe)?$/.test(name) ? execPath : 'node';
}

const READY_TIMEOUT_MS = 10_000;

/**
 * Starts `node -e <source>` detached, so it leads its own process group. Its start time is fixed at fork, so it names the
 * process even after it execs. `ready` resolves on `markReady` or after 10 s: a process that never reports in cannot
 * block a stop.
 */
export function spawnGroupLeader(source: string, args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: 'ignore' | 'pipe' }, failure: string) {
  const child = spawn(nodeExecutable(), ['-e', source, '--', ...args],
    { detached: true, cwd: options.cwd, env: options.env, stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'] }) as
    ChildProcess & { stdout: Readable; stderr: Readable };
  const pid = child.pid;
  if (!pid) {
    child.on('error', () => {}); // the spawn error is reported by the throw below
    throw new Error(failure);
  }
  const start = procStartTime(pid);
  let markReady: () => void = () => {};
  const ready = new Promise<void>(resolve => {
    markReady = resolve;
    setTimeout(resolve, READY_TIMEOUT_MS).unref();
  });
  return { child, pid, start, ready, markReady };
}

export function sessionIdOf(ctx: PiContext | undefined): string {
  let id: unknown;
  try {
    id = ctx?.sessionManager.getSessionId();
  } catch {
    id = undefined;
  }
  if (!isPathSegment(id)) throw new Error('No Pi session to attach the work to.');
  return id;
}

/** The host consumes it and never forwards it. In RPC mode only: in the terminal UI it would just print JSON at the user. */
export function sendToHost(ctx: PiContext, value: object): void {
  if (ctx.mode !== undefined && ctx.mode !== 'rpc') return;
  try {
    ctx.ui.notify(JSON.stringify(value), 'info');
  } catch {
    // A context without UI only loses the message; without its handshake the host treats the extension as unconfirmed.
  }
}

/** Sent before the session is ready. */
export function sendHandshake(ctx: PiContext, extension: 'bg-tasks' | 'subagents', tools: readonly string[]): void {
  sendToHost(ctx, { polyforgeExtension: extension, protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION, tools: [...tools] });
}

export const WAKE_IDLE_POLL_MS = 500;
export const WAKE_IDLE_TIMEOUT_MS = 10 * 60_000;

export interface WakeTarget {
  /** The newest context seen (session_start or a tool call); its isIdle() reads the live session. */
  ctx?: PiContext;
  /** Set by session_shutdown: nothing is sent to a session being torn down. */
  disposed: boolean;
}

const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

/**
 * Waits until the session is idle, so the message starts a run of its own instead of extending the current one; past the
 * deadline Pi queues it as a follow-up.
 */
export async function wakeSession(
  pi: PiApi, target: WakeTarget, message: CustomMessage,
  options: { pollMs?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? WAKE_IDLE_TIMEOUT_MS);
  while (!target.disposed && Date.now() < deadline) {
    let idle = true;
    try {
      idle = target.ctx ? target.ctx.isIdle() : true;
    } catch {
      idle = true; // A stale context cannot report; Pi's own queue still orders the message.
    }
    if (idle) break;
    await sleep(options.pollMs ?? WAKE_IDLE_POLL_MS);
  }
  if (target.disposed) return false;
  try {
    pi.sendMessage(message, { deliverAs: 'followUp', triggerTurn: true });
    return true;
  } catch {
    return false;
  }
}

/** Never throws: a torn-down session only loses the record. */
export function appendEntrySafe(pi: PiApi, customType: string, data: unknown): boolean {
  try {
    pi.appendEntry(customType, data);
    return true;
  } catch {
    return false;
  }
}

/** Never splits a character. */
export function utf8Truncate(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let cut = bytes.subarray(0, maxBytes).toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return cut;
}

/** The text of `bytes`, read at byte `start`, without a character that either end cuts. */
export function wholeCharacters(bytes: Buffer, start: number): { text: string; startByte: number; endByte: number } {
  let from = 0;
  let to = bytes.length;
  if (start > 0) while (from < Math.min(to, 3) && (bytes[from] & 0xc0) === 0x80) from++;
  for (let back = 1; back <= Math.min(4, to - from); back++) {
    const byte = bytes[to - back];
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (length > back) to -= back;
    break;
  }
  return { text: bytes.subarray(from, to).toString('utf8'), startByte: start + from, endByte: start + to };
}

/**
 * An unfinished line is kept as a list of pieces, so a long one costs O(length) instead of re-copying the buffer for every
 * chunk. A line longer than `limit` characters, finished or not, sets `tooLong`: `next` returns the lines before it and
 * the caller stops reading. The host's Claude and Pi readers use it too.
 */
export class LineSplitter {
  private pieces: string[] = [];
  private size = 0;
  private readonly limit: number;
  tooLong = false;
  constructor(limit: number) { this.limit = limit; }
  next(chunk: string): string[] {
    const lines: string[] = [];
    if (this.tooLong) return lines;
    let start = 0;
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      if (this.size + end - start > this.limit) { this.tooLong = true; return lines; }
      this.pieces.push(chunk.slice(start, end));
      lines.push(this.pieces.join(''));
      this.pieces = [];
      this.size = 0;
      start = end + 1;
    }
    if (start < chunk.length) {
      this.pieces.push(chunk.slice(start));
      this.size += chunk.length - start;
      if (this.size > this.limit) this.tooLong = true;
    }
    return lines;
  }
  rest(): string {
    const rest = this.pieces.join('');
    this.pieces = [];
    this.size = 0;
    return rest;
  }
}
