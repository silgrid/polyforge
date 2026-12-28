/** Node built-ins and the extension API that Pi 1.4.0 and 1.7.0 both declare only: Pi loads these files itself. */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

export const PROTOCOL_VERSION = 2;
export const WORKSPACES_ENV = 'PF_STATION_WORKSPACES';
export const STEP_WORKSPACE_RULES_ENV = 'PF_STEP_WORKSPACE_RULES';
export const CONTEXT_CANDIDATES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] as const;

export function piLoadsContextFile(cwd: string, rulesPath: string): boolean {
  const target = resolve(rulesPath);
  let dir = resolve(cwd);
  while (true) {
    let found: string | undefined;
    for (const name of CONTEXT_CANDIDATES) {
      const file = join(dir, name);
      try {
        if (statSync(file).isFile()) { found = resolve(file); break; }
      } catch {}
    }
    if (found === target) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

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

export function polyforgeDataRoot(home: string = homedir()): string {
  return join(home, '.pi', 'agent', 'polyforge');
}

export function isPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== '.' && value !== '..';
}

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

export function parseProcStat(stat: string): { state: string; start: string } | null {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return /^\d+$/.test(fields[19] ?? '') ? { state: fields[0], start: fields[19] } : null;
}

export const macPs = {
  read: (args: readonly string[]): string => execFileSync('/bin/ps', args, {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000, killSignal: 'SIGKILL',
  }),
};

/** A Mac has no /proc: there `start` counts seconds since 1970, as in packages/host/src/hostop/platform.ts. */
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

export function stillRuns(pid: number, start: unknown): boolean | undefined {
  if (process.platform !== 'darwin') return typeof start === 'number' && sameProcess(pid, start);
  try {
    const stat = macStat(pid);
    if (stat === null) return false;
    return typeof start === 'number' ? Number(stat.start) === start : undefined;
  } catch { return undefined; }
}

export function groupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A Pi compiled with Bun cannot run `-e <script>` as Node. */
export function nodeExecutable(execPath: string = process.execPath): string {
  const name = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return /^node(?:\.exe)?$/.test(name) ? execPath : 'node';
}

const READY_TIMEOUT_MS = 10_000;

export function spawnGroupLeader(source: string, args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: 'ignore' | 'pipe' }, failure: string) {
  const child = spawn(nodeExecutable(), ['-e', source, '--', ...args],
    { detached: true, cwd: options.cwd, env: options.env, stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'] }) as
    ChildProcess & { stdout: Readable; stderr: Readable };
  const pid = child.pid;
  if (!pid) {
    child.on('error', () => {});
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

/** In RPC mode only: in the terminal UI it would print JSON at the user. */
export function sendToHost(ctx: PiContext, value: object): void {
  if (ctx.mode !== undefined && ctx.mode !== 'rpc') return;
  try {
    ctx.ui.notify(JSON.stringify(value), 'info');
  } catch {}
}

export function sendHandshake(ctx: PiContext, extension: 'bg-tasks' | 'subagents', tools: readonly string[]): void {
  sendToHost(ctx, { polyforgeExtension: extension, protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION, tools: [...tools] });
}

export const WAKE_IDLE_POLL_MS = 500;
export const WAKE_IDLE_TIMEOUT_MS = 10 * 60_000;

export interface WakeTarget {
  ctx?: PiContext;
  disposed: boolean;
}

const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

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
      idle = true;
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

export function appendEntrySafe(pi: PiApi, customType: string, data: unknown): boolean {
  try {
    pi.appendEntry(customType, data);
    return true;
  } catch {
    return false;
  }
}

export function utf8Truncate(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let cut = bytes.subarray(0, maxBytes).toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return cut;
}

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
