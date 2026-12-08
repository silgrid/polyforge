import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { attachClaude } from '@polyforge/harness/frame';
import { ClaudeContextUsage, claudeReportedModel } from '@polyforge/harness/parse';
import { claudeCommands, label, sessionCommands, usageStats } from '@polyforge/shared';
import type { SessionCommand, UsageCategory, UsageStats } from '@polyforge/shared';
import { CallProgress } from './call-progress.ts';
import { compactionNotice, DeliveryRefused, roundMark } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';
import { allowAll, claudeEchoMismatches, compileClaudeSession, sameAccess } from '@polyforge/harness/access';
import type { ClaudePermissionRules } from '@polyforge/harness/access';
import { claudeTranscript } from './claude-fork.ts';
import { claudeOptionArgs, probeClaudeCatalog, probeClaudeCommands } from './claude-options.ts';
import { claudeSubagentArgs, readClaudeSubagents } from './claude-subagents.ts';
import { claudeAccessCapability, confirmsRestrictedClaude, prepareRestrictedClaude } from './claude-restricted.ts';
import { workspaceAllowed, workspaceRequest, workspaceServer, workspaceToolNames } from './claude-workspace-mcp.mjs';
import { harnessLaunch, withMiseShims } from '../mise-shims.ts';
import { SESSION_RULES } from './session-rules.ts';
import { nodeCompileCacheEnv } from '../compile-cache.ts';
import { argumentDiff, boundToolResult, subagentArgsBudget, toolArgs } from '../tool-projection.ts';
import { keepImage, maxToolImages, toolImages } from '../history-images.ts';
import type { RawImage } from '../history-images.ts';
import { sessionMarker } from '../preview.ts';

type Frame = Record<string, unknown>;
const object = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Frame => object(value) ? value : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const permissionTimeout = 30 * 60_000;
const receiptTimeout = 5000;
const maxFrame = 32 * 1024 * 1024;
const allowOnce = '允许一次';
const allowSession = '本会话内总是允许';
const deny = '拒绝';

// get_context_usage honors `detail: 'summary'` (a local estimate, no count_tokens request) from the versions verified
// here on. An older CLI may ignore the field and count every category with the API, so it is not asked.
function summaryUsage(version: unknown): boolean {
  const match = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null;
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major !== 2 ? major > 2 : minor !== 1 ? minor > 1 : patch >= 326;
}

type TextBlock = { type: 'text'; text: string };
type ToolCall = { toolCallId: string; toolName: string; ended: boolean; input: unknown };
// A `local_bash` task by its task id: what it runs, the call that started it, and whether it runs in the background.
type ShellTask = { kind: 'bash' | 'monitor'; label: string; toolCallId?: string; startedAt: number; background: boolean };

/** A task's word for how it ended (pi-web claudeTaskStatus); undefined when it says nothing this version knows. */
function shellTaskStatus(value: unknown): 'running' | 'completed' | 'failed' | 'stopped' | undefined {
  switch (value) {
    case 'running': case 'pending': return 'running';
    case 'completed': case 'success': return 'completed';
    case 'failed': case 'error': return 'failed';
    case 'killed': case 'stopped': case 'cancelled': return 'stopped';
  }
}
// A sub-agent is keyed by the parent tool call whose ID its frames carry in parent_tool_use_id.
type Subagent = {
  toolName: string;
  background: boolean;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  toolCount: number;
  tools: Map<string, { name: string; args?: Frame; status: 'running' | 'success' | 'error' }>;
  summary?: string;
  lastText?: string;
  /** Claude's task id for the run, which names its sidecar transcript (`subagents/agent-<id>.jsonl`). */
  agentId?: string;
};
const subagentToolMemory = 32;
const agentRunMemory = 256;
const ownCallMemory = 4096;

/**
 * An agent that stopped with background work of its own still running: Claude reports it `completed`, its summary
 * saying it waits on that work (claude 2.1.x, `Agent "…" is waiting on its own background work`), and runs it again when
 * the work ends. It has not ended: its card stays running and nothing wakes the main session for it (#328).
 */
const waitsOnOwnWork = (raw: Record<string, unknown>) =>
  typeof raw.summary === 'string' && /\bis waiting on its own background work\.?$/.test(raw.summary.trim());
const subagentToolsShown = 12;
const subTaskMemory = 64;
const subagentTextLimit = 2048;

type UserCommand = {
  state: 'sent' | 'queued' | 'started' | 'completed';
  inResult: boolean;
  onStart?: () => void;
  receipt?: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
};

type Turn = {
  commands: Map<string, UserCommand>;
  nativeActive: boolean;
  canSteer: boolean;
  steered: boolean;
  /** A turn Claude started by itself (wake): it has no input of ours to track a steer against. */
  own?: true;
  error?: string;
};

function userInput(text: string, images: readonly ImageAttachment[]) {
  const content = images.length === 0 ? text : [
    ...(text ? [{ type: 'text', text } as const] : []),
    ...images.map(({ mimeType, data }) => ({
      type: 'image' as const, source: { type: 'base64', media_type: mimeType, data },
    })),
  ];
  // Claude owns the full transcript. The echo (echoUser) carries what the host keeps of an image, never its bytes.
  return {
    frame: { type: 'user', uuid: randomUUID(), message: { role: 'user', content } },
    summary: content,
  };
}

type ThinkingBlock = { type: 'thinking'; thinking: string; durationMs?: number };

/**
 * An assistant frame's thinking summaries with text (a block with only its signature has none); `durationMs`: Claude's
 * own measure of the frame's thinking, given to its last block.
 */
function thinkingContent(content: unknown, durationMs: unknown): ThinkingBlock[] {
  if (!Array.isArray(content)) return [];
  const found: ThinkingBlock[] = content.flatMap((item: unknown) => {
    const block = record(item);
    return block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()
      ? [{ type: 'thinking', thinking: block.thinking } as const] : [];
  });
  if (found.length && typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs > 0) found.at(-1)!.durationMs = durationMs;
  return found;
}

const hasToolUse = (content: unknown) => Array.isArray(content) && content.some(item => record(item).type === 'tool_use');

function textContent(content: unknown, summarizeImages = false): TextBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((item: unknown) => {
    const block = record(item);
    if (summarizeImages && block.type === 'image') return [{ type: 'text', text: '[图片]' }];
    return block.type === 'text' && typeof block.text === 'string' && block.text
      ? [{ type: 'text', text: block.text } as const] : [];
  });
}

function toolResult(content: unknown): unknown {
  const blocks = textContent(content, true);
  return boundToolResult({ content: blocks }, () => blocks.map(block => block.text));
}

// Native permission suggestions can add session rules or directories. Never
// forward a mode change, a rule removal, or a persistent settings destination.
function sessionUpdates(request: Frame): Frame[] {
  if (request.suppress_always_allow_rule === true || !Array.isArray(request.permission_suggestions)) return [];
  const updates: Frame[] = [];
  for (const raw of request.permission_suggestions as unknown[]) {
    const update = record(raw);
    if (update.type === 'addRules' && update.behavior === 'allow' && Array.isArray(update.rules) && update.rules.length &&
        update.rules.every(rawRule => {
          const rule = record(rawRule);
          return typeof rule.toolName === 'string' && !!rule.toolName &&
            (rule.ruleContent === undefined || typeof rule.ruleContent === 'string');
        })) {
      updates.push({ type: 'addRules', behavior: 'allow', rules: update.rules, destination: 'session' });
    } else if (update.type === 'addDirectories' && Array.isArray(update.directories) && update.directories.length &&
        update.directories.every(path => typeof path === 'string' && !!path)) {
      updates.push({ type: 'addDirectories', directories: update.directories, destination: 'session' });
    } else {
      return [];
    }
  }
  return updates;
}

type Question = { text: string; title: string; multi: boolean; options: Map<string, string>; other: string };

function questions(input: Frame): Question[] {
  if (!Array.isArray(input.questions)) return [];
  const result: Question[] = [];
  for (const raw of input.questions as unknown[]) {
    const question = record(raw);
    if (typeof question.question !== 'string' || !question.question || !Array.isArray(question.options)) return [];
    const options = new Map<string, string>();
    for (const rawOption of question.options as unknown[]) {
      const option = record(rawOption);
      if (typeof option.label !== 'string' || !option.label) return [];
      const label = typeof option.description === 'string' && option.description ? `${option.label} — ${option.description}` : option.label;
      if (options.has(label)) return [];
      options.set(label, option.label);
    }
    if (!options.size || result.some(previous => previous.text === question.question)) return [];
    const title = typeof question.header === 'string' && question.header ? `${question.header}: ${question.question}` : question.question;
    let other = '其他…';
    while (options.has(other)) other += '…';
    result.push({ text: question.question, title, multi: question.multiSelect === true, options, other });
  }
  return result;
}

function approvalTitle(request: Frame, input: Frame): string {
  const summary = request.tool_name === 'Bash' && typeof input.command === 'string' ? input.command
    : typeof input.file_path === 'string' ? input.file_path : JSON.stringify(input);
  return [...new Set([
    `claude 请求使用 ${String(request.tool_name)}`,
    request.title,
    request.description,
    typeof request.decision_reason === 'string' ? request.decision_reason : record(request.decision_reason).reason,
    summary === '{}' ? undefined : summary,
  ].filter((part): part is string => typeof part === 'string' && !!part.trim()))]
    .map(part => part.length > 400 ? `${part.slice(0, 399)}…` : part)
    .join('\n');
}

type Approval = {
  nativeId: string;
  toolUseId: unknown;
  background: boolean;
  /** The sub-agent that asks, by the name the running list gives it; none for the main agent. */
  agent?: string;
  input: Frame;
  title: string;
  updates: Frame[];
  questions: Question[];
  answers: Map<string, string>;
  step: number;
  freeText: boolean;
  dialogId?: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * The subagent arguments (claude-subagents.ts) with a point's rules joined into their one `--settings`, or given a
 * `--settings` of their own: Claude takes one inline settings object, and the rules must not drop the subagent env.
 */
export function withPermissionRules(args: readonly string[], permissions: ClaudePermissionRules | undefined): string[] {
  if (!permissions) return [...args];
  const at = args.indexOf('--settings');
  if (at === -1) return [...args, '--settings', JSON.stringify({ permissions })];
  return args.with(at + 1, JSON.stringify({ ...JSON.parse(args[at + 1]!), permissions }));
}

function childEnv(): NodeJS.ProcessEnv {
  // Claude's tools find the owner's mise toolchains first (mise-shims.ts); `pf` there starts from the compile cache.
  const env: NodeJS.ProcessEnv = { ...withMiseShims(process.env), ...nodeCompileCacheEnv() };
  // Keep the operator's native Claude settings and login in the default ~/.claude. Service credentials stay in the service.
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE', 'NODE_ENV', 'TMUX', 'TMUX_PANE',
    'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) delete env[name];
  return env;
}

async function start(input: RuntimeInput, select: SelectClaude): Promise<Runtime> {
  if (!uuid.test(input.id)) throw new Error('Claude requires the workstation session UUID');
  // The session's point compiled (@polyforge/harness/access, auth-model §2.1): the permission mode with the host's prompt
  // flags, the rules for an inline --settings, what the init frame must echo; a hard point keeps the restricted profile.
  // 全部放行 compiles to dev.30's flags and no rule: its launch is dev.30's byte for byte and nothing is checked.
  const access = input.access ?? allowAll;
  const native = sameAccess(access, allowAll);
  const compiled = compileClaudeSession(access);
  const mode = compiled.permissionMode;
  if (!native) input.authorizePermissionApplication?.();
  const selected = await select();
  const restricted = compiled.restricted ? await prepareRestrictedClaude(input, compiled.restricted, selected ?? '') : undefined;
  const executable = restricted?.bin ?? selected;
  if (!executable) throw new Error('Claude executable not found.');
  const cwd = restricted?.cwd ?? input.cwd;
  // The session's marker (preview.ts sessionMarker): 端口 names this session for a server its tools start. A restricted
  // Claude has no tools that start processes and keeps its own environment.
  const env = restricted?.env ?? { ...childEnv(), ...input.env, [sessionMarker]: input.id };
  // Claude owns the transcript under its native config. A launch with no transcript (a session closed before its first
  // prompt, say) still uses --session-id.
  const resume = restricted ? restricted.transcript : (await claudeTranscript(input.id))?.size ? input.id : undefined;
  try {
    if (input.resumeAt !== undefined && !resume) throw new Error('A truncating resume needs a Claude transcript');
    if (!native) input.authorizePermissionApplication?.();
  } catch (error) { await restricted?.dispose(); throw error; }
  // Native stderr can contain provider diagnostics or credentials. Report only exit status.
  // Owner ruling: a session without a profile runs with full native permissions (no per-command
  // confirmation), like Pi's native default; the profiles stay opt-in restrictions. Claude refuses
  // bypassPermissions as root outside a declared sandbox: a host that runs as root (its workspace directory is
  // root's) has IS_SANDBOX=1 in its container environment (install-workstation.sh), which this child inherits.
  // Claude Code is a native binary; a Node script in its place runs on the station's Node (harnessLaunch, plan-v2 F10).
  const launch = harnessLaunch(executable, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    ...claudeOptionArgs(input.requested),
    // 设置 → Harness → 子代理 (claude-subagents.ts), read at each start, and the point's rules in the same --settings. A
    // restricted profile has no Agent tool (`--tools ''`) and no rule.
    ...(restricted ? [] : withPermissionRules(claudeSubagentArgs(readClaudeSubagents()), compiled.permissions)),
    // The host's session rules (session-rules.ts), the text Pi's native start appends too. A restricted profile reaches
    // no file outside its workspace and keeps its own fixed prompt.
    ...(restricted ? [] : ['--append-system-prompt', SESSION_RULES]),
    // --permission-mode <mode> --permission-prompts host --permission-prompt-tool stdio on every mode: an explicit ask
    // rule prompts even under bypassPermissions (防误操作), through the host's dialog.
    ...compiled.args.slice(0, compiled.args.includes('--settings') ? compiled.args.indexOf('--settings') : undefined),
    resume ? '--resume' : '--session-id', resume ?? input.id,
    ...(input.resumeAt !== undefined ? ['--resume-session-at', input.resumeAt] : []),
    ...(restricted?.args ?? []),
  ]);
  const child = spawn(launch.command, launch.args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  // The shared frames (@polyforge/harness/frame) read stdout in bounded lines, each decoded by decodeClaude, write stdin
  // and report the exit once stdout caught up; the session's own protocol (turns, steers, approvals, the host's control
  // requests) stays here, read at each record's place in the stream.
  let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('exit', (code, signal) => { exitStatus = { code, signal }; });
  const frames = attachClaude(child, ({ json, raw }) => {
    if (closing || !json) return; // CLI startup notices can be non-JSON.
    try { frame(raw); } catch (error) { fail(error); }
  }, {
    maxLineBytes: maxFrame,
    log: text => console.warn(`[claude] ${text}`),
    onOverlong: () => { if (!closing) fail(new Error('Claude frame exceeded workstation read limit')); },
    onExit: () => exitReported(),
  });

  let started = false;
  let closing = false;
  let exited = false;
  let failure: Error | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let turn: Turn | undefined;
  let boundaryTimer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: { id: string; acknowledged: boolean } | undefined;
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  // Whether Claude confirmed the point: a restricted profile's tool list in the init frame; any other point's mode in
  // the launch's set_permission_mode reply and in each init frame, whose tools then lack every tool a deny removed.
  let verified = false;
  let echoed = false;
  // The names the last init frame listed after 「/」 (each turn starts with one), less those the palette never offers
  // (claudeCommands); its skills are among them.
  let listed: SessionCommand[] | undefined;
  const restrictedTools: readonly string[] = restricted ? workspaceToolNames(restricted.profile) : [];
  let optionRequest: { id: string; finish: (error?: Error, value?: Frame) => void } | undefined;
  let replyAt = 0;
  const blocks = new Map<number, string>();
  // The reply's thinking summaries, whole from their assistant frames: the reply's end keeps them before its text.
  let held: ThinkingBlock[] = [];
  // The reply's thinking blocks still open, and its calls whose arguments are being written (call-progress.ts): the page
  // shows them while they last.
  const thinking = new Set<number>();
  const calls = new CallProgress();
  const tools = new Map<string, ToolCall>();
  // The main session's own calls, kept across turns (the latest ownCallMemory): a background task is the session's only
  // when one of them started it. A sub-agent's background command reports at the top level too, naming the sub-agent's
  // call (#328); that is the sub-agent's business, as its other frames are.
  const ownCalls = new Set<string>();
  const agents = new Map<string, Subagent>();
  const approvals = new Map<string, Approval>();
  // Restricted requests the file worker is still checking, by native id: a cancel drops one before its dialog.
  const checking = new Set<string>();
  const nativeTasks = new Set<string>();
  const shellTasks = new Map<string, ShellTask>();
  // Claude's `local_agent` tasks by task id: what the agent was asked to do, the call that started it, when, and whether
  // it runs in the background (then it is reported as background work, as a background shell task is).
  const agentTasks = new Map<string, { label: string; background: boolean; toolCallId?: string; startedAt: number; reported: boolean;
    waitingSince?: number }>();
  // A sub-agent's own background commands by task id (the agent by its call, as `agents` keys it): never the session's
  // work, only what a waiting agent waits on.
  const subTasks = new Map<string, { parent: string; label: string; startedAt: number; status: 'running' | 'completed' | 'failed' | 'stopped' }>();
  // Each `local_agent` task's first run by task id: the call that started it, what it was asked to do and its card, kept
  // after it ends — the main agent's SendMessage can wake it (claude's resume: the same task id, the SendMessage call
  // named by its task events and some of its frames), and the woken run is that agent again, not a run of SendMessage.
  // The latest agentRunMemory. An agent woken that is not among them (it ran under an earlier runtime of the session, or
  // long ago) gets a card of its own keyed by the waking call, named by its agent id, by which the host finds its saved
  // card (host.ts subagentEvent).
  const agentRuns = new Map<string, { toolCallId: string; label: string; card?: Subagent }>();
  // A call that woke an agent → the call that started it, while the woken run lasts (at most agentRunMemory).
  const wokenBy = new Map<string, string>();
  // The tasks Claude's level of live background tasks (`background_tasks_changed`) has listed: one it lists no more ended.
  const leveled = new Set<string>();
  // The host's task requests (get_task_output, stop_task, background_tasks) Claude has not answered yet, by request id.
  const taskRequests = new Map<string, { finish: (error?: Error, value?: Frame) => void }>();
  // Background work that ended since Claude's last turn began: Claude follows its end up with a turn of its own, which
  // opens with these notice rows (wake below). A prompt's turn takes them in instead.
  let wakes: Frame[] = [];
  // What the context holds and what the session spent (@polyforge/harness/parse ClaudeContextUsage).
  const usage = new ClaudeContextUsage();
  let autoCompact: number | false | undefined;
  let categories: UsageCategory[] | undefined;
  let askUsage = false;
  let usageRequest: { id: string; timer: ReturnType<typeof setTimeout>; failed: () => void } | undefined;
  const emit = (event: Frame) => input.onEvent(event);
  /** Keeps an image with the session's history (RuntimeInput.saveImage), when the host offers it. */
  const save = input.saveImage && ((image: RawImage) => input.saveImage!(image));

  function write(frame: Frame): Promise<void> {
    if (closing || exited || !child.stdin.writable) return Promise.reject(new Error('Claude process is closed'));
    return frames.write(frame);
  }

  async function configureOption(request: Frame, unconfirmed: () => void, receive?: (value: Frame) => void): Promise<Frame> {
    if (turn || interrupt || optionRequest || approvals.size) throw new Error('Claude session is busy');
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    const finish = (error?: Error, value: Frame = {}) => {
      if (optionRequest?.id !== id) return;
      clearTimeout(timer);
      optionRequest = undefined;
      if (error) { reject(error); return; }
      try { receive?.(value); resolve(value); }
      catch (error) { reject(error); }
    };
    const missingReceipt = (error: Error) => {
      if (optionRequest?.id !== id) return;
      unconfirmed();
      finish(error);
    };
    const timer = setTimeout(() => missingReceipt(new Error('Claude option request timed out')), receiptTimeout).unref();
    optionRequest = { id, finish };
    void write({ type: 'control_request', request_id: id, request }).catch(missingReceipt);
    return promise;
  }

  /**
   * One of Claude's task requests (get_task_output, stop_task, background_tasks): they take no turn and may go any time the process runs,
   * beside a turn or an option request; Claude answers each by its request id.
   */
  function taskRequest(request: Frame): Promise<Frame> {
    if (closing || exited) return Promise.reject(new Error('Claude process is closed'));
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    const finish = (error?: Error, value: Frame = {}) => {
      if (!taskRequests.delete(id)) return;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Claude did not answer the task request')), receiptTimeout).unref();
    taskRequests.set(id, { finish });
    void write({ type: 'control_request', request_id: id, request }).catch(error => finish(error instanceof Error ? error : new Error(String(error))));
    return promise;
  }

  // It runs from close()'s timers: a refused group signal (EPERM) falls back to the child itself, never throws.
  function signal(signal: NodeJS.Signals): void {
    if (child.pid === undefined || exited) return;
    try { process.kill(-child.pid, signal); }
    catch {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  }

  function clearBoundaryTimer(): void {
    clearTimeout(boundaryTimer);
    boundaryTimer = undefined;
  }

  function rejectReceipts(error: Error): void {
    for (const command of turn?.commands.values() ?? []) {
      if (!command.receipt) continue;
      clearTimeout(command.receipt.timer);
      command.receipt.reject(error);
      command.receipt = undefined;
    }
  }

  function close(): void {
    if (closing || exited) return;
    closing = true;
    clearTimeout(interruptTimer);
    clearTimeout(usageRequest?.timer);
    usageRequest = undefined;
    clearBoundaryTimer();
    optionRequest?.finish(new Error('Claude process closed'));
    for (const request of [...taskRequests.values()]) request.finish(new Error('Claude process closed'));
    rejectReceipts(failure ?? new Error('Claude closed before acknowledging the steer'));
    for (const approval of approvals.values()) drop(approval);
    frames.closeInput();
    // Give Claude a chance to flush its transcript before terminating its process group.
    stopTimer = setTimeout(() => {
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 1000).unref();
    }, 2000).unref();
  }

  function fail(error: unknown): void {
    failure ??= error instanceof Error ? error : new Error(String(error));
    close();
  }

  function assistant(content: (TextBlock | ThinkingBlock)[]): Frame {
    return { role: 'assistant', content, timestamp: replyAt || Date.now(), api: 'claude-code', provider: 'claude', ...(model ? { model } : {}) };
  }

  function finishReply(content: TextBlock[]): void {
    const whole = [...held, ...content];
    if (whole.length) emit({ type: 'message_end', message: assistant(whole) });
    blocks.clear();
    held = [];
    replyAt = 0;
  }

  function flushReply(): void {
    if (blocks.size || held.length) finishReply([...blocks].sort(([a], [b]) => a - b)
      .flatMap(([, text]) => text ? [{ type: 'text', text }] : []));
  }

  /** The reply's start for the page, once: its first text, or its thinking's first words. */
  function startReply(): void {
    if (replyAt) return;
    replyAt = Date.now();
    emit({ type: 'message_start', message: assistant([]) });
  }

  function reportModel(value: unknown) {
    // `<synthetic>` marks a reply Claude made up itself (an API error, say): no model answered it.
    const reported = claudeReportedModel(value);
    if (!reported) return;
    if (model && model !== reported) effort = undefined;
    model = reported;
  }

  function stream(event: Frame): void {
    if (event.type === 'message_start') {
      flushReply();
      for (const index of thinking) emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: index } });
      thinking.clear();
      for (const frame of calls.clear()) emit(frame);
      reportModel(record(event.message).model);
      usage.reportUsage(record(event.message).usage, event.message);
      return;
    }
    if (event.type === 'message_delta') {
      usage.reportUsage(event.usage);
      return;
    }
    const index = event.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 10_000) return;
    const block = record(event.content_block);
    if (event.type === 'content_block_start' && block.type === 'thinking') {
      thinking.add(index);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: index } });
    } else if (event.type === 'content_block_delta' && thinking.has(index) && record(event.delta).type === 'thinking_delta') {
      const text = record(event.delta).thinking;
      if (typeof text !== 'string' || !text) return;
      // Its first words start the reply on the page; a thinking block with none (no summary asked) starts nothing.
      startReply();
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: index, delta: text } });
    } else if (event.type === 'content_block_stop' && thinking.delete(index)) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: index } });
    } else if (event.type === 'content_block_start' && block.type === 'tool_use' && typeof block.name === 'string' && block.name &&
        block.name.length <= 512) {
      emit(calls.start(index, block.name, typeof block.id === 'string' && block.id.length <= 512 ? block.id : undefined));
    } else if (event.type === 'content_block_delta' && record(event.delta).type === 'input_json_delta') {
      const text = record(event.delta).partial_json;
      const frame = typeof text === 'string' ? calls.delta(index, text) : undefined;
      if (frame) emit(frame);
    } else if (event.type === 'content_block_stop' && !blocks.has(index)) {
      const frame = calls.end(index);
      if (frame) emit(frame);
    } else if (event.type === 'content_block_start' && block.type === 'text') {
      startReply();
      const text = typeof block.text === 'string' ? block.text : '';
      blocks.set(index, text);
      if (text) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: index, delta: text } });
    } else if (event.type === 'content_block_delta' && blocks.has(index)) {
      const delta = record(event.delta);
      if (delta.type !== 'text_delta' || typeof delta.text !== 'string') return;
      blocks.set(index, blocks.get(index) + delta.text);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: index, delta: delta.text } });
    } else if (event.type === 'content_block_stop' && blocks.has(index)) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: index, content: blocks.get(index) } });
    }
  }

  function startTools(content: unknown): void {
    if (!Array.isArray(content)) return;
    // Claude's complete assistant tool_use blocks carry the authoritative IDs.
    // The stream's input_json_delta describes arguments, not execution output.
    for (const item of content) {
      const { type, id, name, input } = record(item);
      if (type !== 'tool_use' || typeof id !== 'string' || !id || typeof name !== 'string' || !name || tools.has(id)) continue;
      tools.set(id, { toolCallId: id, toolName: name, ended: false, input });
      ownCalls.add(id);
      if (ownCalls.size > ownCallMemory) ownCalls.delete(ownCalls.values().next().value!);
      emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: input });
    }
  }

  function emitAgent(parentId: string): void {
    const agent = agents.get(parentId);
    if (!agent) return;
    const result = agent.summary ?? agent.lastText;
    emit({ type: 'subagent_update', toolCallId: parentId, toolName: agent.toolName, agent: {
      status: agent.status, toolCount: agent.toolCount, tools: [...agent.tools.values()].slice(-subagentToolsShown),
      ...(result ? { result } : {}), ...(agent.background ? { background: true } : {}), ...(agent.agentId ? { agentId: agent.agentId } : {}),
    } });
  }

  /**
   * Claude's `local_bash` tasks: a `Bash` command run in the background, or a `Monitor`. A background one is reported as
   * a `background_task` while it runs and once when it ends; a foreground command is its own tool call's business.
   */
  function shellTask(raw: Frame): void {
    const taskId = raw.task_id as string;
    if (raw.subtype === 'task_started') {
      if (raw.task_type !== 'local_bash' || shellTasks.has(taskId)) return;
      const toolCallId = typeof raw.tool_use_id === 'string' && raw.tool_use_id ? raw.tool_use_id : undefined;
      if (toolCallId && !ownCalls.has(toolCallId)) subagentCommand(taskId, toolCallId, raw);
      if (!toolCallId || !ownCalls.has(toolCallId)) return;
      const call = toolCallId ? tools.get(toolCallId) : undefined;
      const monitor = call?.toolName === 'Monitor';
      const args = record(call?.input);
      const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
      const command = text(args.command);
      const description = text(raw.description) || text(args.description);
      const task: ShellTask = {
        kind: monitor ? 'monitor' : 'bash', label: (monitor ? description || command : command || description) || taskId,
        toolCallId, startedAt: Date.now(), background: raw.is_backgrounded === true || monitor || args.run_in_background === true,
      };
      shellTasks.set(taskId, task);
      if (task.background) reportShellTask(taskId, task, 'running');
      return;
    }
    if (subTasks.has(taskId)) {
      const patch = record(raw.patch);
      const status = shellTaskStatus(raw.subtype === 'task_notification' ? raw.status ?? 'completed' : patch.status);
      if ((raw.subtype === 'task_notification' || raw.subtype === 'task_updated') && status && status !== 'running') endSubagentCommand(taskId, status);
      return;
    }
    const task = shellTasks.get(taskId);
    if (!task) return;
    const patch = record(raw.patch);
    const status = shellTaskStatus(raw.subtype === 'task_notification' ? raw.status ?? 'completed' : patch.status);
    if (raw.subtype === 'task_updated' && patch.is_backgrounded === true && !task.background) {
      task.background = true;
      if (status === undefined || status === 'running') reportShellTask(taskId, task, 'running');
    }
    if ((raw.subtype !== 'task_notification' && raw.subtype !== 'task_updated') || !status || status === 'running') return;
    shellTasks.delete(taskId);
    leveled.delete(taskId);
    if (!task.background) return;
    reportShellTask(taskId, task, status);
    // A stopped task is marked notified when it is killed: Claude follows only an end of its own up (pi-web shellTask).
    if (status !== 'stopped') {
      const seconds = ((Date.now() - task.startedAt) / 1000).toFixed(1);
      wakeNotice('bg-task', `Background task \`${taskId}\` ${status}\n${task.kind === 'monitor' ? 'monitor' : 'command'}: ${task.label} · duration ${seconds}s`);
    }
  }

  /**
   * A `local_agent` task. A background one is reported as a `background_task` while it runs and once when it ends, its
   * detail the sidecar transcript Claude writes (claude-background.ts); its end, unless stopped, is followed up as a
   * background shell task's is.
   */
  function agentTask(raw: Frame): void {
    const taskId = raw.task_id as string;
    if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
      if (agentTasks.has(taskId)) return resumeAgentTask(taskId);
      const run = agentRuns.get(taskId);
      // The session's when its first run's call or the call that names it now is one of the session's own: an agent the
      // main agent's SendMessage wakes long after its call left ownCalls is still the session's.
      const named = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : undefined;
      if (!(run && ownCalls.has(run.toolCallId)) && !(named && ownCalls.has(named))) return;
      const agent = { label: run?.label ?? agentLabel(raw), background: raw.is_backgrounded === true,
        ...(run ? { toolCallId: run.toolCallId } : {}), startedAt: Date.now(), reported: false };
      agentTasks.set(taskId, agent);
      if (agent.background) reportAgentTask(taskId, 'running');
      return;
    }
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    const patch = record(raw.patch);
    if (raw.subtype === 'task_updated' && patch.is_backgrounded === true && !agent.background) {
      agent.background = true;
      reportAgentTask(taskId, 'running');
    }
    if (raw.subtype === 'task_notification' && waitsOnOwnWork(raw)) {
      agent.waitingSince ??= Date.now();
      reportAgentTask(taskId, 'running');
      return;
    }
    if (raw.subtype !== 'task_notification') return;
    const status = shellTaskStatus(raw.status ?? 'completed');
    endAgentTask(taskId, status && status !== 'running' ? status : 'stopped');
    if (agent.background && (status === 'completed' || status === 'failed')) {
      wakeNotice('subagent', `Background agent \`${taskId}\` ${status}: ${agent.label}`);
    }
  }

  /** What a `local_agent` task was asked to do: its description, else its call's. */
  function agentLabel(raw: Frame): string {
    const call = typeof raw.tool_use_id === 'string' ? tools.get(raw.tool_use_id) : undefined;
    const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
    return text(raw.description) || text(record(call?.input).description) || (raw.task_id as string);
  }

  function reportAgentTask(taskId: string, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    const agent = agentTasks.get(taskId);
    if (!agent?.background) return;
    agent.reported = true;
    // What a waiting agent waits on: its own commands, with how each stands.
    const waiting = status === 'running' && agent.waitingSince !== undefined ? {
      since: agent.waitingSince,
      tasks: [...subTasks].filter(([, task]) => task.parent === agent.toolCallId)
        .map(([id, task]) => ({ taskId: id, label: task.label, startedAt: task.startedAt, status: task.status })),
    } : undefined;
    emit({ type: 'background_task', taskId, kind: 'agent', label: agent.label, status, startedAt: agent.startedAt, detail: 'transcript',
      ...(agent.toolCallId ? { toolCallId: agent.toolCallId } : {}), ...(waiting ? { waiting } : {}) });
  }

  /** A waiting agent that runs again (its task started anew, or a frame of its own): nothing is waited for any more. */
  function resumeAgentTask(taskId: string): void {
    const agent = agentTasks.get(taskId);
    if (agent?.waitingSince === undefined) return;
    agent.waitingSince = undefined;
    for (const [id, task] of subTasks) if (task.parent === agent.toolCallId && task.status !== 'running') subTasks.delete(id);
    reportAgentTask(taskId, 'running');
  }

  /** The agent task a sub-agent's call (`agents` key) runs as. */
  const agentTaskOf = (parent: string) => [...agentTasks].find(([, agent]) => agent.toolCallId === parent)?.[0];

  /** A background command a sub-agent started (its own Bash call, seen in its frames), kept for its wait. */
  function subagentCommand(taskId: string, toolCallId: string, raw: Frame): void {
    for (const [parent, agent] of agents) {
      const call = agent.tools.get(toolCallId);
      if (!call) continue;
      const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
      subTasks.set(taskId, { parent, label: text(call.args?.description) || text(call.args?.command) || text(raw.description) || taskId,
        startedAt: Date.now(), status: 'running' });
      if (subTasks.size > subTaskMemory) subTasks.delete(subTasks.keys().next().value!);
      const waiting = agentTaskOf(parent);
      if (waiting && agentTasks.get(waiting)?.waitingSince !== undefined) reportAgentTask(waiting, 'running');
      return;
    }
  }

  function endSubagentCommand(taskId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const task = subTasks.get(taskId);
    if (!task || task.status !== 'running') return;
    task.status = status;
    const waiting = agentTaskOf(task.parent);
    if (waiting && agentTasks.get(waiting)?.waitingSince !== undefined) reportAgentTask(waiting, 'running');
    // Not waited on: forgotten once it ends.
    else subTasks.delete(taskId);
  }

  function endAgentTask(taskId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const started = agentRuns.get(taskId)?.toolCallId;
    for (const [by, run] of wokenBy) if (run === started) wokenBy.delete(by);
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    if (agent.reported) reportAgentTask(taskId, status);
    agentTasks.delete(taskId);
  }

  /**
   * Claude's level of live background tasks (`background_tasks_changed`, REPLACE semantics). Claude's SDK says a task can
   * leave it with no task_updated or task_notification of its own — its process ended — and that a missed end must not
   * keep a task shown running: a task it listed before and lists no more has ended (stopped, as nothing says how). Order
   * against task_started is unspecified, so a task never listed is left to its own end.
   */
  function taskLevel(raw: Frame): void {
    if (!Array.isArray(raw.tasks)) return;
    const live = new Set(raw.tasks.flatMap(item => {
      const id = record(item).task_id;
      return typeof id === 'string' && id ? [id] : [];
    }));
    for (const id of live) leveled.add(id);
    for (const id of [...leveled]) {
      if (live.has(id)) continue;
      leveled.delete(id);
      nativeTasks.delete(id);
      endSubagentCommand(id, 'stopped');
      // An agent waiting on its own work is no live task of Claude's meanwhile: it has not ended.
      if (agentTasks.get(id)?.waitingSince !== undefined) continue;
      const shell = shellTasks.get(id);
      if (shell) {
        shellTasks.delete(id);
        if (shell.background) reportShellTask(id, shell, 'stopped');
      }
      const agent = agentTasks.get(id);
      if (agent) {
        const card = agent.toolCallId ? agents.get(agent.toolCallId) : undefined;
        if (card?.status === 'running') {
          card.status = 'stopped';
          emitAgent(agent.toolCallId!);
          if (card.background) agents.delete(agent.toolCallId!);
        }
        endAgentTask(id, 'stopped');
      }
    }
  }

  /** A notice row of a turn Claude starts after background work ended, as the Bundle's Pi extensions word theirs (store.ts). */
  function wakeNotice(kind: 'bg-task' | 'subagent', text: string): void {
    wakes.push({ role: 'custom', customType: `polyforge.${kind}-notification`, content: [{ type: 'text', text }], display: true,
      timestamp: Date.now() });
  }

  /**
   * An `init` starts each of Claude's turns. One with no prompt of ours running is a turn Claude starts by itself — the
   * follow-up to background work that ended (pi-web claudeTaskNotificationAnchor), or any other: it runs as a turn of
   * the workstation's, opened by the notice rows of the work it follows up.
   */
  function wake(): void {
    const notices = wakes;
    wakes = [];
    if (turn || closing || !started) return;
    turn = { commands: new Map(), nativeActive: true, canSteer: false, steered: false, own: true };
    emit({ type: 'agent_start' });
    // With no notice — an agent waiting on its own work, a reminder — a mark still starts the round on the page (#328).
    for (const message of notices.length ? notices : [roundMark()]) emit({ type: 'message_end', message });
  }

  function reportShellTask(taskId: string, task: ShellTask, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    // Its output and its stop go through Claude's own task requests (taskOutput, stopTask below).
    emit({ type: 'background_task', taskId, kind: task.kind, label: task.label, status, startedAt: task.startedAt, detail: 'output',
      ...(task.toolCallId ? { toolCallId: task.toolCallId } : {}) });
  }

  /**
   * A known agent started again — the main agent's SendMessage woke it after it ended (pi-web claude-adapter resume()):
   * its card is back to running and followed, its frames naming the waking call are its own.
   */
  function wakeAgent(run: { toolCallId: string; card?: Subagent }, by: string | undefined, raw: Frame): void {
    if (by && by !== run.toolCallId) {
      wokenBy.set(by, run.toolCallId);
      if (wokenBy.size > agentRunMemory) wokenBy.delete(wokenBy.keys().next().value!);
    }
    const card = run.card;
    if (!card || (card.status === 'running' && agents.get(run.toolCallId) === card)) return;
    // Its tools so far stay (Claude counts them on across runs); what it said last belongs to the run that ended.
    Object.assign(card, { status: 'running', background: raw.is_backgrounded === true });
    delete card.summary;
    delete card.lastText;
    agents.set(run.toolCallId, card);
  }

  /** The run of the agent call `id` messaged: one it woke, or the one its SendMessage names (`to`, the agent's id). */
  function messagedBy(id: string): string | undefined {
    const call = tools.get(id);
    const to = call?.toolName === 'SendMessage' ? record(call.input).to : undefined;
    return wokenBy.get(id) ?? (typeof to === 'string' ? agentRuns.get(to)?.toolCallId : undefined);
  }

  function subagent(parentId: string): Subagent | undefined {
    let agent = agents.get(parentId);
    const call = tools.get(parentId);
    // A SendMessage call is never a sub-agent's own: one that woke an agent this runtime never saw start has its card
    // made for it (the frame dispatch); any other is an ordinary tool call.
    if (!agent && call && call.toolName !== 'SendMessage') {
      agent = { toolName: call.toolName, background: false, status: 'running', toolCount: 0, tools: new Map() };
      agents.set(parentId, agent);
    }
    return agent;
  }

  function subagentFrame(parentId: string, raw: Frame): void {
    const user = raw.type === 'user' && raw.isReplay !== true;
    const content = record(raw.message).content;
    if ((raw.type !== 'assistant' && !user) || !Array.isArray(content)
      || (!agents.has(parentId) && (!tools.has(parentId) || tools.get(parentId)!.toolName === 'SendMessage'))) return;
    const own = raw.type === 'assistant' ? agentTaskOf(parentId) : undefined;
    if (own) resumeAgentTask(own);
    let changed = false;
    for (const item of content) {
      const block = record(item);
      if (user) {
        const tool = block.type === 'tool_result' && typeof block.tool_use_id === 'string' ? agents.get(parentId)?.tools.get(block.tool_use_id) : undefined;
        if (tool?.status !== 'running') continue;
        tool.status = block.is_error === true ? 'error' : 'success';
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name) {
        const agent = subagent(parentId)!;
        if (agent.tools.has(block.id)) continue;
        agent.tools.set(block.id, { name: block.name, args: toolArgs(block.input, subagentArgsBudget), status: 'running' });
        agent.toolCount++;
        if (agent.tools.size > subagentToolMemory) agent.tools.delete(agent.tools.keys().next().value!);
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        subagent(parentId)!.lastText = block.text.trim().slice(0, subagentTextLimit);
      } else continue;
      changed = true;
    }
    if (changed) emitAgent(parentId);
  }

  function subagentTask(parentId: string, raw: Frame): void {
    if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
      const agent = subagent(parentId);
      if (!agent) return;
      agent.background = raw.is_backgrounded === true;
      if (typeof raw.task_id === 'string' && raw.task_id) agent.agentId = raw.task_id;
      const run = agentRuns.get(raw.task_id as string);
      if (run?.toolCallId === parentId) run.card = agent;
      emitAgent(parentId);
    } else if (raw.subtype === 'task_updated' && record(raw.patch).is_backgrounded === true) {
      const agent = agents.get(parentId);
      if (agent && !agent.background) {
        agent.background = true;
        emitAgent(parentId);
      }
    } else if (raw.subtype === 'task_notification' && !waitsOnOwnWork(raw)) {
      const agent = agents.get(parentId);
      if (!agent) return;
      // One reading of a task's end with the wake notice's (agentTask): a status it does not name is completed.
      const status = shellTaskStatus(raw.status ?? 'completed');
      agent.status = status && status !== 'running' ? status : 'stopped';
      if (typeof raw.summary === 'string' && raw.summary.trim()) agent.summary = raw.summary.trim().slice(0, subagentTextLimit);
      const uses = record(raw.usage).tool_uses;
      if (count(uses)) agent.toolCount = Math.max(agent.toolCount, uses);
      emitAgent(parentId);
      // A background agent's run outlives its turn's sub-agents (settle); once ended, it is no longer followed.
      if (agent.background) agents.delete(parentId);
    }
  }

  function emitUsage(): void {
    const { usedTokens, contextWindow, totals } = usage;
    if (usedTokens === undefined && contextWindow === undefined && !totals && !categories) return;
    const stats: UsageStats = {
      ...(model ? { model } : {}), ...(autoCompact !== undefined ? { autoCompact } : {}),
      ...(categories ? { categories } : {}), ...(totals ? { totals } : {}),
    };
    emit({ type: 'context_usage', ...(usedTokens !== undefined ? { usedTokens } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(Object.keys(stats).length ? { stats } : {}) });
  }

  // Asked after each native result; it answers in milliseconds, also mid-turn, and writes nothing to the transcript.
  // Until its answer the last breakdown stands; a refusal or a timeout leaves the breakdown out, the rest stays.
  function requestContextUsage(): void {
    if (!askUsage || closing || exited) return;
    // A newer result supersedes an unanswered request; its late answer is ignored.
    clearTimeout(usageRequest?.timer);
    const id = randomUUID();
    const failed = () => {
      if (usageRequest?.id !== id) return;
      clearTimeout(usageRequest.timer);
      usageRequest = undefined;
      categories = undefined;
      if (!closing && !exited) emitUsage();
    };
    usageRequest = { id, failed, timer: setTimeout(failed, receiptTimeout).unref() };
    void write({ type: 'control_request', request_id: id, request: { subtype: 'get_context_usage', detail: 'summary' } }).catch(failed);
  }

  function receiveContextUsage(reply: Frame): void {
    // Only the ids, names, sizes and kinds: the reply also lists memory files and skills by path.
    categories = usageStats({ categories: reply.categories })?.categories;
    autoCompact = reply.isAutoCompactEnabled === false ? false
      : reply.isAutoCompactEnabled === true && count(reply.autoCompactThreshold) && reply.autoCompactThreshold > 0 ? reply.autoCompactThreshold
      : undefined;
    // apiUsage is the latest request's final usage, its output count included.
    usage.reportApiUsage(reply.apiUsage);
    emitUsage();
  }

  function updateTool(id: unknown, text: string): void {
    const call = typeof id === 'string' ? tools.get(id) : undefined;
    if (!call || call.ended) return;
    const { toolCallId, toolName } = call;
    emit({ type: 'tool_execution_update', toolCallId, toolName, partialResult: toolResult(text) });
  }

  function endTool(id: unknown, content: unknown, isError: boolean): void {
    const call = typeof id === 'string' ? tools.get(id) : undefined;
    if (!call || call.ended) return;
    call.ended = true;
    const { toolCallId, toolName } = call;
    const agent = agents.get(toolCallId);
    // A foreground sub-agent ends with its call. A background one reports its own end.
    if (agent?.status === 'running' && !agent.background) {
      agent.status = isError ? 'failed' : 'completed';
      emitAgent(toolCallId);
    }
    const diff = isError ? undefined : argumentDiff(toolName, call.input);
    // A read of a picture returns it as a base64 block: the host keeps it, the event carries its reference.
    const images = toolImages((Array.isArray(content) ? content : []).filter(block => record(block).type === 'image')
      .slice(0, maxToolImages).map(block => keepImage(block, save)));
    emit({ type: 'tool_execution_end', toolCallId, toolName, result: toolResult(content), isError, ...(diff ? { diff } : {}),
      ...(images.length ? { images } : {}) });
  }

  function respond(nativeId: string, toolUseId: unknown, decision: Frame): Promise<void> {
    return write({ type: 'control_response', response: {
      subtype: 'success', request_id: nativeId,
      response: { ...decision, ...(typeof toolUseId === 'string' ? { toolUseID: toolUseId } : {}) },
    } });
  }

  function closeDialog(approval: Approval): void {
    const id = approval.dialogId;
    approval.dialogId = undefined;
    if (id) emit({ type: 'extension_ui_closed', id });
  }

  function drop(approval: Approval): void {
    approvals.delete(approval.nativeId);
    clearTimeout(approval.timer);
    closeDialog(approval);
  }

  async function decide(approval: Approval, decision: Frame): Promise<void> {
    const sent = respond(approval.nativeId, approval.toolUseId, decision);
    drop(approval);
    await sent.catch(error => { fail(error); throw error; });
  }

  function refuse(approval: Approval, message: string): Promise<void> {
    return decide(approval, { behavior: 'deny', message, decisionClassification: 'user_reject' });
  }

  function show(approval: Approval): void {
    const id = `claude-permission:${randomUUID()}`;
    approval.dialogId = id;
    const base = { type: 'extension_ui_request', id, expiresAt: approval.expiresAt, ...(approval.agent && { agent: approval.agent }) };
    const question = approval.questions[approval.step];
    if (!question) {
      emit({ ...base, method: 'select', title: approval.title, options: [allowOnce, ...(approval.updates.length ? [allowSession] : []), deny] });
    } else if (question.multi || approval.freeText) {
      const title = question.multi ? [question.title, ...question.options.keys()].join('\n') : question.title;
      emit({ ...base, method: 'input', title, placeholder: question.multi ? '可选多项，用逗号分隔' : '输入你的回答' });
    } else {
      emit({ ...base, method: 'select', title: question.title, options: [...question.options.keys(), question.other] });
    }
  }

  function approveRequest(nativeId: string, request: Frame): void {
    if (approvals.has(nativeId) || checking.has(nativeId)) return;
    if (!restricted) return presentRequest(nativeId, request);
    const server = record(request.mcp_server);
    const toolName = typeof request.tool_name === 'string' ? request.tool_name : '';
    const action = verified && server.name === workspaceServer && server.source === 'dynamic' &&
      !request.agent_id && restrictedTools.includes(toolName)
      ? workspaceRequest(restricted.profile, toolName.slice(`mcp__${workspaceServer}__`.length), request.input) : undefined;
    const outside = () => void respond(nativeId, request.tool_use_id,
      { behavior: 'deny', message: 'Claude workspace request is outside the verified tool policy' }).catch(fail);
    if (!action) return outside();
    // The worker owns the path policy; what it refuses is never put to the user.
    checking.add(nativeId);
    void workspaceAllowed(restricted.profile, action).then(allowed => {
      if (!checking.delete(nativeId) || closing || exited) return;
      if (allowed) presentRequest(nativeId, request);
      else outside();
    });
  }

  function presentRequest(nativeId: string, request: Frame): void {
    const ask = request.tool_name === 'AskUserQuestion' && object(request.input) ? questions(request.input) : [];
    if (!turn?.nativeActive || interrupt || typeof request.tool_name !== 'string' || !request.tool_name || !object(request.input) ||
        (request.tool_name === 'AskUserQuestion' && !ask.length)) {
      void respond(nativeId, request.tool_use_id, { behavior: 'deny', message: 'Workstation cannot present this permission request' }).catch(fail);
      return;
    }
    const agentId = typeof request.agent_id === 'string' && request.agent_id ? request.agent_id : undefined;
    const approval: Approval = {
      nativeId, toolUseId: request.tool_use_id, background: !!request.agent_id,
      ...(agentId && { agent: agentRuns.get(agentId)?.label ?? agentTasks.get(agentId)?.label ?? agentId }),
      input: request.input, title: approvalTitle(request, request.input), updates: native ? sessionUpdates(request) : [],
      questions: ask, answers: new Map(), step: 0, freeText: false, expiresAt: Date.now() + permissionTimeout,
      timer: setTimeout(() => {
        void refuse(approval, 'Workstation denied this: no answer within the permission timeout').catch(fail);
      }, permissionTimeout).unref(),
    };
    approvals.set(nativeId, approval);
    show(approval);
  }

  function settle(): void {
    if (!turn || turn.nativeActive || closing) return;
    if (turn.steered && [...turn.commands.values()].some(command => command.state !== 'completed' || !command.inResult)) {
      // An acknowledged input can take a later native turn, even when queued_turn_count is 0.
      boundaryTimer ??= setTimeout(() => fail(new Error('Claude did not confirm the steer turn boundary')), receiptTimeout).unref();
      return;
    }
    clearBoundaryTimer();
    if (interrupt && !interrupt.acknowledged) return;
    const aborted = !!interrupt;
    const error = turn.error;
    turn = undefined;
    // A background sub-agent still running reports on after its turn: its frames, its end (subagentTask).
    for (const [id, agent] of agents) if (!agent.background || agent.status !== 'running') agents.delete(id);
    interrupt = undefined;
    clearTimeout(interruptTimer);
    if (error && !aborted) emit({ type: 'prompt_error', errorMessage: error });
    emit({ type: 'agent_settled', aborted });
  }

  function lifecycle(raw: Frame): void {
    if (!turn || typeof raw.command_uuid !== 'string') return;
    const command = turn.commands.get(raw.command_uuid);
    if (!command) return;
    // 2.1.319 emits queued/started/completed for each UUID. An absorbed command
    // can complete before its result, while a standalone command completes after it.
    if (raw.state === 'queued' && command.state === 'sent') {
      command.state = 'queued';
      if (command.receipt) {
        clearTimeout(command.receipt.timer);
        command.receipt.resolve();
        command.receipt = undefined;
      }
    } else if (raw.state === 'started' && command.state === 'queued') {
      if (!turn.nativeActive && interrupt) {
        fail(new Error('Claude started a queued steer after interrupt'));
        return;
      }
      command.state = 'started';
      turn.nativeActive = true;
      turn.canSteer = true;
      clearBoundaryTimer();
      command.onStart?.();
      command.onStart = undefined;
    } else if (raw.state === 'completed' && command.state === 'started') {
      command.state = 'completed';
      settle();
    }
  }

  function result(raw: Frame, current: Turn): void {
    if (current.steered) {
      const ids = Array.isArray(raw.user_message_uuids) ? raw.user_message_uuids : [];
      let matched = false;
      for (const id of ids) {
        const command = typeof id === 'string' ? current.commands.get(id) : undefined;
        if (command && !command.inResult && (command.state === 'started' || command.state === 'completed')) {
          command.inResult = true;
          matched = true;
        }
      }
      if (!matched) {
        fail(new Error('Claude result did not identify the active user input'));
        return;
      }
    }
    current.nativeActive = false;
    current.canSteer = false;
    flushReply();
    if (Array.isArray(raw.permission_denials)) {
      for (const item of raw.permission_denials) {
        const { tool_name, tool_use_id } = record(item);
        if (typeof tool_name === 'string' && tool_name) endTool(tool_use_id, `claude 拒绝了 ${tool_name}`, true);
      }
    }
    // Tool and approval lifetimes follow the native result, even between two
    // native turns that belong to the same Workstation turn.
    tools.clear();
    for (const approval of approvals.values()) {
      if (approval.background) void refuse(approval, 'The foreground turn ended before approval').catch(fail);
      else drop(approval);
    }
    if (raw.is_error === true || (typeof raw.subtype === 'string' && raw.subtype !== 'success')) {
      const errors = Array.isArray(raw.errors) ? raw.errors.filter(error => typeof error === 'string').join('\n') : '';
      const message = typeof raw.result === 'string' && raw.result ? raw.result : errors || String(raw.subtype ?? 'Claude 运行失败。');
      current.error ??= message.slice(0, 2000);
    }
    // result.modelUsage and total_cost_usd are the session's running totals (sub-agents included, continued across a
    // --resume), never added up; an errored result reporting zeros keeps the last ones.
    usage.reportContextWindow(raw.modelUsage, model);
    usage.reportTotals(raw);
    emitUsage();
    requestContextUsage();
    settle();
  }

  function frame(raw: Frame): void {
    if (typeof raw.session_id === 'string' && raw.session_id !== input.id) {
      if (raw.type === 'result' || (raw.type === 'system' && raw.subtype === 'init')) {
        fail(new Error('Claude returned a different native session ID'));
      }
      return;
    }
    if (raw.type === 'control_request' && typeof raw.request_id === 'string' && raw.request_id) {
      const request = record(raw.request);
      if (request.subtype === 'can_use_tool') approveRequest(raw.request_id, request);
      else void write({ type: 'control_response', response: { subtype: 'error', request_id: raw.request_id, error: 'Unsupported host request' } }).catch(fail);
      return;
    }
    if (raw.type === 'control_cancel_request' && typeof raw.request_id === 'string') {
      const approval = approvals.get(raw.request_id);
      if (approval) drop(approval);
      checking.delete(raw.request_id);
      return;
    }
    if (raw.type === 'control_response') {
      const response = record(raw.response);
      const request = typeof response.request_id === 'string' ? taskRequests.get(response.request_id) : undefined;
      if (request) {
        if (response.subtype === 'success') request.finish(undefined, record(response.response));
        else request.finish(new Error(typeof response.error === 'string' && response.error ? response.error.slice(0, 500) : 'Claude refused the task request'));
        return;
      }
      if (usageRequest && usageRequest.id === response.request_id) {
        if (response.subtype !== 'success') return usageRequest.failed();
        clearTimeout(usageRequest.timer);
        usageRequest = undefined;
        receiveContextUsage(record(response.response));
        return;
      }
      if (optionRequest && optionRequest.id === response.request_id) {
        if (response.subtype === 'success') optionRequest.finish(undefined, record(response.response));
        else optionRequest.finish(new Error('Claude refused the option request'));
        return;
      }
      if (interrupt && response.request_id === interrupt.id) {
        if (response.subtype === 'success') {
          interrupt.acknowledged = true;
          settle();
        } else if (response.subtype === 'error') {
          interrupt = undefined;
          clearTimeout(interruptTimer);
          emit({ type: 'prompt_error', errorMessage: typeof response.error === 'string' ? response.error.slice(0, 2000) : 'Claude 拒绝了停止请求。' });
          settle();
        }
      }
      return;
    }
    // A sub-agent's frames: one of the turn's, or a background one that outlived its turn.
    const followed = (id: unknown): id is string => typeof id === 'string' && (Boolean(turn) || agents.get(id)?.background === true);
    if (raw.parent_tool_use_id) {
      // A known agent's frame is its run's, whichever call it names (a woken one's name the call that woke it, or the
      // Agent call of an earlier runtime); without its id, a call that woke it stands for it.
      const own = typeof raw.agent_id === 'string' ? agentRuns.get(raw.agent_id)?.toolCallId : undefined;
      const parent = typeof raw.parent_tool_use_id === 'string' ? own ?? messagedBy(raw.parent_tool_use_id) ?? raw.parent_tool_use_id : undefined;
      if (followed(parent)) subagentFrame(parent, raw);
      return;
    }
    if (raw.type === 'system' && raw.subtype === 'background_tasks_changed') taskLevel(raw);
    // Claude compacted the context (its /compact, or automatically within a turn): a notice row marks it (#328).
    if (raw.type === 'system' && raw.subtype === 'compact_boundary') emit({ type: 'message_end', message: compactionNotice() });
    if (raw.type === 'system' && typeof raw.task_id === 'string' && raw.task_id) {
      if (raw.subtype === 'task_started') nativeTasks.add(raw.task_id);
      if (raw.subtype === 'task_notification') {
        nativeTasks.delete(raw.task_id);
        leveled.delete(raw.task_id);
      }
      // The run a task event belongs to: its agent's first run (a woken agent's events name the call that woke it), else
      // the call it names, or for a later event (task_updated names none) its task's.
      const named = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : agentTasks.get(raw.task_id)?.toolCallId;
      let run = agentRuns.get(raw.task_id);
      if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
        if (run) wakeAgent(run, named, raw);
        else if (named) {
          agentRuns.set(raw.task_id, run = { toolCallId: named, label: agentLabel(raw) });
          if (agentRuns.size > agentRunMemory) agentRuns.delete(agentRuns.keys().next().value!);
          // SendMessage woke an agent this runtime never saw start: its card is the agent's, never one of SendMessage.
          if (tools.get(named)?.toolName === 'SendMessage') {
            run.card = { toolName: 'Agent', background: raw.is_backgrounded === true, status: 'running', toolCount: 0, tools: new Map(),
              agentId: raw.task_id };
            agents.set(named, run.card);
          }
        }
      }
      const parent = run?.toolCallId ?? named;
      if (followed(parent)) subagentTask(parent, raw);
      shellTask(raw);
      agentTask(raw);
    }
    if (raw.type === 'system' && raw.subtype === 'init') {
      if (restricted) {
        if (raw.session_id !== input.id || !confirmsRestrictedClaude(raw, restricted.profile)) {
          fail(new Error('Claude 未确认受限权限档的工具清单。'));
          return;
        }
        verified = true;
      } else if (!native) {
        // The point's echo: a removed tool listed, or another mode in the launch's first init frame, ends the session; a
        // later change of mode (Claude entering plan mode, say) leaves the point unconfirmed, as below.
        const wrong = claudeEchoMismatches(compiled.expect, raw);
        if (wrong.some(item => item !== 'permissionMode') || (!echoed && wrong.length)) {
          fail(new Error(`Claude 未按下发的权限启动（${wrong.join('、')}）。`));
          return;
        }
        echoed = true;
      }
      reportModel(raw.model);
      if (Array.isArray(raw.slash_commands)) {
        const skills: unknown[] = Array.isArray(raw.skills) ? raw.skills : [];
        listed = claudeCommands(sessionCommands(raw.slash_commands.map((name: unknown) => ({ name, source: skills.includes(name) ? 'skill' : 'command' }))),
          Array.isArray(raw.terminal_slash_commands) ? raw.terminal_slash_commands : []);
      }
      askUsage = summaryUsage(raw.claude_code_version);
    } else if (restricted && !verified && (raw.type === 'result' || raw.type === 'assistant')) {
      fail(new Error('Claude 未确认受限权限档已启用。'));
      return;
    }
    if (raw.type === 'system' && (raw.subtype === 'init' || raw.subtype === 'status') &&
        typeof raw.permissionMode === 'string' && raw.permissionMode !== mode) {
      verified = false;
      if (restricted) { fail(new Error('Claude 超出了受限权限档。')); return; }
    }
    if (raw.type === 'system' && raw.subtype === 'init') wake();
    if (raw.type === 'command_lifecycle') return lifecycle(raw);
    if (!turn?.nativeActive) return;
    if (raw.type === 'stream_event') {
      stream(record(raw.event));
    } else if (raw.type === 'assistant') {
      const message = record(raw.message);
      reportModel(message.model);
      // The frames of one request share its message id; an assistant frame carries a placeholder output count.
      usage.reportUsage(message.usage, message);
      held.push(...thinkingContent(message.content, raw.thinking_duration_ms));
      const content = textContent(message.content);
      if (content.length) finishReply(content);
      // Thinking before a call, with no text between: a reply of its own, before the call.
      else if (held.length && hasToolUse(message.content)) finishReply([]);
      startTools(message.content);
    } else if (raw.type === 'user' && raw.isReplay !== true) {
      const content = record(raw.message).content;
      if (!Array.isArray(content)) return;
      for (const item of content) {
        const block = record(item);
        if (block.type === 'tool_result') endTool(block.tool_use_id, block.content, block.is_error === true);
      }
    } else if (raw.type === 'tool_progress' && typeof raw.elapsed_time_seconds === 'number' &&
        Number.isFinite(raw.elapsed_time_seconds) && raw.elapsed_time_seconds >= 0) {
      updateTool(raw.tool_use_id, `已运行 ${raw.elapsed_time_seconds} 秒`);
    } else if (raw.type === 'system' && raw.subtype === 'task_progress' && typeof raw.description === 'string' && raw.description) {
      updateTool(raw.tool_use_id, raw.description);
    } else if (raw.type === 'system' && raw.subtype === 'permission_denied' && typeof raw.tool_name === 'string') {
      const reason = raw.decision_reason_type ?? raw.decision_reason_code;
      const message = `claude 拒绝了 ${raw.tool_name}${typeof reason === 'string' ? `：${reason}` : ''}`;
      emit({ type: 'extension_error', errorMessage: message.slice(0, 2000) });
      endTool(raw.tool_use_id, message, true);
    } else if (raw.type === 'result') {
      result(raw, turn);
    }
  }

  child.stdin.on('error', error => { if (!closing) fail(error); });
  child.stdout.on('error', fail);
  child.once('error', error => { failure ??= error; });
  // The frames report the exit once stdout caught up (every record of the dead process went through frame()).
  function exitReported(): void {
    const { code, signal } = exitStatus ?? { code: null, signal: null };
    exited = true;
    clearTimeout(stopTimer);
    clearTimeout(killTimer);
    clearTimeout(interruptTimer);
    clearTimeout(usageRequest?.timer);
    usageRequest = undefined;
    clearBoundaryTimer();
    const error = failure ?? (!closing && (code !== 0 || turn) ? new Error(`Claude exited (${signal ?? code})`) : undefined);
    optionRequest?.finish(error ?? new Error('Claude exited before acknowledging the option'));
    rejectReceipts(error ?? new Error('Claude exited before acknowledging the steer'));
    if (!closing) flushReply();
    tools.clear();
    for (const approval of approvals.values()) drop(approval);
    if (restricted) void restricted.dispose().finally(() => { if (started) input.onExit(error); });
    else if (started) input.onExit(error);
  }
  try { await once(child, 'spawn'); }
  catch (error) { await restricted?.dispose(); throw error; }
  // A soft point (按需确认, 防误操作, …) takes effect once Claude echoes the mode it was launched in; its rules are not
  // echoed (the page says Claude enforces what was sent), the tools a deny removed are checked in each init frame.
  if (!native && !restricted) {
    try {
      input.authorizePermissionApplication?.();
      const unconfirmed = () => { verified = false; };
      await configureOption({ subtype: 'set_permission_mode', mode }, unconfirmed, reply => {
        if (reply.mode !== mode) {
          unconfirmed();
          throw new Error('Claude did not echo the requested permission mode');
        }
        verified = true;
      });
      if (closing || exited || !verified) throw new Error('Claude permission mode is no longer confirmed');
      input.authorizePermissionApplication?.();
    } catch (error) {
      if (!exited) {
        close();
        await frames.exited;
      }
      throw error;
    }
  }
  // Claude streams no thinking text in this mode unless the session asks for summaries (they cost nothing more); a
  // release that does not know the request refuses it, and the session runs on without them.
  try {
    await configureOption({ subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' }, () => {});
  } catch (error) {
    if (closing || exited) {
      if (!exited) await frames.exited;
      throw error;
    }
    console.warn(`[claude] thinking summaries not requested: ${error instanceof Error ? error.message : String(error)}`);
  }
  started = true;

  function echoUser(summary: ReturnType<typeof userInput>['summary']): void {
    const content = typeof summary === 'string' ? summary : summary.map(block => block.type === 'image' ? keepImage(block, save) : block);
    emit({ type: 'message_end', message: { role: 'user', content, timestamp: Date.now() } });
  }

  return {
    // The launch's point once Claude confirmed it; 全部放行 is not checked (bypassPermissions, as dev.30).
    access: () => closing || exited ? undefined : native ? allowAll : verified ? access : undefined,
    permissionsBusy: () => nativeTasks.size > 0,
    commands: async () => closing || exited ? undefined : listed,
    options: () => ({ model: model ? { id: model } : undefined, effort, busy: Boolean(turn || interrupt || approvals.size || optionRequest) }),
    async configure(picks) {
      if (picks.model) {
        const reply = await configureOption({ subtype: 'set_model', model: picks.model.id }, () => { model = undefined; effort = undefined; });
        model = label(reply.model);
        // A model switch can change native per-model effort. The reply reports only the model.
        effort = undefined;
      }
      if (picks.effort) {
        await configureOption({ subtype: 'apply_flag_settings', settings: { effortLevel: picks.effort } }, () => { effort = undefined; });
        effort = picks.effort;
      }
    },
    async prompt(text, images = []) {
      if (turn) throw new Error('Claude is already processing a prompt');
      if (closing || exited || !child.stdin.writable) throw new Error('Claude process is closed');
      const { frame, summary } = userInput(text, images);
      turn = {
        commands: new Map([[frame.uuid, { state: 'sent', inResult: false }]]),
        nativeActive: true, canSteer: false, steered: false,
      };
      const sent = write(frame);
      emit({ type: 'agent_start' });
      echoUser(summary);
      await sent.catch(error => { fail(error); throw error; });
    },
    async deliver(text, mode, images = []) {
      if (mode !== 'steer') throw new Error('Claude does not support native followUp delivery');
      if (closing || exited || !child.stdin.writable) throw new Error('Claude process is closed');
      // A result names the inputs its turn took in; a turn of Claude's own has none to name a steer against.
      if (turn?.own) throw new DeliveryRefused('claude-self-started', 'Claude started this turn by itself; it takes no message until it ends.');
      // Claude takes a steer once it reports the turn's command started, and not while it stops one.
      if (!turn?.canSteer || interrupt) throw new DeliveryRefused('claude-steer-not-ready', 'Claude cannot take a message at this point of the turn.');
      const { frame, summary } = userInput(text, images);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => fail(new Error('Claude did not acknowledge the steer')), receiptTimeout).unref();
      turn.steered = true;
      turn.commands.set(frame.uuid, { state: 'sent', inResult: false, onStart: () => echoUser(summary), receipt: { resolve, reject, timer } });
      const sent = write(frame).catch(error => {
        if (!closing && !exited) fail(error);
        throw error;
      });
      await Promise.all([sent, promise]);
    },
    async taskOutput(taskId) {
      const reply = await taskRequest({ subtype: 'get_task_output', task_id: taskId });
      return { output: typeof reply.output === 'string' ? reply.output : '', totalBytes: count(reply.total_bytes) ? reply.total_bytes : 0,
        truncated: reply.truncated === true };
    },
    async stopTask(taskId) {
      // Claude settles the task itself: its task_updated and task_notification report the end (shellTask).
      await taskRequest({ subtype: 'stop_task', task_id: taskId });
    },
    async backgroundAgent(toolCallId) {
      // Its move is reported as its task's task_updated (is_backgrounded), which agentTask and subagentTask follow.
      const reply = await taskRequest({ subtype: 'background_tasks', tool_use_id: toolCallId });
      return reply.backgrounded === true;
    },
    async abort() {
      if (!turn || interrupt || closing || exited) return;
      if (!turn.nativeActive) {
        // A plain interrupt in this gap can stop background work. We have no
        // recorded way to retract a queued user command without an active turn.
        if ([...turn.commands.values()].some(command => !command.inResult)) {
          fail(new Error('Claude cannot confirm cancellation of a queued steer'));
        }
        return;
      }
      interrupt = { id: randomUUID(), acknowledged: false };
      interruptTimer = setTimeout(() => fail(new Error('Claude interrupt timed out')), receiptTimeout).unref();
      await write({ type: 'control_request', request_id: interrupt.id, request: { subtype: 'interrupt', spare_background_tasks: true } })
        .catch(error => { fail(error); throw error; });
    },
    async answer(id, value) {
      const approval = [...approvals.values()].find(candidate => candidate.dialogId === id);
      if (!approval || interrupt || closing || exited) throw new Error('Claude permission request is no longer pending');
      if (Date.now() >= approval.expiresAt) {
        await refuse(approval, 'Workstation denied this: no answer within the permission timeout');
        throw new Error('Claude permission request expired');
      }
      if (value.cancelled === true) return refuse(approval, 'The user denied this in Workstation');
      if (typeof value.value !== 'string') throw new Error('Invalid Claude permission answer');
      const selected = value.value;
      const question = approval.questions[approval.step];
      if (!question) {
        if (selected === deny) return refuse(approval, 'The user denied this in Workstation');
        if (selected === allowOnce) return decide(approval, { behavior: 'allow', updatedInput: approval.input, decisionClassification: 'user_temporary' });
        if (selected === allowSession && approval.updates.length) return decide(approval, {
          behavior: 'allow', updatedInput: approval.input, updatedPermissions: approval.updates, decisionClassification: 'user_permanent',
        });
        throw new Error('Invalid Claude permission option');
      }
      if (!question.multi && !approval.freeText && !question.options.has(selected)) {
        if (selected !== question.other) throw new Error('Invalid Claude question option');
        closeDialog(approval);
        approval.freeText = true;
        show(approval);
        return;
      }
      const answer = question.multi ? selected.split(/[,，]/).map(item => item.trim()).filter(Boolean).join(', ')
        : approval.freeText ? selected.trim() : question.options.get(selected);
      if (answer === undefined) throw new Error('Invalid Claude question option');
      approval.answers.set(question.text, answer);
      if (++approval.step < approval.questions.length) {
        closeDialog(approval);
        approval.freeText = false;
        show(approval);
        return;
      }
      await decide(approval, {
        behavior: 'allow', updatedInput: { ...approval.input, answers: Object.fromEntries(approval.answers) }, decisionClassification: 'user_temporary',
      });
    },
    close,
  };
}

type SelectClaude = () => string | undefined | Promise<string | undefined>;

/** `select` finds the Claude CLI: the station passes its Harness lookup (harnesses.ts). */
export function createClaudeAdapter(select: SelectClaude): Adapter {
  return {
    async accessCapability(cwd, requested, stateDir) {
      return claudeAccessCapability(cwd, requested, stateDir, await select() ?? '');
    },
    available: async () => !!await select(),
    async catalog(cwd) {
      const executable = await select();
      return executable ? probeClaudeCatalog(executable, cwd, childEnv()) : null;
    },
    async commands(cwd) {
      const executable = await select();
      return executable ? probeClaudeCommands(executable, cwd, childEnv()) : null;
    },
    start: input => start(input, select),
  };
}
