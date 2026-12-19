import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendEntrySafe, isPathSegment, pathUnder, polyforgeDataRoot, sameProcess, sessionIdOf, STEP_WORKSPACE_RULES_ENV, utf8Truncate,
  wakeSession, workspaceRulesArgs,
} from '../common.ts';
import type { PiApi, PiContext, ToolResult, WakeTarget } from '../common.ts';
import { GUARD_LINE_LIMIT, spawnGuarded } from './guard.ts';
import type { GuardExit, GuardOptions, GuardedChild } from './guard.ts';
import { BUILTIN_PROFILES, DEFAULT_PROFILE, loadProfiles, profileProblem } from './profiles.ts';
import type { SubagentProfile } from './profiles.ts';
import { MISSING_MODEL, pickModel } from './model-choice.ts';
import type { ModelRegistryLike } from './model-choice.ts';
import { SteerRefused, createRpcChild } from './rpc-child.ts';
import type { RpcChild, RpcPhase } from './rpc-child.ts';
import { STEER_ENTRY_TYPE, STEER_NOTE_BYTES, SteerError, openInbox, steerLines, steerText } from './steer.ts';
import type { Inbox, InboxAnswer, SteerNote } from './steer.ts';
import { DEFAULT_SUBAGENT_SETTINGS, readSubagentSettings } from './settings.ts';
import type { SubagentModel } from './settings.ts';
import { effectiveStatus, lookupAgent, summarizeTranscript } from './records.ts';
import { resolveResume } from './resume.ts';
import { parseResultParams, resultOutput } from './result.ts';
import type { ResultSnapshot } from './result.ts';
import {
  createWorktree, discardWorktree, finishWorktree, isolationNote, readWorktreeRecord, registeredWorkspaces, worktreeText,
} from './worktree.ts';
import type { WorktreeRecord } from './worktree.ts';
import { inputLimits, loadInputFiles, parseInputFiles, withInputFiles } from './input.ts';
import { POLICY_ENV, parsePolicy } from '../policy/policy.ts';

/**
 * The subagent runner: one child `pi --mode rpc` per Agent call, behind a
 * guard process (./guard.ts), driven over its stdin (./rpc-child.ts) so it can
 * be steered (./steer.ts) and aborted. The process model, the event reading and
 * the outcome rules come from Pi's `examples/extensions/subagent/index.ts`
 * (MIT, see ../SOURCE.md); the tool contract is the common subset of pi-web's
 * and Claude's `Agent`.
 *
 * Layout: `<root>/subagents/<piSessionId>/<agentId>/` is the child's
 * `--session-dir` (its session file is the transcript the host shows) and
 * holds `agent.json`, the record behind its entries, and `inbox/`, the host's
 * steer requests.
 */

export const AGENT_TOOL_NAME = 'Agent';
export const SUBAGENT_ENTRY_TYPE = 'polyforge.subagent';
export const SUBAGENT_NOTIFICATION_TYPE = 'polyforge.subagent-notification';
export const SUBAGENT_DETAILS_KIND = 'polyforge-subagent';
/** The tool list a progress update carries (the host projection keeps 12). */
export const DETAILS_TOOL_LIMIT = 12;
/** A progress update stays under this so the host's 8 KiB tool-result bound keeps its details. */
export const UPDATE_MAX_BYTES = 6 * 1024;
/** The result text the model receives (tool result or notification). */
export const RESULT_MAX_BYTES = 32 * 1024;
/** The result excerpt inside details and entries (the host projection keeps 1024 characters). */
const DETAILS_RESULT_MAX_BYTES = 1024;
const PROMPT_MAX_BYTES = 100 * 1024;
/** Ended runs get_subagent_result answers from memory; older ones are read back from disk. */
const KNOWN_RUNS = 64;

/** Waits for `done`, at most `ms`, or until `signal` aborts. */
async function waitFor(done: Promise<void>, ms: number, signal: AbortSignal | undefined): Promise<'done' | 'timeout' | 'aborted'> {
  if (signal?.aborted) return 'aborted';
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      done.then(() => 'done' as const),
      new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms); }),
      new Promise<'aborted'>(resolve => {
        onAbort = () => resolve('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
const STDERR_TAIL_BYTES = 4096;
const HEADER_WAIT_MS = 10_000;
/** The steers a run keeps for its notification (each ≤ 1 KiB). */
const MAX_STEER_NOTES = 200;
/** How long a stop waits for the child to exit after its stdin closed, before the guard's SIGTERM. */
const STOP_EXIT_WAIT_MS = 2_000;
/** session_shutdown: the host SIGKILLs Pi 3 s after closing its stdin, so the children get a short abort. */
const SHUTDOWN_ABORT_MS = 300;
const SHUTDOWN_EXIT_MS = 700;
const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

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
  /** SA3: why the chosen subagent model is not used (the parent's runs instead). */
  modelFallback?: string;
  /** SA4: the git worktree an isolated agent runs in, and how its run left it (worktree.ts). */
  worktree?: WorktreeRecord;
}

/** An agent's `agent.json` and `polyforge.subagent` entry (foreground and background). */
export interface SubagentRecord {
  agentId: string;
  sessionId: string;
  toolCallId: string;
  description: string;
  subagentType: string;
  /** Absent in version 1 records, which were all background agents. */
  background: boolean;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  sessionFile: string | null;
  /** The guard process (pid = process group id); the host sends SIGTERM here to stop the agent. */
  childPid: number;
  /** The guard's start time (`/proc/<pid>/stat` field 22), null where /proc is unavailable. */
  childStart: number | null;
  error: string | null;
  /** SA4: an isolated agent's worktree (a resume continues in it). */
  worktree?: WorktreeRecord;
}

export interface AgentParams {
  description: string;
  prompt: string;
  subagent_type?: string;
  run_in_background?: boolean;
  /** The id of an ended agent of this session to continue (./resume.ts). */
  resume?: string;
  /** Set by execute, never by the model: the child's model from the owner's setting (the host default chain); absent: the parent's. */
  childModel?: SubagentModel;
  /** Set by execute (SA3): the resolved profile (built-in or custom type), the thinking level for the parent's model, and why the chosen model is not used. */
  profile?: SubagentProfile;
  childThinking?: string;
  modelNote?: string;
  /** SA4: `worktree` runs in a new git worktree (worktree.ts); `none` opts out of a type's default isolation. */
  isolation?: 'worktree' | 'none';
  /** SA4: files of the parent's cwd put in front of the prompt (input.ts). */
  input_files?: string[];
  /** Set by execute (SA4): the worktree the child runs in, and its first prompt when it differs from `prompt`. */
  worktree?: WorktreeRecord;
  childPrompt?: string;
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

/** The session access policy extension a child of a session under a policy loads too (PROTOCOL.md §12.5). */
export const POLICY_EXTENSION_PATH = fileURLToPath(new URL('../policy/index.ts', import.meta.url));

/**
 * The child's arguments: RPC on stdin/stdout (the prompt goes as a command), a
 * persisted session in its own directory, and nothing the parent loaded — no
 * extension (no nested Agent, steer_subagent or get_subagent_result, no
 * background tasks), skill, prompt template or MCP server — but the parent's
 * access policy extension when the session runs under one (`policy`).
 */
export function childArgs(input: {
  sessionDir: string; agentId: string; profile: SubagentProfile; model?: string; thinking?: string; policy?: string;
  workspaceRules?: readonly string[];
}): string[] {
  return [
    '--mode', 'rpc',
    '--session-dir', input.sessionDir, '--session-id', input.agentId,
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-approve', '--offline',
    ...(input.policy ? ['-e', input.policy] : []),
    '--tools', input.profile.tools.join(','),
    ...(input.model ? ['--model', input.model] : []),
    ...(input.thinking ? ['--thinking', input.thinking] : []),
    '--append-system-prompt', input.profile.systemPrompt,
    ...(input.workspaceRules ?? []),
  ];
}

/** Set in a child's environment; an extension Pi loads where it is set registers nothing (index.ts). */
export const SUBAGENT_ENV = 'POLYFORGE_SUBAGENT';

/**
 * The child's environment: the parent's plus {@link SUBAGENT_ENV}. Its bash inherits it, so a `pi -e …/subagents`
 * the subagent runs itself cannot start agents either. The parent's access policy (PF_PI_POLICY) and nonce come
 * along; a child in its own worktree (`worktreeCwd`) may write there instead of the parent's directory (files
 * workspace; read-only stays read-only). A policy that does not read is passed as it is: the child then fails to load
 * it and does not start.
 */
export function childEnv(env: NodeJS.ProcessEnv, worktreeCwd?: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, [SUBAGENT_ENV]: '1' };
  const text = env[POLICY_ENV];
  if (text && worktreeCwd) {
    let policy: ReturnType<typeof parsePolicy> | undefined;
    try { policy = parsePolicy(text); } catch { /* the child refuses it */ }
    if (policy?.writeRoots?.length) out[POLICY_ENV] = JSON.stringify({ ...policy, writeRoots: [worktreeCwd] });
  }
  return out;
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
  rpc?: RpcChild;
  inbox?: Inbox;
  /** The RPC child's phase; `ended` once it exited. */
  phase: RpcPhase;
  /** Every steer this run received (model and user), oldest first. */
  steers: SteerNote[];
  header: Promise<void>;
  /** The running entry is written (or skipped: the run ended first). */
  published: Promise<void>;
  done: Promise<void>;
  onChange?(): void;
  /** SA3: why the chosen subagent model is not used (the parent's model runs instead). */
  modelNote?: string;
  /** SA4: the worktree an isolated agent runs in. */
  worktree?: WorktreeRecord;
  // SA2 fields
  /** The model received this run's final result through get_subagent_result: its completion notification is dropped. */
  consumed?: boolean;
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
  /** How long a stop waits for the child to settle after `abort` before closing its stdin. */
  abortWaitMs?: number;
  inboxScanMs?: number;
  spawn?(options: GuardOptions): GuardedChild;
  /** SA4: a single workspace root for tests; defaults to {@link registeredWorkspaces} of `env`. */
  workspaceRoot?: string;
}

export interface SteerInput {
  sessionId: string;
  agentId: string;
  message: unknown;
  by: 'model' | 'user';
}

export interface Subagents {
  /** Runs one Agent call: waits for a foreground agent, returns at once for a background one. */
  execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined, ctx: PiContext): Promise<ToolResult>;
  sessionStart(ctx: PiContext): void;
  sessionShutdown(): Promise<void>;
  /**
   * Queues a steer for a running agent of session `sessionId`: delivered after its current step, before its next
   * model call. Throws a SteerError: `invalid` message, `unknown` agent, `ended` run, `not-steerable` (run by another
   * Pi process).
   */
  steer(input: SteerInput): Promise<{ disposition: 'queued' }>;
  /** get_subagent_result: an agent's status and result, waiting for its end when asked (./result.ts). */
  result(params: Record<string, unknown>, signal: AbortSignal | undefined, ctx: PiContext): Promise<ToolResult>;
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
  // Custom types are checked against the agents directory by execute (profiles.ts).
  if (type !== undefined && (typeof type !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(type))) {
    throw new Error(`Agent: unknown subagent_type ${JSON.stringify(type)}; available: ${[...BUILTIN_PROFILES.keys()].join(', ')} and the custom types listed in this tool's description`);
  }
  const background = params.run_in_background;
  if (background !== undefined && typeof background !== 'boolean') throw new Error('Agent: run_in_background must be a boolean');
  const resume = typeof params.resume === 'string' ? params.resume.trim() : params.resume;
  if (resume !== undefined && (typeof resume !== 'string' || !isPathSegment(resume))) {
    throw new Error('Agent: resume must be the id of an agent this session started');
  }
  // SA4: isolation and input_files (a resume continues in the agent's own worktree and takes no new files).
  const isolation = params.isolation;
  if (isolation !== undefined && isolation !== 'worktree' && isolation !== 'none') throw new Error('Agent: isolation must be "worktree" or "none" (or omitted)');
  const inputFiles = parseInputFiles(params.input_files);
  if (resume !== undefined && (isolation !== undefined || inputFiles)) {
    throw new Error(`Agent: resume continues in the agent's own worktree (if it had one) with its history; omit ${isolation !== undefined ? 'isolation' : 'input_files'} (name the files in the prompt instead).`);
  }
  return { description, prompt, ...(type ? { subagent_type: type } : {}), ...(background !== undefined ? { run_in_background: background } : {}),
    ...(resume !== undefined ? { resume } : {}), ...(isolation ? { isolation } : {}), ...(inputFiles ? { input_files: inputFiles } : {}) };
}

export function createSubagents(options: SubagentsOptions): Subagents {
  const { pi } = options;
  const env = options.env ?? process.env;
  const step = env.PF_STEP !== undefined;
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
      ...(run.modelNote ? { modelFallback: run.modelNote } : {}),
      ...(run.worktree ? { worktree: run.worktree } : {}),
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
      subagentType: run.profile.name, background: run.background, status: run.status, startedAt: run.startedAt, endedAt: run.endedAt ?? null,
      sessionFile: run.sessionFile ?? null, childPid: run.child?.pid ?? 0, childStart: run.child?.start ?? null,
      error: run.status === 'failed' || run.status === 'stopped' ? utf8Truncate(failureText(run), DETAILS_RESULT_MAX_BYTES) : null,
      ...(run.worktree ? { worktree: run.worktree } : {}),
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

  function readEvent(run: Run, event: Record<string, unknown>): void {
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
    } else if (exit.reason === 'line-limit') {
      run.status = 'failed';
      run.errorMessage = `The subagent wrote an output line longer than ${GUARD_LINE_LIMIT / (1024 * 1024)} MiB and was stopped.`;
    } else if (exit.error) {
      run.status = 'failed';
      run.errorMessage = `Failed to start the subagent: ${exit.error}`;
    } else if (exit.signal) {
      run.status = 'failed';
      run.errorMessage ||= `The subagent was terminated by signal ${exit.signal}`;
    } else if (exit.code !== 0) {
      run.status = 'failed';
      run.errorMessage ||= `The subagent exited with code ${exit.code}`;
    } else if (run.phase !== 'finishing') {
      // Exited on its own before it settled: it never finished its work.
      run.status = 'failed';
      run.errorMessage ||= 'The subagent exited before it finished.';
    } else if (run.stopReason === 'aborted') {
      run.status = 'stopped';
    } else if (run.stopReason === 'error') {
      run.status = 'failed';
    } else {
      run.status = 'completed';
    }
  }

  function start(ctx: PiContext, toolCallId: string, params: AgentParams, background: boolean, reuse?: { agentId: string }): Run {
    const sessionId = sessionIdOf(ctx);
    const profile = params.profile ?? BUILTIN_PROFILES.get(params.subagent_type ?? DEFAULT_PROFILE)!;
    const agentId = reuse?.agentId ?? randomUUID();
    const sessionDir = pathUnder(agentsDir, sessionId, agentId);
    mkdirSync(sessionDir, { recursive: true });
    const parentModel = ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    const parentThinking = () => {
      try {
        return pi.getThinkingLevel?.();
      } catch {
        return undefined;
      }
    };
    const invocation = options.invocation ?? piInvocation();
    let headerSeen: () => void = () => {};
    const run: Run = {
      agentId, sessionId, toolCallId, description: params.description, profile, background, sessionDir,
      status: 'running', startedAt: now(), toolCount: 0, tools: [], lastText: '', stderr: '', stopRequested: false,
      phase: 'starting', steers: [], ...(params.modelNote ? { modelNote: params.modelNote } : {}),
      ...(params.worktree ? { worktree: params.worktree } : {}),
      header: new Promise<void>(resolve => {
        headerSeen = resolve;
        setTimeout(resolve, HEADER_WAIT_MS).unref();
      }),
      published: Promise.resolve(),
      done: Promise.resolve(),
    };
    /** Starts the child Pi: on `childModel` (SA2: the owner's default chain; SA3: a type's model), else the parent's current one. */
    const launch = (childModel: SubagentModel | undefined): GuardedChild => {
      const model = childModel?.model ?? parentModel;
      const thinking = childModel ? childModel.thinking : params.childThinking ?? parentThinking();
      const childCwd = params.worktree?.cwd ?? ctx.cwd;
      const workspaceRules = workspaceRulesArgs(childCwd, env[STEP_WORKSPACE_RULES_ENV]);
      const child = spawnChild({
        command: invocation.command,
        args: [...invocation.args, ...childArgs({ sessionDir, agentId, profile, model, thinking, workspaceRules,
          ...(env[POLICY_ENV] || env.PF_STEP_ACCESS ? { policy: POLICY_EXTENSION_PATH } : {}) })],
        cwd: childCwd,
        env: childEnv(env, params.worktree?.cwd),
        graceMs: options.graceMs,
        onLine: line => run.rpc?.line(line),
        onStderr: chunk => { run.stderr = (run.stderr + chunk).slice(-STDERR_TAIL_BYTES); },
      });
      run.child = child;
      run.rpc = createRpcChild({
        stdin: child.stdin,
        prompt: params.childPrompt ?? params.prompt,
        abortWaitMs: options.abortWaitMs,
        onEvent: event => readEvent(run, event),
        onSessionFile: path => {
          // Pi names it `<timestamp>_<id>.jsonl` in the session directory; nothing else is trusted.
          if (path.startsWith(`${sessionDir}/`) && path.endsWith(`_${agentId}.jsonl`)) run.sessionFile = path;
          headerSeen();
        },
        onFailure: message => { run.errorMessage = message; },
        onPhase: phase => { run.phase = phase; },
      });
      return child;
    };
    const child = launch(params.childModel);
    try {
      run.inbox = openInbox(sessionDir, message => inboxSteer(run, message), options.inboxScanMs);
    } catch {
      run.inbox = undefined; // Steering from the page is unavailable; the model's steer_subagent still works.
    }
    runs.set(agentId, run);
    // The running entry names the transcript, which `get_state` reports first thing.
    run.published = run.header.then(() => {
      if (run.status === 'running') publish(record(run));
    });
    run.done = child.done.then(async first => {
      let exit = first;
      // SA3: Pi exits at startup when the chosen model is gone (removed since the host resolved it, the registry of this
      // Pi was stale): the same agent starts again on the parent's model, and the result says so.
      const missing = params.childModel && !run.stopRequested && exit.code !== 0 && !exit.signal && exit.reason === null &&
        run.toolCount === 0 && !run.sessionFile && MISSING_MODEL.exec(run.stderr);
      if (missing) {
        run.modelNote = `The subagent model ${params.childModel!.model} is not available in Pi (${missing[0]}); this agent runs on the parent session's model${parentModel ? ` (${parentModel})` : ''} instead.`;
        run.rpc?.exited();
        run.stderr = '';
        run.errorMessage = undefined;
        run.phase = 'starting';
        exit = await launch(undefined).done;
      }
      outcome(run, exit);
      run.rpc?.exited();
      run.inbox?.close();
      headerSeen();
      // SA4: a worktree without changes goes now, one with changes is kept (worktree.ts).
      if (run.worktree) run.worktree = { ...run.worktree, ...await finishWorktree(run.worktree) };
      runs.delete(agentId);
      await run.published;
      publish(record(run));
      run.onChange?.();
    });
    track(run.done);
    return run;
  }

  /** A steer request from the host's inbox (a steer typed in the page): the answer the host shows. */
  async function inboxSteer(run: Run, message: unknown): Promise<InboxAnswer> {
    try {
      return await steer({ sessionId: run.sessionId, agentId: run.agentId, message, by: 'user' });
    } catch (error) {
      return error instanceof SteerError ? { error: error.code, message: error.message }
        : { error: 'ended', message: error instanceof Error ? error.message : String(error) };
    }
  }

  function endedText(agentId: string, status: string): string {
    return `Agent ${agentId} has already finished (${status}); a steer can only reach an agent while it runs. Start a new Agent (or resume this one) to continue the work.`;
  }

  async function steer(input: SteerInput): Promise<{ disposition: 'queued' }> {
    const text = steerText(input.message);
    if (!isPathSegment(input.agentId)) throw new SteerError('unknown', `steer_subagent: unknown agent_id ${JSON.stringify(input.agentId)}.`);
    const run = runs.get(input.agentId);
    if (!run || run.sessionId !== input.sessionId) {
      let value: Partial<SubagentRecord> | undefined;
      try {
        value = JSON.parse(readFileSync(join(pathUnder(agentsDir, input.sessionId, input.agentId), 'agent.json'), 'utf8')) as SubagentRecord;
      } catch {
        value = undefined;
      }
      if (value?.agentId !== input.agentId) {
        throw new SteerError('unknown', `steer_subagent: no agent ${input.agentId} was started in this session.`);
      }
      if (value.status === 'running' && sameProcess(value.childPid, value.childStart)) {
        throw new SteerError('not-steerable', `Agent ${input.agentId} is run by another Pi process on this session and cannot be steered from here.`);
      }
      throw new SteerError('ended', endedText(input.agentId, value.status === 'running' ? 'interrupted' : String(value.status)));
    }
    if (!run.rpc || run.stopRequested || run.phase === 'finishing' || run.phase === 'ended') {
      throw new SteerError('ended', endedText(run.agentId, run.stopRequested ? 'stopping' : 'finishing'));
    }
    try {
      await run.rpc.steer(text);
    } catch (error) {
      if (error instanceof SteerRefused) throw new SteerError('ended', endedText(run.agentId, 'finishing'));
      throw error;
    }
    const note: SteerNote = { by: input.by, text: utf8Truncate(text, STEER_NOTE_BYTES), at: now(), disposition: 'queued' };
    run.steers.push(note);
    if (run.steers.length > MAX_STEER_NOTES) run.steers.splice(0, run.steers.length - MAX_STEER_NOTES);
    appendEntrySafe(pi, STEER_ENTRY_TYPE, { agentId: run.agentId, sessionId: run.sessionId, ...note });
    return { disposition: 'queued' };
  }

  /** Stops a run: `abort` and stdin EOF first, then the guard's SIGTERM and SIGKILL if the child does not exit. */
  async function stopRun(run: Run, abortWaitMs?: number, exitWaitMs = STOP_EXIT_WAIT_MS): Promise<void> {
    run.stopRequested = true;
    const child = run.child;
    if (!child) return;
    let exited = false;
    void run.done.then(() => { exited = true; });
    await run.rpc?.abort(abortWaitMs);
    const deadline = Date.now() + exitWaitMs;
    while (!exited && Date.now() < deadline) await sleep(20);
    if (!exited) await child.stop();
  }

  function notificationText(run: Run): string {
    const id = run.agentId;
    const verb = run.status === 'completed' ? 'completed' : run.status === 'stopped' ? 'was stopped' : 'failed';
    const duration = run.endedAt !== undefined ? `duration ${((run.endedAt - run.startedAt) / 1000).toFixed(1)}s` : '';
    const lines = [
      `Background agent \`${id}\` (${run.profile.name}) ${verb}: ${run.description}`,
      [duration, run.sessionFile ? `transcript: ${run.sessionFile}` : ''].filter(Boolean).join(' · '),
    ];
    if (run.modelNote) lines.push(run.modelNote);
    if (run.status !== 'completed') lines.push('', `Error: ${failureText(run)}`);
    if (run.lastText) lines.push('', 'Result:', truncateResult(run.lastText, run));
    if (run.worktree) lines.push('', worktreeText(run.worktree));
    // Steers typed in the page were not told to this session when they were sent: its result may follow them.
    lines.push(...steerLines(run.steers));
    return lines.join('\n');
  }

  function truncateResult(text: string, run: Run): string {
    const cut = utf8Truncate(text, RESULT_MAX_BYTES);
    if (cut === text) return text;
    return `${cut}\n\n[Result truncated at ${RESULT_MAX_BYTES / 1024} KiB${run.sessionFile ? `; the full transcript is ${run.sessionFile}` : ''}]`;
  }

  async function foreground(run: Run, signal: AbortSignal | undefined, onUpdate: ((partial: ToolResult) => void) | undefined): Promise<ToolResult> {
    run.onChange = () => onUpdate?.(update(run));
    const abort = () => { void stopRun(run); };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    onUpdate?.(update(run));
    try {
      await run.done;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    const steered = steerLines(run.steers).join('\n');
    const note = run.modelNote ? `\n\n[${run.modelNote}]` : '';
    const isolated = run.worktree ? `\n\n${worktreeText(run.worktree)}` : '';
    if (run.status === 'completed') {
      return { content: [{ type: 'text', text: truncateResult(run.lastText || '(no output)', run) + steered + note + isolated }], details: details(run, true) };
    }
    throw new Error(`Agent ${run.status}: ${failureText(run)}${steered}${note}${isolated}`);
  }

  async function backgroundStart(run: Run): Promise<ToolResult> {
    // The running entry (written by start once the transcript is known) goes out before the tool returns.
    await run.published;
    track(run.done.then(() => {
      if (target.disposed || run.consumed) return;
      return wakeSession(pi, wakeTargetFor(run), {
        customType: SUBAGENT_NOTIFICATION_TYPE,
        content: notificationText(run),
        display: true,
        details: { agentId: run.agentId, status: run.status },
      }, { pollMs: options.wakePollMs, timeoutMs: options.wakeTimeoutMs });
    }));
    return {
      content: [{
        type: 'text',
        text: `Started background agent ${run.agentId} (${run.profile.name}): ${run.description}\nThis session will be notified with its result when it finishes; do not wait or poll for it.${run.modelNote ? `\n${run.modelNote}` : ''}${run.worktree ? `\n${worktreeText(run.worktree)}` : ''}`,
      }],
      details: details(run, false),
    };
  }

  // ---- SA4: worktree isolation and input_files (worktree.ts, input.ts) ----

  /**
   * The prompt with the call's input_files in front, read now from the parent's cwd (sync), and a resumed agent's
   * worktree, which must still be there.
   */
  function childInput(params: AgentParams, ctx: PiContext, previous: SubagentRecord | undefined): Pick<AgentParams, 'worktree' | 'childPrompt'> {
    const files = params.input_files ? loadInputFiles(ctx.cwd, params.input_files, inputLimits(ctx.model as { contextWindow?: unknown } | undefined)) : [];
    const recorded = readWorktreeRecord(previous?.worktree);
    if (recorded && !existsSync(recorded.cwd)) {
      throw new Error(`Agent resume: its worktree ${recorded.path} (branch ${recorded.branch}) was removed; start a new agent (with isolation if needed) and tell it what the earlier one did.`);
    }
    return {
      ...(recorded ? { worktree: { repo: recorded.repo, path: recorded.path, branch: recorded.branch, base: recorded.base, cwd: recorded.cwd, state: 'active' as const } } : {}),
      ...(files.length ? { childPrompt: withInputFiles(params.prompt, files) } : {}),
    };
  }

  /** A new worktree for agent `agentId` (awaits git); its note goes in front of the child's first prompt. */
  async function isolate(agentId: string, params: AgentParams, ctx: PiContext, input: Pick<AgentParams, 'childPrompt'>): Promise<Pick<AgentParams, 'worktree' | 'childPrompt'>> {
    const workspaces = options.workspaceRoot === undefined ? registeredWorkspaces(options.env ?? process.env) : [options.workspaceRoot];
    const info = await createWorktree({ cwd: ctx.cwd, agentId, workspaces });
    return { worktree: { ...info, state: 'active' }, childPrompt: `${isolationNote(info, ctx.cwd)}\n\n${input.childPrompt ?? params.prompt}` };
  }

  // ---- SA2: get_subagent_result and resume ----

  /** The runs this process started, ended ones too (the newest KNOWN_RUNS), for get_subagent_result. */
  const known = new Map<string, Run>();
  function remember(run: Run): void {
    known.delete(run.agentId);
    known.set(run.agentId, run);
    for (const [id, old] of known) {
      if (known.size <= KNOWN_RUNS) break;
      if (old.status !== 'running') known.delete(id);
    }
  }

  /** The session's wake target, closed once the model took this run's result with get_subagent_result. */
  function wakeTargetFor(run: Run): WakeTarget {
    return {
      get ctx() { return target.ctx; },
      get disposed() { return target.disposed || run.consumed === true; },
    };
  }

  function liveSnapshot(run: Run): ResultSnapshot {
    return {
      agentId: run.agentId, subagentType: run.profile.name, description: run.description, background: run.background,
      status: run.status, startedAt: run.startedAt, endedAt: run.endedAt, toolCount: run.toolCount,
      tools: run.tools.map(({ name, status }) => ({ name, status })), lastText: run.lastText,
      error: run.status === 'failed' || run.status === 'stopped' ? utf8Truncate(failureText(run), DETAILS_RESULT_MAX_BYTES) : undefined,
      sessionFile: run.sessionFile, live: true,
    };
  }

  return {
    agentsDir,

    async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
      if (target.disposed) throw new Error('The session is shutting down; no agent can start.');
      target.ctx = ctx;
      const params = parseAgentParams(rawParams);
      const background = params.run_in_background === true;
      const sessionId = sessionIdOf(ctx);
      // From here to start() nothing awaits: parallel Agent calls cannot both pass the limit.
      // SA3: the built-ins and the custom types of <data root>/agents/, read on each call (profiles.ts).
      const catalog = loadProfiles(dirname(agentsDir), step);
      const resumed = params.resume === undefined ? undefined : resolveResume({
        agentsDir, sessionId, agentId: params.resume, subagentType: params.subagent_type,
        running: id => runs.has(id), profiles: catalog.profiles,
      });
      const typeName = resumed?.subagentType ?? params.subagent_type ?? DEFAULT_PROFILE;
      const problem = profileProblem(catalog, typeName);
      if (problem) throw new Error(problem);
      const profile = catalog.profiles.get(typeName)!;
      // The owner's settings are read on each call (PROTOCOL.md §9.3).
      const settings = step ? DEFAULT_SUBAGENT_SETTINGS : readSubagentSettings(dirname(agentsDir));
      if (!settings.enabled) {
        throw new Error('Subagents are turned off in Polyforge\'s Harness settings; do the work in this session instead.');
      }
      // Every run of this session counts, foreground and background.
      const limit = settings.limit;
      const running = [...runs.values()].filter(run => run.sessionId === sessionId).length;
      if (running >= limit) {
        throw new Error(`This session already runs ${running} subagents (limit ${limit}, set in Polyforge's Harness settings); wait for one to finish (get_subagent_result with wait) before starting${resumed ? ' or resuming' : ''} another.`);
      }
      // SA4: input_files are read here; a new worktree awaits git, so the limit is counted again after it (from there
      // to start() nothing awaits) and a refused call takes its worktree back.
      let isolated = childInput(params, ctx, resumed?.previous);
      // An explicit isolation wins; without one a custom type's `isolation: worktree` applies (never to a resume).
      const isolatedId = (params.isolation ?? (resumed ? undefined : profile.isolation)) === 'worktree' ? randomUUID() : undefined;
      if (isolatedId) {
        isolated = await isolate(isolatedId, params, ctx, isolated);
        const counted = [...runs.values()].filter(run => run.sessionId === sessionId).length;
        if (counted >= limit || target.disposed) {
          await discardWorktree(isolated.worktree!);
          throw new Error(target.disposed ? 'The session is shutting down; no agent can start.'
            : `This session already runs ${counted} subagents (limit ${limit}, set in Polyforge's Harness settings); wait for one to finish (get_subagent_result with wait) before starting another.`);
        }
      }
      const parentModel = ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const pick = pickModel(profile, settings, (ctx as { modelRegistry?: ModelRegistryLike }).modelRegistry, parentModel);
      const childParams: AgentParams = { ...params, subagent_type: profile.name, profile,
        ...(pick.model ? { childModel: pick.model } : {}), ...(pick.thinking ? { childThinking: pick.thinking } : {}),
        ...(pick.note ? { modelNote: pick.note } : {}), ...isolated };
      const run = start(ctx, toolCallId, childParams, background, resumed ? { agentId: resumed.agentId } : isolatedId ? { agentId: isolatedId } : undefined);
      remember(run);
      return background ? backgroundStart(run) : foreground(run, signal, onUpdate);
    },

    async result(rawParams, signal, ctx) {
      target.ctx = ctx;
      const params = parseResultParams(rawParams);
      const sessionId = sessionIdOf(ctx);
      const run = known.get(params.agentId);
      if (run && run.sessionId === sessionId) {
        let waited: { timedOut: boolean; ms: number } | undefined;
        if (params.wait && run.status === 'running') {
          const began = now();
          const outcome = await waitFor(run.done, params.timeoutMs, signal);
          waited = { timedOut: outcome === 'timeout', ms: now() - began };
          if (outcome === 'aborted') throw new Error(`get_subagent_result: the wait was stopped; agent ${run.agentId} goes on.`);
        }
        // An ended result the model now has is not announced again.
        if (run.status !== 'running') run.consumed = true;
        return resultOutput(liveSnapshot(run), { now: now(), maxResultBytes: RESULT_MAX_BYTES, waited,
          summary: run.status !== 'running' && run.sessionFile ? summarizeTranscript(run.sessionFile) : undefined });
      }
      const value = lookupAgent(agentsDir, sessionId, params.agentId, 'get_subagent_result');
      const status = effectiveStatus(value);
      const summary = value.sessionFile ? summarizeTranscript(value.sessionFile) : undefined;
      const snapshot: ResultSnapshot = {
        agentId: value.agentId, subagentType: value.subagentType, description: value.description, background: value.background ?? true,
        status, startedAt: value.startedAt, endedAt: status === 'interrupted' && value.status === 'running' ? null : value.endedAt,
        lastText: status === 'running' ? '' : summary?.lastText ?? '', error: value.error, sessionFile: value.sessionFile,
        live: false, elsewhere: status === 'running',
      };
      return resultOutput(snapshot, { now: now(), maxResultBytes: RESULT_MAX_BYTES, summary });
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
        publish({ ...value, background: value.background ?? true, status: 'interrupted', endedAt: now(),
          error: 'Interrupted: the Pi process that ran this agent exited.' });
      }
    },

    async sessionShutdown() {
      target.disposed = true;
      const stops: Promise<void>[] = [];
      for (const run of runs.values()) stops.push(stopRun(run, SHUTDOWN_ABORT_MS, SHUTDOWN_EXIT_MS).catch(() => undefined));
      await Promise.all(stops);
    },

    steer: input => steer(input),

    async settled() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}
