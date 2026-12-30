import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { codexEfforts } from '@polyforge/contract';
import type { Catalog } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { groupStopper, PfError, withUserBin } from '@polyforge/kernel';
import { loadSessionDefaults } from '@polyforge/settings/host';
import { allowAll, codexAnswer, codexApproval, codexAsks, codexCommand, codexCommandAsk, codexDecision, codexFileAsk, sameAccess } from '../access/index.ts';
import type { CodexGuard } from '../access/index.ts';
import { codexAccount } from '../codex-account.ts';
import { attachCodex, codexArgs, codexCall, CodexError, codexHandshake, codexLargestContext, codexNoWebSearch } from '../codex-rpc.ts';
import type { CodexFileChange, CodexItem, CodexLimits, CodexParams } from '../codex-rpc.ts';
import { launchEnvironment } from '../driver.ts';
import { projectImageBlocks, toolImages } from '../history-images.ts';
import { CodexFailures, type CodexTurnError } from '../parse/index.ts';
import { noteStepProcesses } from '../runtime/proc/procinfo_darwin.ts';
import { boundToolResult, toolTexts } from '../tool-projection.ts';
import { codexThread, saveCodexThread } from './codex-threads.ts';
import { ASK_IN_REPLY_RULES, sessionRules } from './session-rules.ts';
import { compactionNotice, DeliveryRefused, markTurn, roundMark, turnErrorNotice } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';

type Frame = Record<string, unknown>;
type Turn = { id?: string; token?: string; own?: boolean; compact?: boolean; stopping?: boolean; begun: PromiseWithResolvers<void> };
type Command = { line: string; output: string; bytes: number; startedAt: number; left?: boolean; background?: boolean; stopped?: boolean; over?: boolean;
  ended?: { item: CodexItem; at: number; called?: boolean } };
type Agent = { toolCallId: string; name: string; startedAt: number; status: 'running' | 'completed' | 'failed' | 'stopped'; toolCount: number; result?: string;
  ended?: { called?: boolean } };
type AgentTurn = { id: string; rootTurnId: string; status: keyof typeof statuses };
type Approval = { method: string; threadId: string; answer(choice: 'allow' | 'deny' | 'session'): void };
type Call = { id: string; name: string; args: unknown; diff?: string };
type ModelRow = { model: string; displayName: string; isDefault: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string };

const approvalMs = 30 * 60_000;
const startMs = 60_000;
const answerMs = 5000;
const closeMs = 2000;
const keptOutput = 256 * 1024;
const keptCommands = 32;
const toldOutput = 2000;
const shownOutput = 7000;
const allowSession = '本会话都允许';
const seconds = (from: number, to = Date.now()) => ((to - from) / 1000).toFixed(1);
const statuses = { inProgress: 'running', completed: 'completed', failed: 'failed', interrupted: 'stopped' } as const;

const text = (value: string) => ({ type: 'text', text: value, text_elements: [] });
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const agentName = (path: string) => path.split('/').at(-1)!;

function patch({ kind, diff }: CodexFileChange): string {
  if (kind.type === 'update') return diff;
  const sign = kind.type === 'add' ? '+' : '-';
  return ['@@', ...diff.replace(/\n$/, '').split('\n').map(line => sign + line)].join('\n');
}

function callsOf(item: CodexItem): Call[] {
  const { id } = item;
  switch (item.type) {
    case 'commandExecution': return [{ id, name: 'Bash', args: { command: codexCommand(item.command as string) } }];
    case 'fileChange': return item.changes!.map((change, at) => ({ id: `${id}:${at}`, name: change.kind.type === 'add' ? 'Write' : 'Edit',
      args: { file_path: change.path, ...(change.kind.move_path && { move_path: change.kind.move_path }) }, diff: patch(change) }));
    case 'mcpToolCall': return [{ id, name: `mcp__${item.server}__${item.tool}`, args: item.arguments }];
    case 'webSearch': return [{ id, name: 'WebSearch', args: { query: item.query } }];
    case 'imageView': return [{ id, name: 'Read', args: { file_path: item.path } }];
    default: return [];
  }
}

function resultOf(item: CodexItem): unknown[] {
  if (item.status === 'declined') return [{ type: 'text', text: '没有允许，未执行。' }];
  if (item.type === 'commandExecution') {
    return [{ type: 'text', text: `${item.exitCode ? `Exit code ${item.exitCode}\n` : ''}${item.aggregatedOutput ?? ''}` }];
  }
  const { result, error } = item as { result?: { content: unknown[] } | null; error?: { message: string } | null };
  return item.type !== 'mcpToolCall' ? [] : error ? [{ type: 'text', text: error.message }] : result?.content ?? [];
}

function approvalCard(method: string, params: CodexParams, item: CodexItem | undefined): Frame {
  if (method === codexCommandAsk) {
    return { title: 'Codex 请求运行命令', message: codexCommand((params.command as string | null) ?? ''), always: allowSession,
      ...(params.reason ? { note: params.reason } : {}) };
  }
  if (method === codexFileAsk) {
    return { title: 'Codex 请求改文件', always: allowSession, message: (item?.changes ?? [])
      .map(change => `${[change.path, change.kind.move_path].filter(Boolean).join(' → ')}\n${patch(change)}`).join('\n\n') };
  }
  const { tool_name: tool, tool_params: args } = params._meta as { tool_name: string; tool_params?: unknown };
  return { title: 'Codex 请求使用 MCP 工具', message: `${params.serverName} · ${tool}${args ? `\n${JSON.stringify(args)}` : ''}` };
}

const readModels = async (call: <T>(method: string) => Promise<T>) => (await call<{ data: ModelRow[] }>('model/list')).data;
const effortsOf = (row: ModelRow) => codexEfforts.filter(level => row.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === level));

async function start(input: RuntimeInput, binary: string, accountEnv: Record<string, string>, largestContext: boolean): Promise<Omit<Runtime, 'account'>> {
  const { dispatch } = input;
  const access = input.access ?? allowAll;
  if (!sameAccess(access, allowAll)) input.authorizePermissionApplication?.();
  const guard: CodexGuard = { access, ...(dispatch && { step: dispatch.access ?? {} }), unattended: !!dispatch || input.kind === 'butler', cwd: input.cwd };
  const approval = codexApproval(guard);
  const saved = await codexThread(input.stateDir);
  let threadId = saved?.threadId, kept = saved?.path !== undefined;
  if (input.resumeAt !== undefined && !threadId) throw new Error('A truncating resume needs a Codex thread');

  const env = dispatch ? launchEnvironment('codex', dispatch, process.env)
    : launchEnvironment('codex', { kind: 'interactive', env: { ...input.env, ...accountEnv, [sessionMarker]: input.id } }, withUserBin(process.env));
  const args = dispatch ? codexArgs({ network: dispatch.access?.network ?? 'off' }) : [...codexArgs(), ...(access.network === 'off' ? codexNoWebSearch : []),
    ...(largestContext && !guard.unattended ? codexLargestContext : [])];
  const child = spawn(binary, args, { cwd: input.cwd, env, detached: true, stdio: 'pipe' });
  const stop = groupStopper(child);

  let started = false, closing = false, exited = false;
  let failure: Error | undefined;
  let transcript: string | undefined;
  let stopTimer: NodeJS.Timeout | undefined;
  let turn: Turn | undefined;
  let model: string | undefined, effort: string | undefined;
  let retries = 0;
  let reply: { startedAt: number; text: string } | undefined;
  let thoughts: Frame[] = [];
  let block = 0;
  const failures = new CodexFailures();
  const items = new Map<string, CodexItem>();
  const commands = new Map<string, Command>();
  const agents = new Map<string, Agent>();
  /** The last turn of every sub-agent, those a sub-agent started too: Codex interrupts one thread at a time. */
  const agentTurns = new Map<string, AgentTurn>();
  /** The session's turns the user stopped: a sub-agent that starts late for one of them is stopped too. */
  const stoppedTurns = new Set<string>();
  const approvals = new Map<string, Approval>();
  const steers = new Map<string, () => void>();
  let ended: { kind: 'bg-task' | 'subagent'; line: string }[] = [];
  let telling = false;

  const emit = (event: Frame) => { if (!closing) input.onEvent(event); };

  const rpc = attachCodex(child, { onNotify: notify, onRequest: ask, onLine: line => input.onRecord?.(line) }, {
    log: line => console.warn(`[codex] ${line}`),
    onOverlong: () => fail(new Error('Codex frame exceeded workstation read limit')),
    onExit: ({ code, signal, stderrTail }) => {
      exited = true;
      clearTimeout(stopTimer);
      const error = failure ?? (!closing && (code !== 0 || turn) ? new Error(`Codex exited (${signal || code})`) : undefined);
      closing = true;
      turn?.begun.resolve();
      if (started) input.onExit(error, dispatch ? stderrTail : undefined);
    },
  });

  function close(): void {
    if (closing) return;
    for (const id of approvals.keys()) settle(id, 'deny');
    closing = true;
    noteStepProcesses(dispatch?.env, child.pid);
    rpc.closeInput();
    stopTimer = setTimeout(stop, closeMs);
  }

  function fail(error: unknown): void {
    failure ??= error instanceof Error ? error : new Error(String(error));
    close();
  }

  const assistant = (content: Frame[]): Frame =>
    ({ role: 'assistant', content, timestamp: reply?.startedAt ?? Date.now(), api: 'codex', provider: 'codex', ...(model && { model }) });
  const notice = (message: Frame) => emit({ type: 'message_end', message });

  function startReply(): void {
    if (reply) return;
    emit({ type: 'message_start', message: assistant([]) });
    reply = { startedAt: Date.now(), text: '' };
  }

  function endReply(said = reply?.text): void {
    const content = [...thoughts, ...(said ? [{ type: 'text', text: said }] : [])];
    if (content.length) emit({ type: 'message_end', message: assistant(content) });
    reply = undefined;
    thoughts = [];
    block = 0;
  }

  const update = (type: string, more: Frame = {}) => emit({ type: 'message_update', assistantMessageEvent: { type, contentIndex: block, ...more } });

  function begin(): Turn {
    retries = 0;
    emit({ type: 'agent_start' });
    return turn = { begun: Promise.withResolvers<void>() };
  }

  const openTurn = (content: Frame[]) =>
    rpc.call('turn/start', { threadId, input: content, ...approval, ...(model && { model }), ...(effort && { effort }) });

  /** What Codex answers is this turn's failure; anything else means the process is gone. */
  const refusedTurn = (current: Turn) => (error: unknown) => {
    if (!(error instanceof CodexError)) throw error;
    if (turn === current) finish('failed', { message: error.message, codexErrorInfo: null });
  };

  function finish(status: string, error?: CodexTurnError | null): void {
    const current = turn!;
    turn = undefined;
    endReply();
    settleThread(threadId!);
    for (const [id, command] of commands) {
      if (command.background) continue;
      if (current.stopping && (command.ended || !command.left)) {
        commands.delete(id);
        if (command.ended) continue;
        endCall({ id, name: 'Bash', args: undefined }, [{ type: 'text', text: '已停止' }], true);
        void terminate(id).catch(() => {});
        continue;
      }
      command.background = true;
      if (!command.ended) endCall({ id, name: 'Bash', args: undefined }, [{ type: 'text', text: '命令转到后台继续运行。' }], false);
      reportCommand(id, command, 'running');
    }
    if (error && status === 'failed') {
      const { message: said, resetsAt } = failures.read(error);
      const message = said.slice(0, 2000);
      notice(turnErrorNotice(message, retries));
      emit({ type: 'prompt_error', errorMessage: message, recorded: true, ...(resetsAt && { resetsAt }) });
    }
    steers.clear();
    emit(markTurn({ type: 'agent_settled', aborted: status === 'interrupted' }, current.token));
    current.begun.resolve();
    for (const [id, command] of commands) if (command.ended && !command.over) commandEnded(id, command, command.ended.item, command.ended.at);
    for (const [id, agent] of agents) if (agent.ended) {
      if (current.stopping) agent.ended = undefined;
      else agentEnded(id, agent);
    }
    tell();
  }

  /** Codex starts no turn when a background command or a sub-agent ends, so the host says it: into the running turn, or as one of its own. */
  function tell(): void {
    if (closing || telling || !ended.length) return;
    const told = ended;
    const show = () => {
      ended = ended.slice(told.length);
      for (const { kind, line } of told) notice({ role: 'custom', customType: `polyforge.${kind}-notification`, content: [{ type: 'text', text: line }],
        display: true, timestamp: Date.now() });
    };
    if (!turn) {
      const current = begin();
      current.own = true;
      show();
      openTurn(told.map(({ line }) => text(line))).catch(refusedTurn(current)).catch(fail);
    } else if (turn.id && !turn.compact && !turn.stopping) {
      telling = true;
      rpc.call('turn/steer', { threadId, expectedTurnId: turn.id, input: told.map(({ line }) => text(line)) }).then(show, () => {})
        .finally(() => { telling = false; if (!turn) tell(); });
    }
  }

  function reportCommand(id: string, command: Command, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    emit({ type: 'background_task', taskId: id, kind: 'bash', label: command.line, status, startedAt: command.startedAt, detail: 'output', toolCallId: id });
  }

  function commandEnded(id: string, command: Command, item: CodexItem, at = Date.now()): void {
    command.over = true;
    command.output = ((item.aggregatedOutput as string | null) ?? command.output).slice(-keptOutput);
    command.bytes = Math.max(command.bytes, Buffer.byteLength(command.output));
    const status = command.stopped ? 'stopped' : item.exitCode === 0 ? 'completed' : 'failed';
    reportCommand(id, command, status);
    const over = [...commands].filter(([, { over }]) => over);
    if (over.length > keptCommands) commands.delete(over[0]![0]);
    if (command.stopped) return;
    ended = [...ended, { kind: 'bg-task', line: `Background task \`${id}\` ${status}\ncommand: ${oneLine(command.line)}${item.exitCode === null ? '' : ` · exit code ${item.exitCode}`}`
      + ` · duration ${seconds(command.startedAt, at)}s\n\n${command.output.slice(-toldOutput)}` }];
    tell();
  }

  async function terminate(id: string): Promise<void> {
    const { data } = await rpc.call<{ data: { itemId: string; processId: string }[] }>('thread/backgroundTerminals/list', { threadId }, { timeoutMs: answerMs });
    const process = data.find(row => row.itemId === id);
    if (process) await rpc.call('thread/backgroundTerminals/terminate', { threadId, processId: process.processId }, { timeoutMs: answerMs });
  }

  function startCall({ id, name, args }: Call): void {
    emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  }

  function endCall({ id, name, diff }: Call, result: unknown[], isError: boolean): void {
    const { content, images } = projectImageBlocks(result, input.saveImage && (image => input.saveImage!(image)), false);
    const lifted = toolImages(images);
    emit({ type: 'tool_execution_end', toolCallId: id, toolName: name, result: boundToolResult({ content }, () => toolTexts({ content })), isError,
      ...(diff && !isError && { diff }), ...(lifted.length && { images: lifted }) });
  }

  function openAgent(toolCallId: string, agentThread: string, name: string): void {
    const agent: Agent = { toolCallId, name, startedAt: Date.now(), status: statuses[agentTurns.get(agentThread)?.status ?? 'inProgress'], toolCount: 0 };
    agents.set(agentThread, agent);
    startCall({ id: toolCallId, name: 'Agent', args: { description: name } });
    showAgent(agentThread, agent);
    endCall({ id: toolCallId, name: 'Agent', args: undefined }, [], false);
    reportAgent(agentThread, agent);
  }

  function reportAgent(taskId: string, { toolCallId, name, status, startedAt }: Agent): void {
    emit({ type: 'background_task', taskId, kind: 'agent', label: name, status, startedAt, toolCallId });
  }

  function showAgent(agentThread: string, { toolCallId, status, toolCount, result }: Agent): void {
    emit({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { status, toolCount, tools: [], background: true, agentId: agentThread,
      ...(result && { result }) } });
  }

  function stopAgent(agentThread: string): void {
    void rpc.call('turn/interrupt', { threadId: agentThread, turnId: agentTurns.get(agentThread)!.id }, { timeoutMs: answerMs }).catch(() => {});
  }

  function agentNotify(agentThread: string, method: string, params: CodexParams): void {
    const agent = agents.get(agentThread);
    const item = params.item as CodexItem | undefined;
    if (method === 'item/started' && item?.type === 'fileChange') items.set(item.id, item);
    if (method === 'turn/started' || method === 'turn/completed') agentTurns.set(agentThread, params.turn as AgentTurn);
    const stopped = stoppedTurns.has(agentTurns.get(agentThread)?.rootTurnId ?? '');
    if (method === 'turn/started' && stopped) stopAgent(agentThread);
    if (method === 'turn/completed') settleThread(agentThread);
    if (!agent) return;
    if (method === 'turn/started') agent.status = 'running';
    else if (method === 'turn/completed') agent.status = statuses[(params.turn as AgentTurn).status];
    else if (method === 'item/completed' && item?.type === 'agentMessage') agent.result = item.text as string;
    else if (method === 'item/completed' && callsOf(item!).length) agent.toolCount++;
    else return;
    showAgent(agentThread, agent);
    if (!method.startsWith('turn/')) return;
    reportAgent(agentThread, agent);
    agent.ended = stopped || agent.status === 'running' || agent.status === 'stopped' ? undefined : {};
    if (agent.ended && !turn) agentEnded(agentThread, agent);
  }

  function agentEnded(id: string, agent: Agent): void {
    agent.ended = undefined;
    ended = [...ended, { kind: 'subagent', line: `Background agent \`${id}\` ${agent.status}: ${oneLine(agent.name)}`
      + `\nduration ${seconds(agent.startedAt)}s\n\n${(agent.result ?? '').slice(-toldOutput)}` }];
    tell();
  }

  function itemStarted(item: CodexItem): void {
    // Codex tells the model of a command or a sub-agent that ended in this turn when it calls it again.
    if (item.type !== 'userMessage') {
      for (const [id, { ended, background }] of commands) if (ended?.called && !background) commands.delete(id);
      for (const agent of agents.values()) if (agent.ended?.called) agent.ended = undefined;
    }
    if (item.type === 'agentMessage') return startReply();
    if (item.type === 'reasoning') return update('thinking_start');
    if (item.type === 'subAgentActivity' && item.kind === 'started') return openAgent(item.id, item.agentThreadId as string, agentName(item.agentPath as string));
    const calls = callsOf(item);
    // Codex knows what it searches for only once it has.
    if (!calls.length || item.type === 'webSearch') return;
    endReply();
    items.set(item.id, item);
    if (item.type === 'commandExecution') {
      commands.set(item.id, { line: codexCommand(item.command as string), output: '', bytes: 0, startedAt: Date.now() });
    }
    calls.forEach(startCall);
  }

  function itemCompleted(item: CodexItem): void {
    switch (item.type) {
      case 'agentMessage':
        startReply();
        return endReply(item.text as string);
      case 'reasoning': {
        const [summary, content] = [item.summary, item.content] as string[][];
        const thinking = (summary!.length ? summary! : content!).join('\n\n');
        const durationMs = Number(item.completedAtMs) - Number(item.startedAtMs);
        update('thinking_end');
        block++;
        if (thinking.trim()) thoughts.push({ type: 'thinking', thinking, ...(durationMs > 0 && { durationMs }) });
        return;
      }
      case 'userMessage':
        steers.get(item.clientId as string)?.();
        return void steers.delete(item.clientId as string);
      case 'contextCompaction': return notice(compactionNotice());
      case 'collabAgentToolCall': {
        const [agentThread] = item.receiverThreadIds as string[];
        if (item.tool === 'spawnAgent' && agentThread) openAgent(item.id, agentThread, item.prompt as string);
        return;
      }
    }
    const command = commands.get(item.id);
    if (command?.background) return commandEnded(item.id, command, item);
    if (item.type === 'commandExecution' && !command) return;
    if (command?.left) command.ended = { item, at: Date.now() };
    else commands.delete(item.id);
    const calls = callsOf(item);
    if (item.type === 'webSearch') { endReply(); calls.forEach(startCall); }
    items.delete(item.id);
    for (const call of calls) endCall(call, resultOf(item), typeof item.status === 'string' && item.status !== 'completed');
  }

  function commandOutput(id: string, delta: string): void {
    const command = commands.get(id);
    if (!command) return;
    command.output = (command.output + delta).slice(-keptOutput);
    command.bytes += Buffer.byteLength(delta);
    if (!command.background) emit({ type: 'tool_execution_update', toolCallId: id, toolName: 'Bash',
      partialResult: { content: [{ type: 'text', text: command.output.slice(-shownOutput) }] } });
  }

  function notify(method: string, params: CodexParams): void {
    if (closing) return;
    if (method === 'account/rateLimits/updated') return failures.limits(params.rateLimits as CodexLimits);
    if (params.threadId !== threadId) return agentNotify(params.threadId as string, method, params);
    switch (method) {
      case 'turn/started': {
        if (!turn) {
          begin().own = true;
          notice(roundMark());
        }
        turn!.id = (params.turn as { id: string }).id;
        turn!.begun.resolve();
        if (!kept) {
          kept = true;
          saveCodexThread(input.stateDir, threadId!, transcript);
        }
        input.onDeliverable?.();
        return tell();
      }
      case 'turn/completed': {
        const { status, error } = params.turn as { status: string; error: CodexTurnError | null };
        return finish(status, error);
      }
      case 'item/started': return itemStarted(params.item as CodexItem);
      case 'item/completed': return itemCompleted(params.item as CodexItem);
      case 'item/agentMessage/delta':
        startReply();
        reply!.text += params.delta;
        return update('text_delta', { delta: params.delta });
      case 'item/reasoning/summaryPartAdded':
        return params.summaryIndex ? update('thinking_delta', { delta: '\n\n' }) : undefined;
      case 'item/reasoning/summaryTextDelta':
        startReply();
        return update('thinking_delta', { delta: params.delta });
      case 'item/commandExecution/outputDelta': return commandOutput(params.itemId as string, params.delta as string);
      // It comes once the tools the model called have answered, or when a stop cuts them off: a command still open is left to run, or cut off.
      case 'thread/tokenUsage/updated':
        for (const command of commands.values()) {
          if (command.ended) command.ended.called = true;
          else if (!turn?.stopping) command.left = true;
        }
        for (const { ended } of agents.values()) if (ended) ended.called = true;
        return showUsage(params.tokenUsage as Parameters<typeof showUsage>[0]);
      case 'error': {
        const [, attempt, maxAttempts] = params.willRetry ? /(\d+)\/(\d+)/.exec((params.error as CodexTurnError).message) ?? [] : [];
        if (!attempt) return;
        retries = Number(attempt);
        return emit({ type: 'auto_retry_start', attempt: retries, maxAttempts: Number(maxAttempts) });
      }
    }
  }

  function showUsage({ total, last, modelContextWindow }: { total: Record<string, number>; last: Record<string, number>; modelContextWindow: number | null }): void {
    const { inputTokens = 0, cachedInputTokens: cacheRead = 0, cacheWriteInputTokens: cacheWrite = 0, outputTokens: output = 0 } = total;
    emit({ type: 'context_usage', usedTokens: last.totalTokens, ...(modelContextWindow && { contextWindow: modelContextWindow }),
      stats: { model, totals: { input: inputTokens - cacheRead - cacheWrite, output, cacheRead, cacheWrite } } });
  }

  function ask(method: string, params: CodexParams): Promise<unknown> | undefined {
    if (!codexAsks.includes(method)) return;
    const item = items.get(params.itemId as string);
    const decision = codexDecision({ method, params }, item, guard);
    if (decision !== 'confirm') return Promise.resolve(codexAnswer(method, decision));
    const id = `codex-permission:${randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => settle(id, 'deny'), approvalMs).unref();
    const asking = params.threadId as string;
    approvals.set(id, { method, threadId: asking, answer: choice => { clearTimeout(timer); resolve(codexAnswer(method, choice)); } });
    emit({ type: 'extension_ui_request', id, method: 'confirm', expiresAt: Date.now() + approvalMs, ...approvalCard(method, params, item),
      ...(asking !== threadId && { agent: agents.get(asking)?.name ?? '子 Agent' }) });
    return promise;
  }

  function settle(id: string, choice: 'allow' | 'deny' | 'session'): void {
    approvals.get(id)?.answer(choice);
    if (approvals.delete(id)) emit({ type: 'extension_ui_closed', id });
  }

  function settleThread(asking: string): void {
    for (const [id, approval] of approvals) if (approval.threadId === asking) settle(id, 'deny');
  }

  function echo(said: string, images: readonly ImageAttachment[]): void {
    const { content } = projectImageBlocks([...(said ? [{ type: 'text', text: said }] : []), ...images], input.saveImage && (image => input.saveImage!(image)));
    emit({ type: 'message_end', message: { role: 'user', content, timestamp: Date.now() } });
  }
  const userInput = (said: string, images: readonly ImageAttachment[]) => [...(said ? [text(said)] : []),
    ...images.map(({ mimeType, data }) => ({ type: 'image', url: `data:${mimeType};base64,${data}` }))];

  try {
    await once(child, 'spawn');
    await codexHandshake(rpc, { timeoutMs: startMs });
    const options = { cwd: input.cwd, sandbox: 'danger-full-access', ...approval, ...(input.requested?.model && { model: input.requested.model.id }),
      ...(!dispatch && { developerInstructions: sessionRules(input.kind, input.agentPrompt, ASK_IN_REPLY_RULES, input.agents, input.carried) }) };
    const opened = await rpc.call<{ thread: { id: string; path: string | null }; model: string; reasoningEffort: string | null }>(threadId ? 'thread/resume' : 'thread/start',
      threadId ? { ...options, threadId, excludeTurns: true } : options, { timeoutMs: startMs });
    threadId = opened.thread.id;
    transcript = opened.thread.path ?? undefined;
    model = opened.model;
    effort = input.requested?.effort ?? opened.reasoningEffort ?? undefined;
    if (input.resumeAt !== undefined) await rpc.call('thread/revert', { threadId, beforeTurnId: input.resumeAt }, { timeoutMs: startMs });
  } catch (error) {
    close();
    await rpc.exited;
    throw error instanceof CodexError ? new PfError('', error.message) : error;
  }
  started = true;

  return {
    protocol: 'codex',
    access: () => closing ? undefined : access,
    permissionsBusy: () => [...commands.values()].some(({ background, over }) => background && !over) || [...agents.values()].some(({ status }) => status === 'running') || [...agentTurns.values()].some(({ status }) => status === 'inProgress'),
    options: () => ({ model: { id: model! }, ...(effort && { effort }), busy: Boolean(turn || approvals.size) }),
    async configure(picks) {
      if (picks.model) {
        const row = (await readModels(rpc.call)).find(({ model: id }) => id === picks.model!.id);
        model = picks.model.id;
        if (effort && row && !effortsOf(row).includes(effort)) effort = row.defaultReasoningEffort;
      }
      if (picks.effort) effort = picks.effort;
    },
    async prompt(said, images = [], token) {
      if (closing) throw new Error('Codex process is closed');
      // Codex may have begun a turn of its own a moment before: it takes the message into that one.
      if (turn && !turn.own) throw new Error('Codex is already processing a prompt');
      const current = turn ?? begin();
      Object.assign(current, { token, own: false, compact: !images.length && /^\/compact(?:\s|$)/.test(said.trim()) });
      if (current.compact) return void await rpc.call('thread/compact/start', { threadId }).catch(refusedTurn(current));
      echo(said, images);
      await openTurn(userInput(said, images)).catch(refusedTurn(current));
    },
    async deliver(said, _mode, images = []) {
      if (!turn?.id || turn.compact || turn.stopping) throw new DeliveryRefused('codex-steer-not-ready', 'Codex cannot take a message at this point of the turn.');
      const id = randomUUID();
      steers.set(id, () => echo(said, images));
      await rpc.call('turn/steer', { threadId, expectedTurnId: turn.id, clientUserMessageId: id, input: userInput(said, images) }).catch((error: unknown) => {
        steers.delete(id);
        throw error instanceof CodexError ? new DeliveryRefused('codex-steer-not-ready', error.message) : error;
      });
    },
    async abort() {
      const current = turn;
      if (!current || current.stopping || closing) return;
      current.stopping = true;
      // Codex refuses to interrupt a turn it has accepted but not begun.
      await current.begun.promise;
      if (turn !== current || closing) return;
      stoppedTurns.add(current.id!);
      for (const [agentThread, { rootTurnId, status }] of agentTurns) if (status === 'inProgress') {
        stoppedTurns.add(rootTurnId);
        stopAgent(agentThread);
      }
      await rpc.call('turn/interrupt', { threadId, turnId: current.id }, { timeoutMs: answerMs }).catch((error: unknown) => {
        if (turn !== current) return;
        fail(error);
        throw error;
      });
    },
    async answer(id, value) {
      if (!approvals.has(id)) throw new Error('Codex permission request is no longer pending');
      settle(id, value.confirmed !== true ? 'deny' : value.always === true ? 'session' : 'allow');
    },
    async taskOutput(id) {
      const command = commands.get(id);
      if (!command) throw new Error('Codex no longer has this command');
      return { output: command.output, totalBytes: command.bytes, truncated: command.bytes > Buffer.byteLength(command.output) };
    },
    async stopTask(id) {
      commands.get(id)!.stopped = true;
      await terminate(id);
    },
    async close() { close(); await rpc.exited; },
  };
}

export function createCodexAdapter(select: () => string | undefined, state: string, ready: () => boolean | Promise<boolean>): Adapter {
  return {
    protocol: 'codex',
    account: () => codexAccount(state),
    accessCapability: async () => ({ refusal: () => undefined }),
    available: async () => ready(),
    taskLaunch: async () => ({ binary: select() }),
    commands: async () => [],
    async catalog(): Promise<Catalog | null> {
      const binary = select();
      if (!binary) return null;
      const rows = await codexCall(binary, rpc => readModels(rpc.call), { timeoutMs: 20_000, env: codexAccount(state).env });
      const chosen = rows.find(({ isDefault }) => isDefault);
      return { models: rows.map(row => ({ id: row.model, name: row.displayName, efforts: effortsOf(row) })), ...(chosen && { defaultModel: { id: chosen.model } }) };
    },
    async start(input) {
      const binary = select();
      if (!binary) throw new Error('Codex executable not found.');
      const { key, env } = codexAccount(state);
      return { ...await start(input, binary, env, loadSessionDefaults(state).codex?.context === 'max'), account: key };
    },
  };
}
