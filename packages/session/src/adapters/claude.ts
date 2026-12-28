import { claudeDispatch, launchEnvironment, openClaude } from '../driver.ts';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { attachClaude } from '../frame/index.ts';
import { ClaudeContextUsage, claudeReportedModel } from '../parse/index.ts';
import { claudeCommands, label, sessionCommands, usageStats } from '@polyforge/contract';
import type { SessionCommand, UsageCategory, UsageStats } from '@polyforge/contract';
import { CallProgress } from './call-progress.ts';
import { claudeBackgroundWork } from './claude-background-work.ts';
import { compactionNotice, DeliveryRefused, markTurn, modelMissing, roundMark, turnErrorNotice } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';
import { allowAll, compileClaudeSession, sameAccess } from '../access/index.ts';
import type { ClaudePermissionRules } from '../access/index.ts';
import { claudeTranscript } from './claude-fork.ts';
import { claudeAccount, withClaudeSettings } from '../claude-account.ts';
import { claudeOptionArgs, probeClaudeCatalog, probeClaudeCommands } from './claude-options.ts';
import { noteStepProcesses } from '../runtime/proc/procinfo_darwin.ts';
import { claudeSubagentArgs, readClaudeSubagents } from './claude-subagents.ts';
import { withUserBin } from '@polyforge/kernel';
import { sessionRules } from './session-rules.ts';
import { nodeCompileCacheEnv } from '../compile-cache.ts';
import { argumentDiff, boundToolResult } from '../tool-projection.ts';
import { keepImage, maxToolImages, toolImages } from '../history-images.ts';
import type { RawImage } from '../history-images.ts';
import { isRecord, record } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';

type Frame = Record<string, unknown>;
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
  /** Claude started it by itself (wake): it has no input of ours to track a steer against. */
  own?: true;
  error?: string;
  /** When the used-up allowance that failed it resets. */
  resetsAt?: number;
  token?: string;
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

/** A block with only its signature has no text; `durationMs`, Claude's measure of the whole frame, goes to its last block. */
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

/** Claude takes one inline `--settings` object: the point's rules are joined into it and must not drop the subagent env. */
export function withPermissionRules(args: readonly string[], permissions: ClaudePermissionRules | undefined): string[] {
  return permissions ? withClaudeSettings(args, { permissions }) : [...args];
}

function childEnv(): NodeJS.ProcessEnv {
  return launchEnvironment('claude', { kind: 'interactive' }, { ...withUserBin(process.env), ...nodeCompileCacheEnv() });
}

async function start(input: RuntimeInput, select: SelectClaude, state: string): Promise<Runtime> {
  if (!uuid.test(input.id)) throw new Error('Claude requires the workstation session UUID');
  // 全部放行 compiles to the flags and no rule, and nothing of it is checked.
  const access = input.access ?? allowAll;
  const native = sameAccess(access, allowAll);
  const compiled = compileClaudeSession(access);
  const mode = compiled.permissionMode;
  if (!native) input.authorizePermissionApplication?.();
  const executable = await select();
  if (!executable) throw new Error('Claude executable not found.');
  const cwd = input.cwd;
  // Claude owns the transcript under its native config. A launch with no transcript (a session closed before its first
  // prompt, say) still uses --session-id.
  const resume = (await claudeTranscript(input.id))?.size ? input.id : undefined;
  if (input.resumeAt !== undefined && !resume) throw new Error('A truncating resume needs a Claude transcript');
  if (!native) input.authorizePermissionApplication?.();
  const account = claudeAccount(state);
  // By the marker 端口 names this session for a server its tools start.
  const env = { ...(input.dispatch ? launchEnvironment('claude', input.dispatch, process.env)
    : { ...childEnv(), ...input.env, [sessionMarker]: input.id }), ...account.env };
  // Step stderr is for classification only; never expose it to pages.
  // Claude refuses bypassPermissions as root outside a declared sandbox: a host that runs as root has IS_SANDBOX=1 in
  // its station environment, which this child inherits.
  const launch = { command: executable, args: [
    '--include-partial-messages',
    ...claudeOptionArgs(input.requested),
    ...withClaudeSettings(input.dispatch ? claudeDispatch(input.dispatch, cwd) : [
      ...withPermissionRules(claudeSubagentArgs(readClaudeSubagents()), compiled.permissions),
      '--append-system-prompt', sessionRules(input.kind),
      ...compiled.args.slice(0, compiled.args.includes('--settings') ? compiled.args.indexOf('--settings') : undefined),
      ...account.mcpArgs,
    ], account.settings),
    resume ? '--resume' : '--session-id', resume ?? input.id,
    ...(input.resumeAt !== undefined ? ['--resume-session-at', input.resumeAt] : []),
  ] };
  const child = openClaude(launch.command, launch.args, cwd, env, false, !!input.dispatch);
  let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('exit', (code, signal) => { exitStatus = { code, signal }; });
  const frames = attachClaude(child, ({ json, raw }, line) => {
    input.onRecord?.(line);
    if (closing || !json) return; // CLI startup notices can be non-JSON.
    try { frame(raw); } catch (error) { fail(error); }
  }, {
    maxLineBytes: maxFrame,
    log: text => console.warn(`[claude] ${text}`),
    onOverlong: () => { if (!closing) fail(new Error('Claude frame exceeded workstation read limit')); },
    onExit: info => exitReported(info.stderrTail),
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
  // Claude tells a used-up allowance's reset once, not again at each request it refuses until then.
  let limitReset = 0;
  let model: string | undefined;
  let effort: string | undefined;
  // Whether Claude confirmed the point's mode.
  let verified = false;
  // The names the last init frame listed after 「/」 (each turn starts with one), less those the palette never offers
  // (claudeCommands); its skills are among them.
  let listed: SessionCommand[] | undefined;
  let optionRequest: Pending | undefined;
  let replyAt = 0;
  const blocks = new Map<number, string>();
  // The reply's thinking summaries, whole from their assistant frames: they go before its text.
  let held: ThinkingBlock[] = [];
  const thinking = new Set<number>();
  const calls = new CallProgress();
  const tools = new Map<string, ToolCall>();
  const approvals = new Map<string, Approval>();
  const background = claudeBackgroundWork(event => emit(event), tools);
  // The host's control requests Claude has not answered yet, by request id. `refused` is Claude's error reply, `end` every
  // other ending: a failed write, the timeout, the process's end.
  type Pending = {
    id: string;
    timer: ReturnType<typeof setTimeout>;
    receive: (reply: Frame) => void;
    refused: (response: Frame) => void;
    end: (error: Error) => void;
    /** Runs one outcome once: a late or superseded answer finds nothing. */
    settle: (run: () => void) => void;
  };
  const requests = new Map<string, Pending>();

  function controlRequest(request: Frame, o: {
    receive: (reply: Frame) => void; refused: (response: Frame) => void; end: (error: Error) => void;
    timeoutMs: number; timeoutText: string;
  }): Pending {
    const id = randomUUID();
    const pending: Pending = { id, timer: undefined as unknown as ReturnType<typeof setTimeout>, receive: o.receive,
      refused: o.refused, end: o.end, settle: () => {} };
    pending.settle = run => {
      if (!requests.delete(id)) return;
      clearTimeout(pending.timer);
      run();
    };
    pending.timer = setTimeout(() => pending.settle(() => o.end(new Error(o.timeoutText))), o.timeoutMs).unref();
    requests.set(id, pending);
    void write({ type: 'control_request', request_id: id, request }).catch((error: unknown) =>
      pending.settle(() => o.end(error instanceof Error ? error : new Error(String(error)))));
    return pending;
  }

  function endRequests(error: Error): void {
    for (const pending of [...requests.values()]) pending.settle(() => pending.end(error));
  }
  const usage = new ClaudeContextUsage();
  let autoCompact: number | false | undefined;
  let categories: UsageCategory[] | undefined;
  let askUsage = false;
  let usageRequest: Pending | undefined;
  const emit = (event: Frame) => input.onEvent(event);
  const save = input.saveImage && ((image: RawImage) => input.saveImage!(image));

  function write(frame: Frame): Promise<void> {
    if (closing || exited || !child.stdin.writable) return Promise.reject(new Error('Claude process is closed'));
    return frames.write(frame);
  }

  async function configureOption(request: Frame, unconfirmed: () => void, receive?: (value: Frame) => void): Promise<Frame> {
    if (turn || interrupt || optionRequest || approvals.size) throw new Error('Claude session is busy');
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    const done = (run: () => void) => { optionRequest = undefined; run(); };
    optionRequest = controlRequest(request, {
      receive: value => done(() => { try { receive?.(value); resolve(value); } catch (error) { reject(error); } }),
      refused: () => done(() => reject(new Error('Claude refused the option request'))),
      end: error => done(() => { unconfirmed(); reject(error); }),
      timeoutMs: receiptTimeout, timeoutText: 'Claude option request timed out',
    });
    return promise;
  }

  /** Task requests take no turn: they may go any time the process runs, beside a turn or an option request. */
  function taskRequest(request: Frame): Promise<Frame> {
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    controlRequest(request, {
      receive: resolve,
      refused: response => reject(new Error(typeof response.error === 'string' && response.error ? response.error.slice(0, 500) : 'Claude refused the task request')),
      end: reject,
      timeoutMs: receiptTimeout, timeoutText: 'Claude did not answer the task request',
    });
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
    clearBoundaryTimer();
    endRequests(new Error('Claude process closed'));
    rejectReceipts(failure ?? new Error('Claude closed before acknowledging the steer'));
    for (const approval of approvals.values()) drop(approval);
    noteStepProcesses(input.dispatch?.env, child.pid);
    frames.closeInput();
    // Give Claude a chance to flush its transcript before terminating its process group.
    stopTimer = setTimeout(() => {
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 1000);
    }, 2000);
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

  /** Sent once per reply. */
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
      // A thinking block with no words (no summary asked) starts nothing on the page.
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
      background.called(id);
      emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: input });
    }
  }

  /** An `init` starts each of Claude's turns; one with no prompt of ours running is a turn Claude starts by itself. */
  function wake(): void {
    const notices = background.takeWakes();
    if (turn || closing || !started) return;
    turn = { commands: new Map(), nativeActive: true, canSteer: false, steered: false, own: true };
    emit({ type: 'agent_start' });
    // With no notice — an agent waiting on its own work, a reminder — a mark still starts the round on the page.
    for (const message of notices.length ? notices : [roundMark()]) emit({ type: 'message_end', message });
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
    // A newer result supersedes an unanswered request; its late answer finds no request to answer.
    if (usageRequest) { clearTimeout(usageRequest.timer); requests.delete(usageRequest.id); }
    const failed = () => {
      usageRequest = undefined;
      categories = undefined;
      if (!closing && !exited) emitUsage();
    };
    usageRequest = controlRequest({ subtype: 'get_context_usage', detail: 'summary' }, {
      receive: reply => { usageRequest = undefined; receiveContextUsage(reply); },
      refused: failed,
      end: failed,
      timeoutMs: receiptTimeout, timeoutText: 'Claude did not answer the context usage request',
    });
  }

  function receiveContextUsage(reply: Frame): void {
    // Only these: the reply also lists memory files and skills by path.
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
    background.callEnded(toolCallId, isError);
    const diff = isError ? undefined : argumentDiff(toolName, call.input);
    // The host keeps a read picture; the event carries only its reference.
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
    const ask = request.tool_name === 'AskUserQuestion' && isRecord(request.input) ? questions(request.input) : [];
    if (!turn?.nativeActive || interrupt || typeof request.tool_name !== 'string' || !request.tool_name || !isRecord(request.input) ||
        (request.tool_name === 'AskUserQuestion' && !ask.length)) {
      void respond(nativeId, request.tool_use_id, { behavior: 'deny', message: 'Workstation cannot present this permission request' }).catch(fail);
      return;
    }
    const agentId = typeof request.agent_id === 'string' && request.agent_id ? request.agent_id : undefined;
    const approval: Approval = {
      nativeId, toolUseId: request.tool_use_id, background: !!request.agent_id,
      ...(agentId && { agent: background.agentName(agentId) ?? agentId }),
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
    const { token, resetsAt } = turn;
    turn = undefined;
    background.turnEnded();
    interrupt = undefined;
    clearTimeout(interruptTimer);
    if (error && !aborted) {
      const recorded = modelMissing.test(error);
      if (recorded) emit({ type: 'message_end', message: turnErrorNotice(error) });
      emit({ type: 'prompt_error', errorMessage: error, ...(recorded ? { recorded } : {}), ...(resetsAt && { resetsAt }) });
    }
    emit(markTurn({ type: 'agent_settled', aborted }, token));
  }

  function lifecycle(raw: Frame): void {
    if (!turn || typeof raw.command_uuid !== 'string') return;
    const command = turn.commands.get(raw.command_uuid);
    if (!command) return;
    // 2.1.319 emits queued/started/completed for each UUID. An absorbed command
    // can complete before its result, while a standalone command completes after it.
    if (raw.state === 'queued') {
      if (command.state === 'sent') command.state = 'queued';
      if (command.receipt) {
        clearTimeout(command.receipt.timer);
        command.receipt.resolve();
        command.receipt = undefined;
      }
    } else if (raw.state === 'started' && (command.state === 'sent' || command.state === 'queued')) {
      if (!turn.nativeActive && interrupt) {
        fail(new Error('Claude started a queued steer after interrupt'));
        return;
      }
      command.state = 'started';
      turn.nativeActive = true;
      turn.canSteer = true;
      clearBoundaryTimer();
      if (command.receipt) {
        clearTimeout(command.receipt.timer);
        command.receipt.resolve();
        command.receipt = undefined;
      }
      command.onStart?.();
      command.onStart = undefined;
      input.onDeliverable?.();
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
    // Tools and approvals end with the native result, even between two native turns of one Workstation turn.
    tools.clear();
    for (const approval of approvals.values()) {
      if (approval.background) void refuse(approval, 'The foreground turn ended before approval').catch(fail);
      else drop(approval);
    }
    if (raw.is_error === true || (typeof raw.subtype === 'string' && raw.subtype !== 'success')) {
      const errors = Array.isArray(raw.errors) ? raw.errors.filter(error => typeof error === 'string').join('\n') : '';
      const message = typeof raw.result === 'string' && raw.result ? raw.result : errors || String(raw.subtype ?? 'Claude 运行失败。');
      current.error ??= message.slice(0, 2000);
      if (raw.api_error_status === 429 && limitReset > Date.now()) current.resetsAt = limitReset;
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
      else if (request.subtype === 'hook_callback') {
        background.cronLevel(record(request.input).session_crons);
        void respond(raw.request_id, undefined, {}).catch(fail);
      }
      else void write({ type: 'control_response', response: { subtype: 'error', request_id: raw.request_id, error: 'Unsupported host request' } }).catch(fail);
      return;
    }
    if (raw.type === 'control_cancel_request' && typeof raw.request_id === 'string') {
      const approval = approvals.get(raw.request_id);
      if (approval) drop(approval);
      return;
    }
    if (raw.type === 'control_response') {
      const response = record(raw.response);
      const pending = typeof response.request_id === 'string' ? requests.get(response.request_id) : undefined;
      if (pending) {
        if (response.subtype === 'success') pending.settle(() => pending.receive(record(response.response)));
        else pending.settle(() => pending.refused(response));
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
    background.frame(raw, Boolean(turn));
    if (raw.parent_tool_use_id) return;
    if (raw.type === 'system' && raw.subtype === 'compact_boundary') emit({ type: 'message_end', message: compactionNotice() });
    if (raw.type === 'system' && raw.subtype === 'init') {
      reportModel(raw.model);
      if (Array.isArray(raw.slash_commands)) {
        const skills: unknown[] = Array.isArray(raw.skills) ? raw.skills : [];
        listed = claudeCommands(sessionCommands(raw.slash_commands.map((name: unknown) => ({ name, source: skills.includes(name) ? 'skill' : 'command' }))),
          Array.isArray(raw.terminal_slash_commands) ? raw.terminal_slash_commands : []);
      }
      askUsage = summaryUsage(raw.claude_code_version);
    }
    if (raw.type === 'system' && raw.subtype === 'init') wake();
    if (raw.type === 'command_lifecycle') return lifecycle(raw);
    if (raw.type === 'rate_limit_event') {
      const { status, resetsAt } = record(raw.rate_limit_info);
      limitReset = status === 'rejected' && typeof resetsAt === 'number' ? resetsAt * 1000 : 0;
    }
    if (!turn?.nativeActive) return;
    if (raw.type === 'system' && raw.subtype === 'api_retry') {
      // As Pi reports its own. Claude names no end of one: the reply's words, or the turn's end, are it.
      emit({ type: 'auto_retry_start', attempt: raw.attempt, maxAttempts: raw.max_retries });
    } else if (raw.type === 'stream_event') {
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
  // Every record of the dead process went through frame() by now.
  function exitReported(diagnostic: string): void {
    const { code, signal } = exitStatus ?? { code: null, signal: null };
    exited = true;
    clearTimeout(stopTimer);
    clearTimeout(killTimer);
    clearTimeout(interruptTimer);
    clearBoundaryTimer();
    const error = failure ?? (!closing && (code !== 0 || turn) ? new Error(`Claude exited (${signal ?? code})`) : undefined);
    endRequests(error ?? new Error('Claude exited before acknowledging the option'));
    rejectReceipts(error ?? new Error('Claude exited before acknowledging the steer'));
    if (!closing) flushReply();
    tools.clear();
    for (const approval of approvals.values()) drop(approval);
    if (started) input.onExit(error, input.dispatch ? diagnostic : undefined);
  }
  await once(child, 'spawn');
  // A soft point takes effect once Claude confirms its mode. The rules are not echoed: the page says Claude enforces
  // what was sent.
  if (!native) {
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
    // A step has no timer tools. The hook answers nothing, so a turn ends as it would without it.
    if (!input.dispatch) await configureOption({ subtype: 'initialize', hooks: { Stop: [{ hookCallbackIds: ['crons'] }] } }, () => {},
      reply => background.cronLevel(record(reply.work_in_flight).session_cron_list));
  } catch (error) {
    if (closing || exited) {
      if (!exited) await frames.exited;
      throw error;
    }
    console.warn(`[claude] thinking summaries or timers not requested: ${error instanceof Error ? error.message : String(error)}`);
  }
  started = true;

  function echoUser(summary: ReturnType<typeof userInput>['summary']): void {
    const content = typeof summary === 'string' ? summary : summary.map(block => block.type === 'image' ? keepImage(block, save) : block);
    emit({ type: 'message_end', message: { role: 'user', content, timestamp: Date.now() } });
  }

  return {
    // 全部放行 is never checked (it runs as bypassPermissions).
    access: () => closing || exited ? undefined : native ? allowAll : verified ? access : undefined,
    account: account.key,
    permissionsBusy: background.running,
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
    async prompt(text, images = [], turnId) {
      if (turn) throw new Error('Claude is already processing a prompt');
      if (closing || exited || !child.stdin.writable) throw new Error('Claude process is closed');
      const { frame, summary } = userInput(text, images);
      turn = {
        commands: new Map([[frame.uuid, { state: 'sent', inResult: false }]]),
        nativeActive: true, canSteer: false, steered: false, ...(turnId ? { token: turnId } : {}),
      };
      await write(frame).catch(error => { fail(error); throw error; });
      emit({ type: 'agent_start' });
      echoUser(summary);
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
      // Its end comes as Claude's own task events (claude-background-work.ts).
      await taskRequest({ subtype: 'stop_task', task_id: taskId });
    },
    async backgroundAgent(toolCallId) {
      // The move itself comes as a task_updated with is_backgrounded (claude-background-work.ts).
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
      // Validated against the pending request already (host.ts validateAnswer).
      const selected = value.value as string;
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
    async close() { close(); await frames.exited; },
  };
}

type SelectClaude = () => string | undefined | Promise<string | undefined>;

export function createClaudeAdapter(select: SelectClaude, state: string): Adapter {
  async function probe<T>(read: (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<T | null>, cwd: string) {
    const executable = await select();
    if (!executable) return null;
    const { env, settings } = claudeAccount(state);
    return read(executable, withClaudeSettings([], settings), cwd, { ...childEnv(), ...env });
  }
  return {
    account: () => claudeAccount(state),
    // Files 「workspace」 needs Claude Code ≥ 2.1.314, below the supported minimum (minimumHarnessVersions.claude).
    accessCapability: async () => ({ refusal: () => undefined }),
    available: async () => !!await select(),
    taskLaunch: async () => ({ binary: await select() }),
    catalog: cwd => probe(probeClaudeCatalog, cwd),
    commands: cwd => probe(probeClaudeCommands, cwd),
    start: input => start(input, select, state),
  };
}
