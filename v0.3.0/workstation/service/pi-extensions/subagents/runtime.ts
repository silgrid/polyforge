import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  appendEntrySafe, isPathSegment, pathUnder, polyforgeDataRoot, sameProcess, sessionIdOf, utf8Truncate, wakeSession,
} from '../common.ts';
import type { PiApi, PiContext, ToolResult, WakeTarget } from '../common.ts';
import { spawnGuarded } from './guard.ts';
import type { GuardExit, GuardOptions, GuardedChild } from './guard.ts';
import { BUILTIN_PROFILES, DEFAULT_PROFILE } from './profiles.ts';
import type { SubagentProfile } from './profiles.ts';

/**
 * The subagent runner: one child `pi --mode json -p` per Agent call, behind a
 * guard process (./guard.ts). The process model, the JSON event reading and
 * the outcome rules come from Pi's `examples/extensions/subagent/index.ts`
 * (MIT, see ../SOURCE.md); the tool contract is the common subset of pi-web's
 * and Claude's `Agent`.
 *
 * Layout: `<root>/subagents/<piSessionId>/<agentId>/` is the child's
 * `--session-dir` (its session file is the transcript the host shows) and,
 * for a background agent, holds `agent.json`, the record behind its entries.
 */

export const AGENT_TOOL_NAME = 'Agent';
export const SUBAGENT_ENTRY_TYPE = 'polyforge.subagent';
export const SUBAGENT_NOTIFICATION_TYPE = 'polyforge.subagent-notification';
export const SUBAGENT_DETAILS_KIND = 'polyforge-subagent';
/** Background agents one session may run at once (the Pi example's MAX_CONCURRENCY). */
export const MAX_BACKGROUND_AGENTS = 4;
/** The tool list a progress update carries (the host projection keeps 12). */
export const DETAILS_TOOL_LIMIT = 12;
/** A progress update stays under this so the host's 8 KiB tool-result bound keeps its details. */
export const UPDATE_MAX_BYTES = 6 * 1024;
/** The result text the model receives (tool result or notification). */
export const RESULT_MAX_BYTES = 32 * 1024;
/** The result excerpt inside details and entries (the host projection keeps 1024 characters). */
const DETAILS_RESULT_MAX_BYTES = 1024;
const PROMPT_MAX_BYTES = 100 * 1024;
const STDERR_TAIL_BYTES = 4096;
const HEADER_WAIT_MS = 10_000;

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type SubagentToolStatus = 'running' | 'success' | 'error';

export interface SubagentToolCall {
  name: string;
  status: SubagentToolStatus;
  args?: unknown;
}

/** `details` of the Agent tool's updates and results (`details.kind === 'polyforge-subagent'`). */
export interface SubagentDetails {
  kind: typeof SUBAGENT_DETAILS_KIND;
  agentId: string;
  subagentType: string;
  description: string;
  background: boolean;
  status: Exclude<SubagentStatus, 'interrupted'>;
  toolCount: number;
  tools: SubagentToolCall[];
  result?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
  sessionFile?: string;
}

/** A background agent's `agent.json` and `polyforge.subagent` entry. */
export interface SubagentRecord {
  agentId: string;
  sessionId: string;
  toolCallId: string;
  description: string;
  subagentType: string;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  sessionFile: string | null;
  /** The guard process (pid = process group id); the host sends SIGTERM here to stop the agent. */
  childPid: number;
  /** The guard's start time (`/proc/<pid>/stat` field 22), null where /proc is unavailable. */
  childStart: number | null;
  error: string | null;
}

export interface AgentParams {
  description: string;
  prompt: string;
  subagent_type?: string;
  run_in_background?: boolean;
}

export interface Invocation {
  command: string;
  args: string[];
}

/**
 * How to start the same Pi that runs this extension (from the Pi example's
 * getPiInvocation): the script Node is running, the Bun binary itself, or `pi`.
 */
export function piInvocation(argv1: string | undefined = process.argv[1], execPath: string = process.execPath): Invocation {
  const bunVirtual = argv1 !== undefined && (argv1.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(argv1));
  if (argv1 && !bunVirtual && existsSync(argv1)) return { command: execPath, args: [argv1] };
  const name = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (!/^(?:node|bun)(?:\.exe)?$/.test(name)) return { command: execPath, args: [] };
  return { command: 'pi', args: [] };
}

/**
 * The child's arguments: JSON events on stdout, one prompt, a persisted session
 * in its own directory, and nothing the parent loaded — no extension (no
 * nested Agent, no background tasks), skill, prompt template or MCP server.
 */
export function childArgs(input: {
  sessionDir: string; agentId: string; profile: SubagentProfile; model?: string; thinking?: string; prompt: string;
}): string[] {
  return [
    '--mode', 'json', '-p',
    '--session-dir', input.sessionDir, '--session-id', input.agentId,
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-approve', '--offline',
    '--tools', input.profile.tools.join(','),
    ...(input.model ? ['--model', input.model] : []),
    ...(input.thinking ? ['--thinking', input.thinking] : []),
    '--append-system-prompt', input.profile.systemPrompt,
    '--', input.prompt,
  ];
}

const secretKey = /^(env|environment|headers)$|password|passwd|secret|token|api[-_]?key|authorization|credential|cookie/i;

/** A small display copy of tool arguments: short strings, few items, no secrets. */
export function clipArgs(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 160)}…` : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean' || value === null) return value;
  if (depth >= 3 || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 8).map(item => clipArgs(item, depth + 1)).filter(item => item !== undefined);
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 16)) {
    if (secretKey.test(key) || key.length > 64) continue;
    const clipped = clipArgs(item, depth + 1);
    if (clipped !== undefined) result[key] = clipped;
  }
  return result;
}

function messageText(message: Record<string, unknown>): string {
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text')
    .map(part => String((part as { text?: unknown }).text ?? ''))
    .join('\n')
    .trim();
}

interface Run {
  agentId: string;
  sessionId: string;
  toolCallId: string;
  description: string;
  profile: SubagentProfile;
  background: boolean;
  sessionDir: string;
  sessionFile?: string;
  status: Exclude<SubagentStatus, 'interrupted'>;
  startedAt: number;
  endedAt?: number;
  toolCount: number;
  tools: (SubagentToolCall & { id: string })[];
  lastText: string;
  stopReason?: string;
  errorMessage?: string;
  stderr: string;
  stopRequested: boolean;
  child?: GuardedChild;
  header: Promise<void>;
  done: Promise<void>;
  onChange?(): void;
}

export interface SubagentsOptions {
  pi: PiApi;
  /** The Polyforge data root; defaults to `~/.pi/agent/polyforge`. */
  root?: string;
  /** How to start a child Pi; defaults to {@link piInvocation}. */
  invocation?: Invocation;
  env?: NodeJS.ProcessEnv;
  now?(): number;
  graceMs?: number;
  wakePollMs?: number;
  wakeTimeoutMs?: number;
  spawn?(options: GuardOptions): GuardedChild;
}

export interface Subagents {
  /** Runs one Agent call: waits for a foreground agent, returns at once for a background one. */
  execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined, ctx: PiContext): Promise<ToolResult>;
  sessionStart(ctx: PiContext): void;
  sessionShutdown(): Promise<void>;
  /** Resolves once every running agent ended and every wake was sent or dropped (tests). */
  settled(): Promise<void>;
  readonly agentsDir: string;
}

export function parseAgentParams(params: Record<string, unknown>): AgentParams {
  const description = typeof params.description === 'string' ? params.description.trim() : '';
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
  if (!description) throw new Error('Agent: description must be a non-empty string');
  if (!prompt) throw new Error('Agent: prompt must be a non-empty string');
  if (Buffer.byteLength(prompt) > PROMPT_MAX_BYTES) throw new Error(`Agent: prompt exceeds ${PROMPT_MAX_BYTES / 1024} KiB`);
  const type = params.subagent_type;
  if (type !== undefined && (typeof type !== 'string' || !BUILTIN_PROFILES.has(type))) {
    throw new Error(`Agent: unknown subagent_type ${JSON.stringify(type)}; available: ${[...BUILTIN_PROFILES.keys()].join(', ')}`);
  }
  const background = params.run_in_background;
  if (background !== undefined && typeof background !== 'boolean') throw new Error('Agent: run_in_background must be a boolean');
  return { description, prompt, ...(type ? { subagent_type: type } : {}), ...(background !== undefined ? { run_in_background: background } : {}) };
}

export function createSubagents(options: SubagentsOptions): Subagents {
  const { pi } = options;
  const agentsDir = join(options.root ?? polyforgeDataRoot(), 'subagents');
  const now = options.now ?? (() => Date.now());
  const spawnChild = options.spawn ?? spawnGuarded;
  const runs = new Map<string, Run>();
  const target: WakeTarget = { disposed: false };
  const pending = new Set<Promise<unknown>>();
  const track = (promise: Promise<unknown>) => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  };

  function details(run: Run, withResult: boolean): SubagentDetails {
    const failure = run.status === 'failed' || run.status === 'stopped' ? failureText(run) : undefined;
    return {
      kind: SUBAGENT_DETAILS_KIND,
      agentId: run.agentId,
      subagentType: run.profile.name,
      description: run.description,
      background: run.background,
      status: run.status,
      toolCount: run.toolCount,
      tools: run.tools.slice(-DETAILS_TOOL_LIMIT).map(({ name, status, args }) => ({ name, status, ...(args !== undefined ? { args } : {}) })),
      ...(withResult && run.lastText ? { result: utf8Truncate(run.lastText, DETAILS_RESULT_MAX_BYTES) } : {}),
      ...(failure ? { error: utf8Truncate(failure, DETAILS_RESULT_MAX_BYTES) } : {}),
      startedAt: run.startedAt,
      ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
      ...(run.sessionFile ? { sessionFile: run.sessionFile } : {}),
    };
  }

  /** A progress update small enough that the host keeps its details: tool arguments go first, oldest first. */
  function update(run: Run): ToolResult {
    const terminal = run.status !== 'running';
    const line = terminal ? `Agent ${run.status}: ${run.description}` : `Agent running (${run.toolCount} tool calls): ${run.description}`;
    const result: ToolResult = { content: [{ type: 'text', text: utf8Truncate(line, 512) }], details: details(run, terminal) };
    const tools = (result.details as SubagentDetails).tools;
    for (let index = 0; Buffer.byteLength(JSON.stringify(result)) > UPDATE_MAX_BYTES && index < tools.length; index += 1) {
      delete tools[index].args;
    }
    return result;
  }

  function failureText(run: Run): string {
    if (run.status === 'stopped') return run.errorMessage || 'The agent was stopped.';
    return run.errorMessage?.trim() || run.stderr.trim().slice(-1024) || 'The agent failed without output.';
  }

  function record(run: Run): SubagentRecord {
    return {
      agentId: run.agentId, sessionId: run.sessionId, toolCallId: run.toolCallId, description: run.description,
      subagentType: run.profile.name, status: run.status, startedAt: run.startedAt, endedAt: run.endedAt ?? null,
      sessionFile: run.sessionFile ?? null, childPid: run.child?.pid ?? 0, childStart: run.child?.start ?? null,
      error: run.status === 'failed' || run.status === 'stopped' ? utf8Truncate(failureText(run), DETAILS_RESULT_MAX_BYTES) : null,
    };
  }

  function persist(value: SubagentRecord): void {
    const file = join(pathUnder(agentsDir, value.sessionId, value.agentId), 'agent.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(value), 'utf8');
    renameSync(`${file}.tmp`, file);
  }

  function publish(value: SubagentRecord): void {
    try {
      persist(value);
    } catch {
      // The entry still says what happened.
    }
    appendEntrySafe(pi, SUBAGENT_ENTRY_TYPE, value);
  }

  function readEvent(run: Run, line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event.type === 'session') {
      // The session header comes first; Pi names the file `<timestamp>_<id>.jsonl` in the session directory.
      if (typeof event.timestamp === 'string' && event.id === run.agentId) {
        run.sessionFile = join(run.sessionDir, `${event.timestamp.replace(/[:.]/g, '-')}_${run.agentId}.jsonl`);
      }
      return;
    }
    if (event.type === 'tool_execution_start' && typeof event.toolName === 'string') {
      run.toolCount += 1;
      run.tools.push({ id: String(event.toolCallId ?? ''), name: event.toolName.slice(0, 128), status: 'running', args: clipArgs(event.args) });
      if (run.tools.length > DETAILS_TOOL_LIMIT) run.tools.splice(0, run.tools.length - DETAILS_TOOL_LIMIT);
    } else if (event.type === 'tool_execution_end') {
      const tool = run.tools.findLast(item => item.id === String(event.toolCallId ?? ''));
      if (tool) tool.status = event.isError === true ? 'error' : 'success';
    } else if (event.type === 'message_end' && event.message && typeof event.message === 'object') {
      const message = event.message as Record<string, unknown>;
      if (message.role !== 'assistant') return;
      const text = messageText(message);
      if (text) run.lastText = text;
      run.stopReason = typeof message.stopReason === 'string' ? message.stopReason : undefined;
      run.errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage : undefined;
    } else {
      return;
    }
    run.onChange?.();
  }

  function outcome(run: Run, exit: GuardExit): void {
    run.endedAt = now();
    if (run.stopRequested || exit.reason === 'stopped') {
      run.status = 'stopped';
    } else if (exit.error) {
      run.status = 'failed';
      run.errorMessage = `Failed to start the subagent: ${exit.error}`;
    } else if (exit.signal) {
      run.status = 'failed';
      run.errorMessage ||= `The subagent was terminated by signal ${exit.signal}`;
    } else if (exit.code !== 0) {
      run.status = 'failed';
      run.errorMessage ||= `The subagent exited with code ${exit.code}`;
    } else if (run.stopReason === 'aborted') {
      run.status = 'stopped';
    } else if (run.stopReason === 'error') {
      run.status = 'failed';
    } else {
      run.status = 'completed';
    }
  }

  function start(ctx: PiContext, toolCallId: string, params: AgentParams, background: boolean): Run {
    const sessionId = sessionIdOf(ctx);
    const profile = BUILTIN_PROFILES.get(params.subagent_type ?? DEFAULT_PROFILE)!;
    const agentId = randomUUID();
    const sessionDir = pathUnder(agentsDir, sessionId, agentId);
    mkdirSync(sessionDir, { recursive: true });
    const model = ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    let thinking: string | undefined;
    try {
      thinking = pi.getThinkingLevel?.();
    } catch {
      thinking = undefined;
    }
    const invocation = options.invocation ?? piInvocation();
    let headerSeen: () => void = () => {};
    const run: Run = {
      agentId, sessionId, toolCallId, description: params.description, profile, background, sessionDir,
      status: 'running', startedAt: now(), toolCount: 0, tools: [], lastText: '', stderr: '', stopRequested: false,
      header: new Promise<void>(resolve => {
        headerSeen = resolve;
        setTimeout(resolve, HEADER_WAIT_MS).unref();
      }),
      done: Promise.resolve(),
    };
    run.child = spawnChild({
      command: invocation.command,
      args: [...invocation.args, ...childArgs({ sessionDir, agentId, profile, model, thinking, prompt: params.prompt })],
      cwd: ctx.cwd,
      env: options.env ?? process.env,
      graceMs: options.graceMs,
      onLine: line => {
        readEvent(run, line);
        if (run.sessionFile) headerSeen();
      },
      onStderr: chunk => { run.stderr = (run.stderr + chunk).slice(-STDERR_TAIL_BYTES); },
    });
    runs.set(agentId, run);
    run.done = run.child.done.then(exit => {
      outcome(run, exit);
      headerSeen();
      runs.delete(agentId);
      run.onChange?.();
    });
    track(run.done);
    return run;
  }

  function notificationText(run: Run): string {
    const id = run.agentId.slice(0, 8);
    const verb = run.status === 'completed' ? 'completed' : run.status === 'stopped' ? 'was stopped' : 'failed';
    const duration = run.endedAt !== undefined ? `duration ${((run.endedAt - run.startedAt) / 1000).toFixed(1)}s` : '';
    const lines = [
      `Background agent \`${id}\` (${run.profile.name}) ${verb}: ${run.description}`,
      [duration, run.sessionFile ? `transcript: ${run.sessionFile}` : ''].filter(Boolean).join(' · '),
    ];
    if (run.status !== 'completed') lines.push('', `Error: ${failureText(run)}`);
    if (run.lastText) lines.push('', 'Result:', truncateResult(run.lastText, run));
    return lines.join('\n');
  }

  function truncateResult(text: string, run: Run): string {
    const cut = utf8Truncate(text, RESULT_MAX_BYTES);
    if (cut === text) return text;
    return `${cut}\n\n[Result truncated at ${RESULT_MAX_BYTES / 1024} KiB${run.sessionFile ? `; the full transcript is ${run.sessionFile}` : ''}]`;
  }

  async function foreground(run: Run, signal: AbortSignal | undefined, onUpdate: ((partial: ToolResult) => void) | undefined): Promise<ToolResult> {
    run.onChange = () => onUpdate?.(update(run));
    const abort = () => {
      run.stopRequested = true;
      void run.child?.stop();
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    onUpdate?.(update(run));
    try {
      await run.done;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    if (run.status === 'completed') {
      return { content: [{ type: 'text', text: truncateResult(run.lastText || '(no output)', run) }], details: details(run, true) };
    }
    throw new Error(`Agent ${run.status}: ${failureText(run)}`);
  }

  async function backgroundStart(run: Run): Promise<ToolResult> {
    // The running entry names the transcript, which the child announces in its first line.
    await run.header;
    publish(record(run));
    track(run.done.then(() => {
      publish(record(run));
      if (target.disposed) return;
      return wakeSession(pi, target, {
        customType: SUBAGENT_NOTIFICATION_TYPE,
        content: notificationText(run),
        display: true,
        details: { agentId: run.agentId, status: run.status },
      }, { pollMs: options.wakePollMs, timeoutMs: options.wakeTimeoutMs });
    }));
    return {
      content: [{
        type: 'text',
        text: `Started background agent ${run.agentId} (${run.profile.name}): ${run.description}\nThis session will be notified with its result when it finishes; do not wait or poll for it.`,
      }],
      details: details(run, false),
    };
  }

  return {
    agentsDir,

    async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
      if (target.disposed) throw new Error('The session is shutting down; no agent can start.');
      target.ctx = ctx;
      const params = parseAgentParams(rawParams);
      const background = params.run_in_background === true;
      if (background) {
        const sessionId = sessionIdOf(ctx);
        const running = [...runs.values()].filter(run => run.background && run.sessionId === sessionId).length;
        if (running >= MAX_BACKGROUND_AGENTS) {
          throw new Error(`This session already runs ${running} background agents (limit ${MAX_BACKGROUND_AGENTS}); wait for one to finish.`);
        }
      }
      const run = start(ctx, toolCallId, params, background);
      return background ? backgroundStart(run) : foreground(run, signal, onUpdate);
    },

    sessionStart(ctx) {
      target.ctx = ctx;
      target.disposed = false;
      let sessionId: string;
      let ids: string[];
      try {
        sessionId = sessionIdOf(ctx);
        ids = readdirSync(pathUnder(agentsDir, sessionId));
      } catch {
        return;
      }
      for (const id of ids) {
        if (!isPathSegment(id) || runs.has(id)) continue;
        let value: SubagentRecord;
        try {
          value = JSON.parse(readFileSync(join(pathUnder(agentsDir, sessionId, id), 'agent.json'), 'utf8')) as SubagentRecord;
        } catch {
          continue;
        }
        if (value?.agentId !== id || value.sessionId !== sessionId || value.status !== 'running') continue;
        // A guard still alive belongs to another live Pi process on this session: leave it to that process.
        if (sameProcess(value.childPid, value.childStart)) continue;
        publish({ ...value, status: 'interrupted', endedAt: now(), error: 'Interrupted: the Pi process that ran this agent exited.' });
      }
    },

    async sessionShutdown() {
      target.disposed = true;
      const stops: Promise<void>[] = [];
      for (const run of runs.values()) {
        run.stopRequested = true;
        stops.push((run.child?.stop() ?? Promise.resolve()).catch(() => undefined));
      }
      await Promise.all(stops);
    },

    async settled() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}
