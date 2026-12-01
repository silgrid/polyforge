/**
 * What both Polyforge Pi extensions share: the data root, path and pid
 * identity checks, the handshake the host reads, and the completion wake.
 *
 * Node built-ins only. The extensions run inside Pi (loaded with `-e`), and the
 * unit tests import these modules with Node's own TypeScript support, so no
 * module here may import Pi, TypeBox or anything else outside Node.
 *
 * Only extension API that Pi 1.4.0 and 1.7.0 both declare is used (see
 * PROTOCOL.md): `registerTool`, `on('session_start' | 'session_shutdown')`,
 * `sendMessage(…, { deliverAs: 'followUp', triggerTurn })`, `appendEntry`,
 * `getThinkingLevel`, and on the context `cwd`, `mode`, `model`, `isIdle()`,
 * `ui.notify`, `sessionManager.getSessionId()` / `getSessionFile()`.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The host protocol version both extensions speak (PROTOCOL.md). */
export const PROTOCOL_VERSION = 1;
/** The extensions' own version, reported in the handshake. */
export const EXTENSION_VERSION = '1.0.0';

// ---- The slice of Pi's extension API the extensions use ----------------------------------------------------------

export type NotifyLevel = 'info' | 'warning' | 'error';

export interface PiContext {
  cwd: string;
  mode?: string;
  model?: { provider?: string; id?: string } | undefined;
  sessionManager: { getSessionId(): string; getSessionFile(): string | undefined };
  isIdle(): boolean;
  ui: { notify(message: string, type?: NotifyLevel): void };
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

// ---- Data root and paths ---------------------------------------------------------------------------------------------

/**
 * `~/.pi/agent/polyforge`: everything the extensions write lives here. The host
 * removes PI_CODING_AGENT_DIR before it starts Pi, so `~/.pi/agent` is Pi's agent
 * directory too; the root is fixed so the host can bound its reads to it.
 */
export function polyforgeDataRoot(home: string = homedir()): string {
  return join(home, '.pi', 'agent', 'polyforge');
}

/** One plain path segment (a session, task or agent id): nothing that can leave its directory. */
export function isPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== '.' && value !== '..';
}

/** Whether `path` (resolved) lies strictly inside `root`. */
function isWithin(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Joins `parts` below `root`, refusing any part that is not one plain segment. */
export function pathUnder(root: string, ...parts: string[]): string {
  for (const part of parts) {
    if (!isPathSegment(part)) throw new Error(`Invalid path segment: ${JSON.stringify(part)}`);
  }
  const path = join(root, ...parts);
  if (!isWithin(root, path)) throw new Error(`Path escapes the data root: ${path}`);
  return path;
}

// ---- Process identity ------------------------------------------------------------------------------------------------

/**
 * A process's start time (field 22 of `/proc/<pid>/stat`, clock ticks after
 * boot), or null when the process is gone or /proc is unavailable. A pid plus
 * its start time names one process: a recycled pid has a different start time.
 */
export function procStartTime(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // The command name (field 2) may hold spaces and parentheses: count from its closing one.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const start = Number(fields[19]);
  return Number.isSafeInteger(start) && start >= 0 ? start : null;
}

/** True when `pid` still runs and is the process whose start time was recorded. */
export function sameProcess(pid: number | null | undefined, start: number | null | undefined): boolean {
  if (typeof pid !== 'number' || typeof start !== 'number') return false;
  return procStartTime(pid) === start;
}

/** Whether the process group `pgid` still has a member (EPERM still means it exists). */
export function groupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The Node binary that runs a wrapper script: Pi's own runtime when it is Node,
 * else `node` from PATH (a Pi compiled with Bun cannot run `-e <script>` as Node).
 */
export function nodeExecutable(execPath: string = process.execPath): string {
  const name = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return /^node(?:\.exe)?$/.test(name) ? execPath : 'node';
}

// ---- Session ---------------------------------------------------------------------------------------------------------

/** The Pi session id of a context, checked to be one plain path segment. */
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

/**
 * The handshake: one `notify` the host consumes before the session is ready
 * and never forwards. Sent in RPC mode only: in the terminal UI it would just
 * print JSON at the user.
 */
export function sendHandshake(ctx: PiContext, extension: 'bg-tasks' | 'subagents', tools: readonly string[]): void {
  if (ctx.mode !== undefined && ctx.mode !== 'rpc') return;
  try {
    ctx.ui.notify(JSON.stringify({
      polyforgeExtension: extension, protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION, tools: [...tools],
    }), 'info');
  } catch {
    // A context without UI only loses the handshake; the host then treats the extension as unconfirmed.
  }
}

// ---- Completion wake -------------------------------------------------------------------------------------------------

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
 * Wakes the model with one custom message. It waits until the session is idle,
 * so the message starts a run of its own instead of extending the current one;
 * past the deadline it is sent anyway and Pi queues it as a follow-up.
 * `followUp` + `triggerTurn` both start a run when idle and queue when busy.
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

/** appendEntry that never throws: a torn-down session only loses the record. */
export function appendEntrySafe(pi: PiApi, customType: string, data: unknown): boolean {
  try {
    pi.appendEntry(customType, data);
    return true;
  } catch {
    return false;
  }
}

/** Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function utf8Truncate(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let cut = bytes.subarray(0, maxBytes).toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return cut;
}
