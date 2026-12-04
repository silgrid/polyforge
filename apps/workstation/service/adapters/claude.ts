import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DeliveryRefused } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';
import { label } from '../harness-options.ts';
import type { PermissionProfile } from '../permissions.ts';
import { claudeTranscript } from './claude-fork.ts';
import { claudeOptionArgs, probeClaudeCatalog } from './claude-options.ts';
import { claudeSubagentArgs, readClaudeSubagents } from './claude-subagents.ts';
import { claudePermissionCapability, confirmsRestrictedClaude, prepareRestrictedClaude } from './claude-restricted.ts';
import { workspaceAllowed, workspaceRequest, workspaceServer, workspaceToolNames } from './claude-workspace-mcp.mjs';
import { LineSplitter } from '../pi-extensions/common.ts';
import { harnessLaunch, withMiseShims } from '../mise-shims.ts';
import { argumentDiff, boundToolResult, subagentArgsBudget, toolArgs } from '../tool-projection.ts';
import { keepImage, maxToolImages, toolImages } from '../history-images.ts';
import type { RawImage } from '../history-images.ts';
import { usageStats } from '../tool-projection.ts';
import type { UsageCategory, UsageStats } from '../tool-projection.ts';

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
const usageParts = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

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
};
const subagentToolMemory = 32;
const subagentToolsShown = 12;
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

function childEnv(): NodeJS.ProcessEnv {
  // Claude's tools find the owner's mise toolchains first (mise-shims.ts).
  const env = withMiseShims(process.env);
  // Keep the operator's native Claude settings and login in the default ~/.claude. Service credentials stay in the service.
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE', 'NODE_ENV', 'TMUX', 'TMUX_PANE',
    'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) delete env[name];
  return env;
}

async function start(input: RuntimeInput, select: SelectClaude): Promise<Runtime> {
  if (!uuid.test(input.id)) throw new Error('Claude requires the workstation session UUID');
  const profile = input.permissionProfile;
  const restrictedProfile = profile === 'workspace' || profile === 'read-only' ? profile : undefined;
  if (profile !== undefined && profile !== 'confirm' && !restrictedProfile) throw new Error('Unsupported Claude permission profile');
  if (profile) input.authorizePermissionApplication?.();
  const selected = await select();
  const restricted = restrictedProfile ? await prepareRestrictedClaude(input, restrictedProfile, selected ?? '') : undefined;
  const executable = restricted?.bin ?? selected;
  if (!executable) throw new Error('Claude executable not found.');
  const cwd = restricted?.cwd ?? input.cwd;
  const env = restricted?.env ?? childEnv();
  // Claude owns the transcript under its native config. A launch with no transcript (a session closed before its first
  // prompt, say) still uses --session-id.
  const resume = restricted ? restricted.transcript : (await claudeTranscript(input.id))?.size ? input.id : undefined;
  try {
    if (input.resumeAt !== undefined && !resume) throw new Error('A truncating resume needs a Claude transcript');
    if (profile) input.authorizePermissionApplication?.();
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
    // 设置 → Harness → 子代理 (claude-subagents.ts), read at each start. A restricted profile has no Agent tool (`--tools ''`).
    ...(restricted ? [] : claudeSubagentArgs(readClaudeSubagents())),
    '--permission-mode', profile ? 'default' : 'bypassPermissions',
    '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    resume ? '--resume' : '--session-id', resume ?? input.id,
    ...(input.resumeAt !== undefined ? ['--resume-session-at', input.resumeAt] : []),
    ...(restricted?.args ?? []),
  ]);
  const child = spawn(launch.command, launch.args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });

  let started = false;
  let closing = false;
  let exited = false;
  let failure: Error | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const lines = new LineSplitter(maxFrame);
  let turn: Turn | undefined;
  let boundaryTimer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: { id: string; acknowledged: boolean } | undefined;
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let permissionProfile: PermissionProfile | undefined;
  const restrictedTools: readonly string[] = restricted ? workspaceToolNames(restricted.profile) : [];
  let confirmSelected = false;
  let optionRequest: { id: string; finish: (error?: Error, value?: Frame) => void } | undefined;
  let replyAt = 0;
  const blocks = new Map<number, string>();
  const tools = new Map<string, ToolCall>();
  const agents = new Map<string, Subagent>();
  const approvals = new Map<string, Approval>();
  // Restricted requests the file worker is still checking, by native id: a cancel drops one before its dialog.
  const checking = new Set<string>();
  const nativeTasks = new Set<string>();
  const shellTasks = new Map<string, ShellTask>();
  // Claude's `local_agent` tasks by task id: what the agent was asked to do, and whether it runs in the background.
  const agentTasks = new Map<string, { label: string; background: boolean }>();
  // Background work that ended since Claude's last turn began: Claude follows its end up with a turn of its own, which
  // opens with these notice rows (wake below). A prompt's turn takes them in instead.
  let wakes: Frame[] = [];
  let usedTokens: number | undefined;
  let contextWindow: number | undefined;
  // The latest top-level request's usage, keyed by its message id: its frames report the output count as it grows.
  let step: { id?: string; parts: Record<string, number> } = { parts: {} };
  let totals: UsageStats['totals'];
  let autoCompact: number | false | undefined;
  let categories: UsageCategory[] | undefined;
  let askUsage = false;
  let usageRequest: { id: string; timer: ReturnType<typeof setTimeout>; failed: () => void } | undefined;
  const emit = (event: Frame) => input.onEvent(event);
  /** Keeps an image with the session's history (RuntimeInput.saveImage), when the host offers it. */
  const save = input.saveImage && ((image: RawImage) => input.saveImage!(image));

  function write(frame: Frame): Promise<void> {
    if (closing || exited || !child.stdin.writable) return Promise.reject(new Error('Claude process is closed'));
    return new Promise((accept, reject) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`, error => error ? reject(error) : accept());
    });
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
    rejectReceipts(failure ?? new Error('Claude closed before acknowledging the steer'));
    for (const approval of approvals.values()) drop(approval);
    child.stdin.end();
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

  function assistant(content: TextBlock[]): Frame {
    return { role: 'assistant', content, timestamp: replyAt || Date.now(), api: 'claude-code', provider: 'claude', ...(model ? { model } : {}) };
  }

  function finishReply(content: TextBlock[]): void {
    if (content.length) emit({ type: 'message_end', message: assistant(content) });
    blocks.clear();
    replyAt = 0;
  }

  function flushReply(): void {
    if (blocks.size) finishReply([...blocks].sort(([a], [b]) => a - b)
      .flatMap(([, text]) => text ? [{ type: 'text', text }] : []));
  }

  function reportModel(value: unknown) {
    const reported = label(value);
    // `<synthetic>` marks a reply Claude made up itself (an API error, say): no model answered it.
    if (!reported || reported === '<synthetic>') return;
    if (model && model !== reported) effort = undefined;
    model = reported;
  }

  function stream(event: Frame): void {
    if (event.type === 'message_start') {
      flushReply();
      reportModel(record(event.message).model);
      reportUsage(record(event.message).usage, event.message);
      return;
    }
    if (event.type === 'message_delta') {
      reportUsage(event.usage);
      return;
    }
    const index = event.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 10_000) return;
    const block = record(event.content_block);
    if (event.type === 'content_block_start' && block.type === 'text') {
      if (!replyAt) {
        replyAt = Date.now();
        emit({ type: 'message_start', message: assistant([]) });
      }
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
      emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: input });
    }
  }

  function emitAgent(parentId: string): void {
    const agent = agents.get(parentId);
    if (!agent) return;
    const result = agent.summary ?? agent.lastText;
    emit({ type: 'subagent_update', toolCallId: parentId, toolName: agent.toolName, agent: {
      status: agent.status, toolCount: agent.toolCount, tools: [...agent.tools.values()].slice(-subagentToolsShown),
      ...(result ? { result } : {}), ...(agent.background ? { background: true } : {}),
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
    if (!task.background) return;
    reportShellTask(taskId, task, status);
    // A stopped task is marked notified when it is killed: Claude follows only an end of its own up (pi-web shellTask).
    if (status !== 'stopped') {
      const seconds = ((Date.now() - task.startedAt) / 1000).toFixed(1);
      wakeNotice('bg-task', `Background task \`${taskId}\` ${status}\n${task.kind === 'monitor' ? 'monitor' : 'command'}: ${task.label} · duration ${seconds}s`);
    }
  }

  /** A background `local_agent` task: its end, unless stopped, is followed up as a background shell task's is. */
  function agentTask(raw: Frame): void {
    const taskId = raw.task_id as string;
    if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
      const call = typeof raw.tool_use_id === 'string' ? tools.get(raw.tool_use_id) : undefined;
      const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
      agentTasks.set(taskId, { label: text(raw.description) || text(record(call?.input).description) || taskId,
        background: raw.is_backgrounded === true });
      return;
    }
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    if (raw.subtype === 'task_updated' && record(raw.patch).is_backgrounded === true) agent.background = true;
    if (raw.subtype !== 'task_notification') return;
    agentTasks.delete(taskId);
    const status = shellTaskStatus(raw.status ?? 'completed');
    if (agent.background && (status === 'completed' || status === 'failed')) {
      wakeNotice('subagent', `Background agent \`${taskId}\` ${status}: ${agent.label}`);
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
    for (const message of notices) emit({ type: 'message_end', message });
  }

  function reportShellTask(taskId: string, task: ShellTask, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    emit({ type: 'background_task', taskId, kind: task.kind, label: task.label, status, startedAt: task.startedAt,
      ...(task.toolCallId ? { toolCallId: task.toolCallId } : {}) });
  }

  function subagent(parentId: string): Subagent | undefined {
    let agent = agents.get(parentId);
    const call = tools.get(parentId);
    if (!agent && call) {
      agent = { toolName: call.toolName, background: false, status: 'running', toolCount: 0, tools: new Map() };
      agents.set(parentId, agent);
    }
    return agent;
  }

  function subagentFrame(parentId: string, raw: Frame): void {
    const user = raw.type === 'user' && raw.isReplay !== true;
    const content = record(raw.message).content;
    if ((raw.type !== 'assistant' && !user) || !Array.isArray(content) || (!agents.has(parentId) && !tools.has(parentId))) return;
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
      emitAgent(parentId);
    } else if (raw.subtype === 'task_notification') {
      const agent = agents.get(parentId);
      if (!agent) return;
      // One reading of a task's end with the wake notice's (agentTask): a status it does not name is completed.
      const status = shellTaskStatus(raw.status ?? 'completed');
      agent.status = status && status !== 'running' ? status : 'stopped';
      if (typeof raw.summary === 'string' && raw.summary.trim()) agent.summary = raw.summary.trim().slice(0, subagentTextLimit);
      const uses = record(raw.usage).tool_uses;
      if (count(uses)) agent.toolCount = Math.max(agent.toolCount, uses);
      emitAgent(parentId);
    }
  }

  // The context window holds the latest request: its input, both cache parts and the reply. The frames of one request
  // share its message id; its assistant frames carry a placeholder output count, message_delta (no message) the real one.
  function reportUsage(value: unknown, message?: unknown): void {
    const usage = record(value);
    // A report that counts nothing (a reply Claude made up itself) leaves the context as it was.
    if (!usageParts.some(key => { const part = usage[key]; return count(part) && part > 0; })) return;
    if (message !== undefined) {
      const id = record(message).id;
      if (typeof id !== 'string' || !id || id !== step.id) step = { id: typeof id === 'string' && id ? id : undefined, parts: {} };
    }
    for (const key of usageParts) {
      const part = usage[key];
      if (count(part)) step.parts[key] = key === 'output_tokens' ? Math.max(step.parts[key] ?? 0, part) : part;
    }
    const parts = Object.values(step.parts);
    if (parts.length) usedTokens = parts.reduce((sum, part) => sum + part, 0);
  }

  function reportContextWindow(value: unknown): void {
    const models = record(value);
    const names = Object.keys(models);
    const entry = record(model && Object.hasOwn(models, model) ? models[model] : names.length === 1 ? models[names[0]] : undefined);
    if (count(entry.contextWindow) && entry.contextWindow > 0) contextWindow = entry.contextWindow;
  }

  // result.modelUsage is the session's running total per model, sub-agents included, and it continues across a
  // --resume; total_cost_usd is its list-price estimate. Both are totals, never added up. An errored result can
  // report zeros: the last totals stay.
  function reportTotals(raw: Frame): void {
    const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const value of Object.values(record(raw.modelUsage))) {
      const entry = record(value);
      const add = (part: unknown) => count(part) ? part : 0;
      sums.input += add(entry.inputTokens);
      sums.output += add(entry.outputTokens);
      sums.cacheRead += add(entry.cacheReadInputTokens);
      sums.cacheWrite += add(entry.cacheCreationInputTokens);
    }
    const cost = raw.total_cost_usd;
    const priced = typeof cost === 'number' && Number.isFinite(cost) && cost > 0;
    if (!sums.input && !sums.output && !sums.cacheRead && !sums.cacheWrite && !priced) return;
    totals = { ...sums, ...(priced ? { cost } : {}) };
  }

  function emitUsage(): void {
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
    const api = usageParts.map(key => record(reply.apiUsage)[key]).filter(count);
    if (api.length) usedTokens = api.reduce((sum, part) => sum + part, 0);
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
    const base = { type: 'extension_ui_request', id, expiresAt: approval.expiresAt };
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
    const action = permissionProfile === restricted.profile && server.name === workspaceServer && server.source === 'dynamic' &&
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
    const approval: Approval = {
      nativeId, toolUseId: request.tool_use_id, background: !!request.agent_id,
      input: request.input, title: approvalTitle(request, request.input), updates: restricted || confirmSelected ? [] : sessionUpdates(request),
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
    agents.clear();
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
    reportContextWindow(raw.modelUsage);
    reportTotals(raw);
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
    if (raw.parent_tool_use_id) {
      if (typeof raw.parent_tool_use_id === 'string' && turn) subagentFrame(raw.parent_tool_use_id, raw);
      return;
    }
    if (raw.type === 'system' && typeof raw.task_id === 'string' && raw.task_id) {
      if (raw.subtype === 'task_started') nativeTasks.add(raw.task_id);
      if (raw.subtype === 'task_notification') nativeTasks.delete(raw.task_id);
      if (turn && typeof raw.tool_use_id === 'string') subagentTask(raw.tool_use_id, raw);
      shellTask(raw);
      agentTask(raw);
    }
    if (raw.type === 'system' && raw.subtype === 'init') {
      if (restricted) {
        if (raw.session_id !== input.id || !confirmsRestrictedClaude(raw, restricted.profile)) {
          fail(new Error('Claude 未确认受限权限档的工具清单。'));
          return;
        }
        permissionProfile = restricted.profile;
      }
      reportModel(raw.model);
      askUsage = summaryUsage(raw.claude_code_version);
    } else if (restricted && !permissionProfile && (raw.type === 'result' || raw.type === 'assistant')) {
      fail(new Error('Claude 未确认受限权限档已启用。'));
      return;
    }
    if (raw.type === 'system' && (raw.subtype === 'init' || raw.subtype === 'status') &&
        typeof raw.permissionMode === 'string' && raw.permissionMode !== 'default') {
      permissionProfile = undefined;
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
      reportUsage(message.usage, message);
      const content = textContent(message.content);
      if (content.length) finishReply(content);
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

  function readLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // CLI startup notices can be non-JSON.
      return;
    }
    if (object(value)) frame(value);
  }

  child.stdin.on('error', error => { if (!closing) fail(error); });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (closing) return;
    for (const line of lines.next(chunk)) {
      if (closing) return;
      readLine(line);
    }
    if (lines.tooLong && !closing) fail(new Error('Claude frame exceeded workstation read limit'));
  });
  child.stdout.on('error', fail);
  child.once('error', error => { failure ??= error; });
  child.once('close', (code, signal) => {
    const rest = lines.rest();
    if (!closing && rest) readLine(rest);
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
  });
  try { await once(child, 'spawn'); }
  catch (error) { await restricted?.dispose(); throw error; }
  // 按需确认 takes effect once Claude echoes the native default mode it was launched in.
  if (profile === 'confirm') {
    try {
      input.authorizePermissionApplication?.();
      const unconfirmed = () => { permissionProfile = undefined; };
      await configureOption({ subtype: 'set_permission_mode', mode: 'default' }, unconfirmed, reply => {
        if (reply.mode !== 'default') {
          unconfirmed();
          throw new Error('Claude did not echo the requested permission mode');
        }
        confirmSelected = true;
        permissionProfile = 'confirm';
      });
      if (closing || exited || permissionProfile !== 'confirm') throw new Error('Claude permission mode is no longer confirmed');
      input.authorizePermissionApplication?.();
    } catch (error) {
      if (!exited) {
        const stopped = new Promise<void>(resolve => child.once('close', () => resolve()));
        close();
        await stopped;
      }
      throw error;
    }
  }
  started = true;

  function echoUser(summary: ReturnType<typeof userInput>['summary']): void {
    const content = typeof summary === 'string' ? summary : summary.map(block => block.type === 'image' ? keepImage(block, save) : block);
    emit({ type: 'message_end', message: { role: 'user', content, timestamp: Date.now() } });
  }

  return {
    permissionProfile: () => closing || exited ? undefined : permissionProfile,
    permissionsBusy: () => nativeTasks.size > 0,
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
    async permissionCapability(cwd, requested, stateDir) {
      return claudePermissionCapability(cwd, requested, stateDir, await select() ?? '');
    },
    available: async () => !!await select(),
    async catalog(cwd) {
      const executable = await select();
      return executable ? probeClaudeCatalog(executable, cwd, childEnv()) : null;
    },
    start: input => start(input, select),
  };
}
