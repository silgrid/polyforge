import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachPi, PiCommandError, type PiFrames } from '../frame/index.ts';
import type { PiRecord } from '../parse/index.ts';
import { allowAll, compilePiSession, sameAccess } from '../access/index.ts';
import { label, modelRef, piEfforts, sameModel, sessionCommands } from '@polyforge/contract';
import type { HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/contract';
import { noteStepProcesses } from '../runtime/proc/procinfo_darwin.ts';
import { classifyExitFacts } from '../exit-cause.ts';
import { launchEnvironment, piDispatch } from '../driver.ts';
import { CallProgress } from './call-progress.ts';
import { compactionNotice, DeliveryRefused, markTurn, markUsageReady, settledEvent, turnErrorNotice, turnTruncatedNotice } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';
import { readPi } from '@polyforge/settings/host';
import { bundledPiExtensions, createPiExtensions, piAgentWorktree, piBackgroundAgent, piBackgroundTask, piCallAgent, piExtensionHandshake, piQuestions } from '../pi-extensions.ts';
import type { PiExtensionLaunch, PiExtensions } from '../pi-extensions.ts';
import { POLICY_ENV, bundleReadOnlyTools } from '../pi-extensions/policy/policy.ts';
import { STEP_WORKSPACE_RULES_ENV, WORKSPACES_ENV, workspaceRulesArgs } from '../pi-extensions/common.ts';
import { piCatalog, piProjectCompaction, piReserveTokens, piRuntimeOptions } from './pi-options.ts';
import { object as record } from '@polyforge/contract';
import { withUserBin } from '@polyforge/kernel';
import { nodeCompileCacheEnv } from '../compile-cache.ts';
import { SESSION_RULES, sessionRules } from './session-rules.ts';
import { argumentDiff, boundToolResult, toolTexts } from '../tool-projection.ts';
import { keepImage, maxToolImages, toolImages } from '../history-images.ts';
import type { HistoryImage, RawImage } from '../history-images.ts';
import { sessionMarker } from '@polyforge/contract/host';

type RecordValue = Record<string, unknown>;
type Command = 'get_state' | 'set_model' | 'set_thinking_level' | 'get_available_thinking_levels' |
  'prompt' | 'steer' | 'follow_up' | 'clear_queue' | 'abort' | 'get_commands' | 'get_session_stats' | 'compact';
type Turn = { admission?: Promise<void>; accepted: boolean; settled?: { aborted: boolean; truncated: boolean }; cancelRequested: boolean;
  compact?: boolean; token?: string; usage?: Promise<void> };
type Dialog = { expiresAt?: number; timer?: NodeJS.Timeout };

const executable = () => {
  const name = process.env.PF_STATION_PI?.trim() || 'pi';
  return /[\\/]/.test(name) ? resolve(name) : name;
};
const childEnv = () => {
  const env: NodeJS.ProcessEnv = { ...withUserBin(process.env), ...nodeCompileCacheEnv() };
  return launchEnvironment('pi', { kind: 'interactive' }, env);
};
// `--tools` filters extension tools as well, so the allowlist must name the Bundle extensions' tools too.
const nativeTools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question'];
const piMissing = '需要已安装的 Pi 1.x（不低于 1.4.0）。';
const bundledExtensions = createPiExtensions({ root: fileURLToPath(new URL('../pi-extensions/', import.meta.url)) });
const nativeArgs = (
  extensions?: PiExtensionLaunch, builtins: readonly string[] = nativeTools, rules: string = SESSION_RULES, mcp = false,
) => [
  '--tools', [...builtins, ...(extensions?.tools ?? []), ...(mcp ? ['codemode'] : [])].join(','),
  '--append-system-prompt', rules, ...(extensions?.args ?? []),
];
const bundledPolicy = fileURLToPath(new URL('../pi-extensions/policy/index.ts', import.meta.url));
type PolicyLaunch = { extension: string; text: string; builtins: readonly string[] };
const rpcLineLimit = 32 * 1024 * 1024;

type SaveImage = (image: RawImage) => HistoryImage;

function projectUserMessage(value: unknown, save?: SaveImage): unknown {
  const message = record(value);
  if (message?.role !== 'user' || !Array.isArray(message.content) ||
      !message.content.some(item => record(item)?.type === 'image')) return value;

  const content: unknown[] = [];
  for (const item of message.content) {
    const block = record(item);
    if (block?.type === 'image') content.push(keepImage(block, save));
    else if (block?.type !== 'text' || block.text !== '') content.push(item);
  }
  return { ...message, content };
}

function projectMessageEvent(event: RecordValue, save?: SaveImage): RecordValue {
  const message = projectUserMessage(event.message, event.type === 'message_end' ? save : undefined);
  return message === event.message ? event : { ...event, message };
}

function liftImages(result: unknown, save?: SaveImage): { result: unknown; images: HistoryImage[] } {
  const value = record(result);
  if (!value || !Array.isArray(value.content) || !value.content.some(item => record(item)?.type === 'image')) return { result, images: [] };
  const images: HistoryImage[] = [];
  const content = value.content.map(item => {
    if (record(item)?.type !== 'image') return item;
    if (images.length < maxToolImages) images.push(keepImage(item, save));
    return { type: 'image' };
  });
  return { result: { ...value, content }, images };
}

function boundedToolResult(result: unknown): unknown {
  return boundToolResult(result, () => toolTexts(result), '[tool output omitted: exceeds 8 KiB]');
}

// agent_end still goes out, empty: the mobile app resyncs on it.
const unread = (event: RecordValue) => event.type === 'turn_end' || event.type === 'entry_appended' ||
  ((event.type === 'message_start' || event.type === 'message_end') && record(event.message)?.role === 'toolResult');

class PiRuntime implements Runtime {
  private callUpdate(event: RecordValue): RecordValue | undefined {
    const update = record(event.assistantMessageEvent);
    const index = update?.contentIndex;
    if (!update || typeof update.type !== 'string' || !update.type.startsWith('toolcall_')) return event;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
    if (update.type === 'toolcall_start') {
      const { toolName, id } = update;
      if (typeof toolName !== 'string' || !toolName) return undefined;
      return this.calls.start(index, toolName, typeof id === 'string' && id ? id : undefined);
    }
    if (update.type === 'toolcall_delta') return typeof update.delta === 'string' ? this.calls.delta(index, update.delta) : undefined;
    if (update.type === 'toolcall_end') return this.calls.end(index);
  }

  private readonly input: RuntimeInput;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed = Promise.withResolvers<void>();
  private readonly frames: PiFrames;
  private readonly stopping = new AbortController();
  private exitStatus?: { code: number | null; signal: NodeJS.Signals | null };
  private readonly deliveries = new Set<Promise<void>>();
  private readonly dialogs = new Map<string, Dialog>();
  private readonly toolInputs = new Map<string, unknown>();
  private readonly calls = new CallProgress();
  private ready = false;
  private closing = false;
  private failure?: Error;
  private killTimer?: NodeJS.Timeout;
  private running = false;
  private turn?: Turn;
  private nativeToken?: string;
  private stop?: Promise<void>;
  private assistantError?: string;
  private assistantTruncated = false;
  private retries = 0;
  private observed: RuntimeOptions = {};
  private readonly policy?: PolicyLaunch;
  private readonly background = new Set<string>();
  private readonly save?: SaveImage;

  constructor(input: RuntimeInput, stateDir: string, binary: string, extensions?: PiExtensionLaunch,
    policy?: PolicyLaunch, variables: Readonly<Record<string, string>> = {},
    hostEnv: Readonly<Record<string, string>> = {}, mcp = false) {
    this.input = input;
    if (input.saveImage) this.save = image => input.saveImage!(image);
    this.policy = policy;
    const rules = sessionRules(input.kind, input.agentPrompt, undefined, input.agents, input.carried);
    const native = this.policy ? [...nativeArgs(extensions, this.policy.builtins, rules, mcp), '-e', this.policy.extension] : nativeArgs(extensions, nativeTools, rules, mcp);
    const dispatch = input.dispatch && piDispatch(input.dispatch, input.cwd);
    const agents = bundledPiExtensions.find(extension => extension.id === 'subagents')!;
    const restricted = ['--no-extensions', '--no-skills', '--tools',
      ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', ...agents.tools].join(','),
      '-e', fileURLToPath(new URL('../pi-extensions/subagents/index.ts', import.meta.url)),
      ...(dispatch?.env.PF_STEP_ACCESS ? ['-e', bundledPolicy] : [])];
    const launch = { command: binary, args: [
      '--mode', 'rpc', '--session-dir', stateDir, '--session-id', input.id,
      '--offline', '--no-approve', ...(mcp ? [] : ['--no-mcp']), '--no-prompt-templates',
      ...(dispatch ? restricted : native),
      ...(dispatch ? workspaceRulesArgs(input.cwd, input.dispatch?.env[STEP_WORKSPACE_RULES_ENV]) : []),
    ] };
    const policyEnv = this.policy ? { [POLICY_ENV]: this.policy.text } : {};
    this.child = spawn(launch.command, launch.args, { cwd: input.cwd, detached: !!dispatch,
      env: dispatch ? launchEnvironment('pi', dispatch, process.env, variables)
        : { ...childEnv(), ...variables, ...input.env, ...policyEnv, ...hostEnv, [sessionMarker]: input.id }, stdio: 'pipe', windowsHide: true });
    this.child.once('exit', (code, signal) => { this.exitStatus = { code, signal }; });
    this.frames = attachPi(this.child, (record, line) => {
      input.onRecord?.(line);
      this.read(record);
    }, {
      maxLineBytes: rpcLineLimit, stderrBytes: 2048,
      log: text => console.warn(`[pi] ${text}`),
      onOverlong: () => { if (!this.closing) this.shutdown(new Error('Pi RPC record exceeds the size limit')); },
      onExit: info => void this.exited(info.stderrTail),
    });
    this.child.once('error', error => this.shutdown(error));
    this.child.stdin.on('error', error => this.shutdown(error));
    this.child.stdout.on('error', error => this.shutdown(error));
    this.child.stderr.on('error', error => this.shutdown(error));
  }

  private async exited(diagnostic: string) {
    clearTimeout(this.killTimer);
    const { code, signal } = this.exitStatus ?? { code: null, signal: null };
    let error = this.failure;
    if (!this.closing && (code !== 0 || !this.ready || this.running || this.turn)) {
      error = new Error(`Pi RPC exited (${signal ?? code})${diagnostic ? `: ${diagnostic}` : ''}`);
    }
    this.closing = true;
    this.clear(error ?? new Error('Pi RPC exited'));
    this.closed.resolve();
    if (this.ready) this.input.onExit(error, this.input.dispatch ? diagnostic : undefined);
    else if (this.exitStatus) this.input.dispatch?.onStartupExit?.(
      classifyExitFacts({ stderrTail: diagnostic, lastErrors: [], turnError: false }));
  }

  async initialize(stateDir: string) {
    const deadline = setTimeout(() => this.shutdown(new Error('Pi RPC startup timed out')), 25_000);
    try {
      const response = await this.request('get_state');
      const state = record(response.data);
      if (state?.sessionId !== this.input.id || typeof state.sessionFile !== 'string' ||
          dirname(resolve(state.sessionFile)) !== stateDir) {
        throw new Error('Pi RPC returned a different session or session directory');
      }
      this.observed = piRuntimeOptions(state);
      if (this.input.requested) await this.configure(this.input.requested);
      if (this.closing) throw new Error('Pi RPC closed during startup');
      this.ready = true;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  options(): RuntimeOptions { return { ...this.observed, busy: this.running || this.observed.busy }; }

  access() {
    if (!this.ready || this.closing) {
      return undefined;
    }
    return this.input.access ?? allowAll;
  }

  async commands(): Promise<SessionCommand[]> {
    return sessionCommands(record((await this.request('get_commands')).data)?.commands, 'extension');
  }

  permissionsBusy() { return this.background.size > 0; }

  private backgroundEntry(value: unknown): void {
    const task = piBackgroundTask(value);
    if (!task) return;
    const key = `${task.kind}:${task.taskId}`;
    if (task.status === 'running') this.background.add(key);
    else this.background.delete(key);
    this.input.onEvent(task);
  }

  async configure(picks: HarnessPicks): Promise<void> {
    const deadline = setTimeout(() => this.shutdown(new Error('Pi RPC options timed out')), 5000);
    try {
      const before = piRuntimeOptions((await this.request('get_state')).data);
      if (this.running || this.turn || before.busy) throw new Error('Pi session is busy');
      if (picks.model && !sameModel(picks.model, before.model)) {
        await this.request('set_model', { provider: picks.model.provider, modelId: picks.model.id });
      }
      if (picks.effort) await this.request('set_thinking_level', { level: picks.effort });
    } finally {
      try {
        const state = piRuntimeOptions((await this.request('get_state')).data);
        this.observed = state;
        const levels = record((await this.request('get_available_thinking_levels').catch(() => undefined))?.data)?.levels;
        if (Array.isArray(levels)) state.efforts = piEfforts.filter(level => levels.includes(level));
      } catch {
        this.observed = {};
      } finally { clearTimeout(deadline); }
    }
    if (picks.model && !sameModel(picks.model, this.observed.model)) throw new Error('Pi did not report the selected model');
  }

  async prompt(text: string, images?: readonly ImageAttachment[], turnId?: string): Promise<void> {
    if (this.closing) throw new Error('Pi RPC is closed');
    if (this.turn || this.running || this.stop) throw new Error('Pi session is busy');
    const turn: Turn = { accepted: false, cancelRequested: false, ...(turnId ? { token: turnId } : {}) };
    this.turn = turn;
    this.nativeToken = undefined;
    this.assistantError = undefined;
    this.assistantTruncated = false;
    const compact = images?.length ? null : /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (compact) {
      // Pi's RPC reads no `/compact` prompt: the command is its TUI's.
      const instructions = compact[1]?.trim();
      turn.compact = true;
      this.input.onEvent({ type: 'agent_start' });
      turn.admission = this.request('compact', instructions ? { customInstructions: instructions } : {}).then(() => undefined, (error: Error) => {
        if (!this.closing && !turn.cancelRequested) this.input.onEvent({ type: 'prompt_error', errorMessage: error.message });
      }).then(() => { if (!this.closing) this.finishPrompt(turn, turn.cancelRequested); });
      return;
    }
    turn.admission = this.request('prompt', { message: text, ...(images?.length ? { images } : {}) }, response => {
      turn.accepted = true;
      // Applied in wire order, even when a later event is in the same chunk.
      const disposition = record(response.data)?.disposition;
      if (!this.running && (turn.settled || disposition === 'handled')) {
        this.finishPrompt(turn, turn.settled?.aborted ?? turn.cancelRequested, turn.settled?.truncated ?? false);
      } else if (disposition === 'started') {
        this.running = true;
      }
    }).then(() => undefined, (error: Error) => {
      if (!this.closing) {
        this.input.onEvent({ type: 'prompt_error', errorMessage: error.message });
        this.finishPrompt(turn);
      }
      throw error;
    });
    await turn.admission;
  }

  async deliver(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[], _turnId?: string): Promise<void> {
    if (this.closing) throw new Error('Pi RPC is closed');
    if (this.stop) throw new Error('Pi session is stopping');
    // Pi runs no agent turn while it compacts, so a steer or follow-up would be lost.
    if (this.turn?.compact) throw new DeliveryRefused('pi-compacting', 'Pi is compacting the context; send once it ends.');
    if (!this.running) throw new Error('Pi session is not running');
    const delivery = this.request(mode === 'steer' ? 'steer' : 'follow_up', {
      message: text, ...(images?.length ? { images } : {}),
    }).then(() => undefined);
    this.deliveries.add(delivery);
    try {
      await delivery;
    } finally {
      this.deliveries.delete(delivery);
    }
  }

  abort(): Promise<void> {
    if (this.stop) return this.stop;
    if (this.closing) return Promise.reject(new Error('Pi RPC is closed'));
    const turn = this.turn;
    const preflight = turn && !turn.accepted ? turn : undefined;
    if (preflight) preflight.cancelRequested = true;
    const deliveries = [...this.deliveries];
    const deadline = setTimeout(() => this.shutdown(new Error('Pi RPC abort timed out')), 5_000);
    this.stop = Promise.resolve().then(async () => {
      // Pi's interactive stop clears the native queues before aborting the run.
      const clear = this.request('clear_queue');
      const abort = this.request('abort');
      for (const id of this.dialogs.keys()) {
        this.sendDialogResponse(id, { cancelled: true });
        this.closeDialog(id);
      }
      await Promise.all([clear, abort]);
      await preflight?.admission?.catch(() => undefined);
      // A preflight prompt can start after an abort that found no active run.
      if (preflight && this.turn === preflight && preflight.accepted && this.running) await this.request('abort');
      // An RPC input handler may enqueue after the first clear_queue.
      if (deliveries.length) {
        await Promise.allSettled(deliveries);
        await this.request('clear_queue');
      }
    }).finally(() => {
      clearTimeout(deadline);
      this.stop = undefined;
    });
    return this.stop;
  }

  async answer(id: string, value: RecordValue): Promise<void> {
    const sent = this.write({ type: 'extension_ui_response', id, ...(value.answers ? { value: JSON.stringify(value.answers) } : value) });
    this.closeDialog(id);
    await sent;
  }

  close(): Promise<void> {
    this.shutdown();
    return this.closed.promise;
  }

  private shutdown(error?: Error) {
    if (this.closing) return;
    this.closing = true;
    this.failure = error;
    this.clear(error ?? new Error('Pi RPC closed'));
    noteStepProcesses(this.input.dispatch?.env, this.child.pid);
    this.frames.closeInput();
    this.killTimer = setTimeout(() => {
      if (this.input.dispatch && this.child.pid) {
        try { process.kill(-this.child.pid, 'SIGKILL'); } catch {}
      } else this.child.kill('SIGKILL');
    }, 3_000);
  }

  private clear(error: Error) {
    if (!this.stopping.signal.aborted) this.stopping.abort(error);
    for (const id of this.dialogs.keys()) this.closeDialog(id);
  }

  private write(event: RecordValue): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Pi RPC is closed'));
    return this.frames.write(event);
  }

  private request(command: Command, payload: RecordValue = {}, onSuccess?: (response: RecordValue) => void): Promise<RecordValue> {
    if (this.closing) return Promise.reject(new Error('Pi RPC is closed'));
    const { signal } = this.stopping;
    return this.frames.request(signal, { ...payload, type: command }, onSuccess).catch((error: unknown) => {
      if (signal.aborted) throw signal.reason;
      if (!(error instanceof PiCommandError)) this.shutdown(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
  }

  private read({ json, raw: event }: PiRecord) {
    if (this.closing) return;
    if (!json || typeof event.type !== 'string') {
      this.shutdown(new Error('Pi RPC returned an invalid JSONL record'));
      return;
    }
    if (event.type !== 'response') this.receive(event);
  }

  private settleTurn(turn: Turn | undefined, aborted: boolean): boolean {
    this.running = false;
    this.observed.busy = false;
    this.toolInputs.clear();
    const error = this.assistantError;
    const truncated = !aborted && !error && this.assistantTruncated;
    const { retries } = this;
    this.assistantError = undefined;
    this.assistantTruncated = false;
    this.retries = 0;
    if (turn) turn.settled = { aborted, truncated };
    for (const id of this.dialogs.keys()) this.closeDialog(id);
    if (error && !aborted) {
      this.input.onEvent({ type: 'message_end', message: turnErrorNotice(error, retries) });
      this.input.onEvent({ type: 'prompt_error', errorMessage: error, recorded: true });
    } else if (truncated) {
      this.input.onEvent({ type: 'message_end', message: turnTruncatedNotice() });
    }
    return truncated;
  }

  private receive(event: RecordValue) {
    if (event.type === 'extension_ui_request') {
      if (piExtensionHandshake(event)) {
        return;
      }
      const progress = piBackgroundAgent(event);
      if (progress) this.input.onEvent(progress);
      else {
        const request = piQuestions(event);
        if (request.method === 'questions' && !request.questions) this.sendDialogResponse(String(event.id), { cancelled: true });
        else this.openDialog(request);
      }
      return;
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const { toolCallId, toolName } = event;
      if (typeof toolCallId !== 'string' || !toolCallId || typeof toolName !== 'string' || !toolName) return;
      let agent: RecordValue | undefined;
      if (event.type === 'tool_execution_start') {
        this.toolInputs.set(toolCallId, event.args);
      } else if (event.type === 'tool_execution_update') {
        if (!Object.hasOwn(event, 'partialResult')) return;
        agent = piCallAgent(toolName, event.partialResult);
        event = { ...event, partialResult: boundedToolResult(event.partialResult) };
      } else {
        if (typeof event.isError !== 'boolean' || !Object.hasOwn(event, 'result')) return;
        const args = this.toolInputs.get(toolCallId);
        this.toolInputs.delete(toolCallId);
        const patch = record(record(event.result)?.details)?.patch;
        const diff = event.isError ? undefined : typeof patch === 'string' ? patch : argumentDiff(toolName, args);
        agent = piCallAgent(toolName, event.result);
        const worktree = piAgentWorktree(toolName, event.result);
        const { result, images: lifted } = liftImages(event.result, this.save);
        const images = toolImages(lifted);
        event = { ...event, result: boundedToolResult(result), ...(diff ? { diff } : {}), ...(worktree ? { worktree } : {}),
          ...(images.length ? { images } : {}) };
      }
      const update = agent && { type: 'subagent_update', toolCallId, toolName, agent };
      // The host saves a call's sub-agent with its end row, so the final state goes before it.
      if (update && event.type === 'tool_execution_end') this.input.onEvent(update);
      this.input.onEvent(event);
      if (update && event.type !== 'tool_execution_end') this.input.onEvent(update);
      return;
    }
    const turn = this.turn;
    let truncated = false;
    if (event.type === 'entry_appended') this.backgroundEntry(event.entry);
    if (event.type === 'agent_start') {
      this.running = true;
      if (turn) turn.settled = undefined;
      else this.nativeToken ??= randomUUID();
      this.assistantError = undefined;
      this.assistantTruncated = false;
    } else if (event.type === 'message_end') {
      const message = record(event.message);
      if (message?.role === 'assistant') {
        const reported = label(message.model);
        const provider = label(message.provider);
        if (reported && provider && !sameModel(this.observed.model, { id: reported, provider })) {
          this.observed = { model: { id: reported, provider } };
        }
        this.assistantError = message.stopReason === 'error' && typeof message.errorMessage === 'string'
          ? message.errorMessage.slice(0, 2000) : undefined;
        this.assistantTruncated = message.stopReason === 'length';
      }
    } else if (event.type === 'auto_retry_start') {
      this.retries = Number(event.attempt) || 0;
    } else if (event.type === 'auto_retry_end' && event.success === true) {
      this.retries = 0;
    } else if (event.type === 'agent_settled') {
      truncated = this.settleTurn(turn, event.aborted === true);
    } else if (event.type === 'compaction_end' && !this.running) {
      // A compaction ends without an agent round: an options read it made busy must not stick until the next one.
      this.observed.busy = false;
    }
    if (event.type === 'message_start' && record(event.message)?.role === 'assistant') {
      for (const frame of this.calls.clear()) this.input.onEvent(frame);
    }
    if (event.type === 'agent_settled') this.calls.clear();
    // Cleared before session is told: its end callback may open the next request at once.
    const completed = event.type === 'agent_settled' && turn?.accepted ? turn : undefined;
    if (completed) this.turn = undefined;
    const token = completed?.token ?? turn?.token ?? this.nativeToken;
    if (event.type === 'agent_settled') this.nativeToken = undefined;
    const usage = event.type === 'agent_settled' ? this.refreshUsage(token) : undefined;
    const out = event.type === 'agent_end' ? { type: 'agent_end' }
      : event.type === 'agent_settled' && truncated ? { ...event, truncated: true }
      : event.type === 'message_update' ? this.callUpdate(event)
      : projectMessageEvent(event, this.save);
    if (out && !unread(event)) {
      let emitted = event.type === 'agent_settled' || (event.type === 'agent_start' && !turn) ? markTurn(out, token) : out;
      if (usage) emitted = markUsageReady(emitted, usage);
      this.input.onEvent(emitted);
    }
    if (event.type === 'compaction_end' && event.aborted !== true && record(event.result)) {
      this.input.onEvent({ type: 'message_end', message: compactionNotice() });
    }
    if (completed) this.promptDone(completed, event.aborted === true, truncated);
    if (event.type === 'compaction_end') {
      const refreshed = this.refreshUsage(token);
      if (turn?.compact) turn.usage = refreshed;
    }
  }

  private refreshUsage(turnId?: string): Promise<void> {
    if (this.closing) return Promise.resolve();
    const state = this.request('get_state').catch(() => undefined);
    return Promise.all([this.request('get_session_stats').catch(() => undefined), state]).then(async ([response, stateResponse]) => {
      const data = record(response?.data);
      const usage = record(data?.contextUsage);
      const tokens = record(data?.tokens);
      const counts = (['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(key => tokens?.[key]);
      const cost = data?.cost;
      const priced = typeof cost === 'number' && Number.isFinite(cost) && cost > 0;
      const [input, output, cacheRead, cacheWrite] = counts.every(isCount) ? counts : [];
      const totals = input !== undefined && (input || output || cacheRead || cacheWrite || priced)
        ? { input, output, cacheRead, cacheWrite, ...(priced ? { cost } : {}) } : undefined;
      if (!usage && !totals) return;
      const native = record(stateResponse?.data);
      const model = modelRef(native?.model, 'pi') ?? this.observed.model;
      const size = usage?.contextWindow ?? record(native?.model)?.contextWindow;
      const contextWindow = isCount(size) && size > 0 ? size : undefined;
      let autoCompact: number | false | undefined;
      const enabled = native?.autoCompactionEnabled;
      if (typeof enabled === 'boolean' && !await piProjectCompaction(this.input.cwd).catch(() => true)) {
        if (!enabled) autoCompact = false;
        else if (model?.provider && contextWindow) {
          const agentDir = join(homedir(), '.pi', 'agent');
          const reserve = await piReserveTokens(agentDir, { provider: model.provider, id: model.id }).catch(() => undefined);
          if (reserve !== undefined && contextWindow > reserve) autoCompact = contextWindow - reserve;
        }
      }
      if (this.closing) return;
      const stats = {
        ...(model?.provider ? { model: `${model.provider}/${model.id}` } : {}),
        ...(autoCompact !== undefined ? { autoCompact } : {}), ...(totals ? { totals } : {}),
      };
      this.input.onEvent(markTurn({
        type: 'context_usage',
        ...(typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) ? { usedTokens: Math.round(usage.tokens) } : {}),
        ...(typeof usage?.contextWindow === 'number' ? { contextWindow: usage.contextWindow } : {}),
        ...(Object.keys(stats).length ? { stats } : {}),
      }, turnId));
    }, () => undefined).then(() => undefined, () => undefined);
  }

  private promptDone(turn: Turn, aborted = false, truncated = false) {
    let event: RecordValue = settledEvent('prompt_done', { ...(aborted ? { aborted: true } : {}), truncated }, turn.token);
    if (turn.usage) event = markUsageReady(event, turn.usage);
    this.input.onEvent(event);
  }

  private finishPrompt(turn: Turn, aborted = false, truncated = false) {
    if (this.turn !== turn) return;
    this.turn = undefined;
    for (const id of this.dialogs.keys()) this.closeDialog(id);
    this.promptDone(turn, aborted, truncated);
  }

  private openDialog(event: RecordValue) {
    const { id, timeout } = event;
    if (typeof id === 'string') {
      if (this.dialogs.has(id)) return;
      if (this.stop) {
        this.sendDialogResponse(id, { cancelled: true });
        return;
      }
      const dialog: Dialog = {};
      if (typeof timeout === 'number' && timeout > 0 && timeout <= 2_147_483_647) {
        dialog.expiresAt = Date.now() + timeout;
        dialog.timer = setTimeout(() => this.closeDialog(id), timeout);
      }
      this.dialogs.set(id, dialog);
      if (dialog.expiresAt !== undefined) event = { ...event, expiresAt: dialog.expiresAt };
    }
    this.input.onEvent(event);
  }

  private sendDialogResponse(id: string, response: RecordValue): void {
    void this.write({ type: 'extension_ui_response', id, ...response }).catch((error: Error) => this.shutdown(error));
  }

  private closeDialog(id: string) {
    const dialog = this.dialogs.get(id);
    if (!dialog) return;
    clearTimeout(dialog.timer);
    this.dialogs.delete(id);
    this.input.onEvent({ type: 'extension_ui_closed', id });
  }
}

export function createPiAdapter(select = executable as () => string | undefined, extensions: PiExtensions = bundledExtensions,
  policyExtension = bundledPolicy, variables: () => Readonly<Record<string, string>> = () => ({}),
  workspaceRoots?: () => readonly string[], hasMcp: () => boolean = () => false): Adapter {
  return {
    async accessCapability() {
      const installed = Boolean(select());
      return { refusal: access => installed || sameAccess(access, allowAll) ? undefined : piMissing };
    },
    async extensionStatus() {
      const binary = select();
      return binary ? extensions.status(binary) : undefined;
    },
    async catalog(cwd) {
      const binary = select();
      return binary ? piCatalog(await readPi(cwd, binary)) : null;
    },
    taskLaunch: async () => ({ binary: select(), variables: variables() }),
    async available() {
      const binary = select();
      return !!binary && new Promise<boolean>(resolve => {
        execFile(binary, ['--offline', '--version'], {
          env: childEnv(), timeout: 5_000, killSignal: 'SIGKILL', windowsHide: true,
        }, error => resolve(!error));
      });
    },
    async start(input) {
      const binary = select();
      if (!binary) throw new Error('Pi executable not found.');
      const stateDir = resolve(input.stateDir);
      const hostEnv: Readonly<Record<string, string>> = workspaceRoots ? { [WORKSPACES_ENV]: JSON.stringify(workspaceRoots()) } : {};
      if (input.dispatch) {
        const runtime = new PiRuntime(input, stateDir, binary, undefined, undefined, variables());
        await runtime.initialize(stateDir);
        return runtime;
      }
      const mcp = input.access?.network !== 'off' && hasMcp();
      if (input.access === undefined || sameAccess(input.access, allowAll)) {
        const native = async (launch?: PiExtensionLaunch) => {
          const runtime = new PiRuntime(input, stateDir, binary, launch, undefined, variables(), hostEnv, mcp);
          await runtime.initialize(stateDir);
          return runtime;
        };
        const launch = await extensions.launch(binary);
        if (!launch) return native();
        try {
          return await native(launch);
        } catch (error) {
          await extensions.startFailed(binary, error);
          return native();
        }
      }
      input.authorizePermissionApplication?.();
      const launch = await extensions.launch(binary);
      const compiled = compilePiSession(input.access, {
        cwd: input.cwd, readOnlyTools: (launch?.tools ?? []).filter(tool => bundleReadOnlyTools.includes(tool)),
      });
      if (!compiled.policy) throw new Error('Unsupported Pi permission point');
      const policy: PolicyLaunch = { extension: policyExtension, text: JSON.stringify(compiled.policy),
        builtins: compiled.tools };
      try {
        const runtime = new PiRuntime(input, stateDir, binary, launch, policy, variables(), hostEnv, mcp);
        await runtime.initialize(stateDir);
        return runtime;
      } catch (error) {
        await extensions.startFailed(binary, error);
        throw error;
      }
    },
  };
}

export const pi = createPiAdapter();
