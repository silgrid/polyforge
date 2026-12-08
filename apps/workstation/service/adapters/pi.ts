import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachPi, PiCommandError, type PiFrames } from '@polyforge/harness/frame';
import type { PiRecord } from '@polyforge/harness/parse';
import { piExtensionHandshake, type PiExtensionLaunch } from '@polyforge/harness/picompat';
import { allowAll, compilePiSession, sameAccess } from '@polyforge/harness/access';
import { label, modelRef, piEfforts, sameModel, sessionCommands } from '@polyforge/shared';
import type { HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/shared';
import { CallProgress } from './call-progress.ts';
import { compactionNotice, DeliveryRefused } from './types.ts';
import type { Adapter, HostToolsLaunch, ImageAttachment, Runtime, RuntimeInput } from './types.ts';
import { readPi } from '../settings-service.ts';
import { createPiExtensions, piAgentWorktree, piBackgroundTask, piForegroundAgent } from '../pi-extensions.ts';
import { POLICY_EXTENSION, policyDigest } from '../pi-extensions/policy/index.ts';
import { POLICY_ENV, POLICY_NONCE_ENV, bundleReadOnlyTools } from '../pi-extensions/policy/policy.ts';
import type { PiExtensions } from '../pi-extensions.ts';
import { piCatalog, piProjectCompaction, piReserveTokens, piRuntimeOptions } from './pi-options.ts';
import { prepareRestrictedPi, restrictedPiCapability, restrictedPiMissing, restrictedPiProfile } from './pi-restricted.ts';
import type { RestrictedPi } from './pi-restricted.ts';
import { record } from '../http.ts';
import { harnessLaunch, withMiseShims } from '../mise-shims.ts';
import { nodeCompileCacheEnv } from '../compile-cache.ts';
import { SESSION_RULES } from './session-rules.ts';
import { argumentDiff, boundToolResult } from '../tool-projection.ts';
import { keepImage, maxToolImages, toolImages } from '../history-images.ts';
import type { HistoryImage, RawImage } from '../history-images.ts';
import { sessionMarker } from '../preview.ts';

type RecordValue = Record<string, unknown>;
type Command = 'get_state' | 'set_model' | 'set_thinking_level' | 'get_available_thinking_levels' |
  'prompt' | 'steer' | 'follow_up' | 'clear_queue' | 'abort' | 'get_commands' | 'get_session_stats' | 'compact';
// `compact`: the turn is a manual compaction (/compact), which takes no steer or follow-up.
type Turn = { admission?: Promise<void>; accepted: boolean; settled?: { aborted: boolean }; cancelRequested: boolean; compact?: boolean };
type Dialog = { method: string; options: unknown; expiresAt?: number; timer?: NodeJS.Timeout };

const executable = () => {
  const name = process.env.PF_STATION_PI?.trim() || 'pi';
  return /[\\/]/.test(name) ? resolve(name) : name;
};
const childEnv = () => {
  // Pi's bash tool finds the owner's mise toolchains first (mise-shims.ts); Pi itself runs on the station's Node (harnessLaunch).
  // `pf` there starts from the compile cache (compile-cache.ts).
  const env: NodeJS.ProcessEnv = { ...withMiseShims(process.env), ...nodeCompileCacheEnv() };
  // Pi reads the operator's configuration from its default ~/.pi/agent only. A session's access policy is its launch's
  // alone (PolicyLaunch): an inherited one never reaches a Pi, nor through it a sub-agent.
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR', POLICY_ENV, POLICY_NONCE_ENV]) {
    delete env[name];
  }
  return env;
};
// Without a permission profile Pi runs natively: it loads the operator's skills (the Bundle's polyforge skill among
// them) and has a shell whose commands run without a per-command confirmation. The restricted profiles keep neither.
// A native session also loads the Bundle's Pi extensions (pi-extensions.ts) when they passed their self-check; the
// allowlist then names their tools too, since `--tools` filters extension tools as well.
const nativeTools = ['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question'];
// In a Bundle the station runs from <release>/station, whose pi-extensions/ holds the extensions; from source the same
// relative path holds them.
const bundledExtensions = createPiExtensions({ root: fileURLToPath(new URL('../pi-extensions/', import.meta.url)) });
// It also gets the host's session rules (session-rules.ts), with or without the extensions: Pi rebuilds its system
// prompt for every run, so a compaction never drops them. A restricted or hosted session keeps its own fixed prompt.
const nativeArgs = (extensions?: PiExtensionLaunch, builtins: readonly string[] = nativeTools) => [
  '--tools', [...builtins, ...(extensions?.tools ?? [])].join(','), '--append-system-prompt', SESSION_RULES, ...(extensions?.args ?? [])];
// A soft point other than 全部放行 (auth-model §2.2) runs the native Pi under the access policy extension
// (pi-extensions/policy, PROTOCOL.md §12): the compiled built-in tools (read-only drops edit and write), `-e` the
// policy after the Bundle's extensions, and the policy and a nonce in the environment (neither is a credential). No new
// entry point: no route, socket or verb, so a step agent reaches nothing here (its Pi never loads this extension).
const bundledPolicy = fileURLToPath(new URL('../pi-extensions/policy/index.ts', import.meta.url));
/** A policy launch: the extension, the PF_PI_POLICY text, the nonce, the built-ins, and every tool the proof may name. */
type PolicyLaunch = { extension: string; text: string; nonce: string; builtins: readonly string[]; tools: readonly string[] };
// A hosted-tools session (HostToolsLaunch, the workflow-author session) keeps the operator's models and credentials
// only: none of their skills, extensions, context files, prompt templates or themes, no built-in tool, and exactly
// the one extension's tools under the launch's system prompt.
const hostedArgs = (hosted: HostToolsLaunch) => ['--no-skills', '--no-extensions', '--no-context-files', '--no-themes', '--no-tools',
  '--tools', hosted.tools.join(','), '--system-prompt', hosted.systemPrompt, '-e', hosted.extension];
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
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
    // Pi supplies an empty text block for image-only prompts.
    else if (block?.type !== 'text' || block.text !== '') content.push(item);
  }
  return { ...message, content };
}

function projectMessageEvent(event: RecordValue, save?: SaveImage): RecordValue {
  // Pi owns the native transcript: a user message's images leave the adapter as what the host keeps of them (the
  // message's end, which the history records) or their marker, never as bytes.
  const message = projectUserMessage(event.message, event.type === 'message_end' ? save : undefined);
  return message === event.message ? event : { ...event, message };
}

/** A tool result's first maxToolImages images kept through `save`, and the result with each image block as its marker. */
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
  return boundToolResult(result, () => {
    if (typeof result === 'string') return [result];
    const content = record(result)?.content;
    return Array.isArray(content) ? content.flatMap(item => {
      const block = record(item);
      return block?.type === 'text' && typeof block.text === 'string' && block.text ? [block.text] : [];
    }) : [];
  }, '[tool output omitted: exceeds 8 KiB]');
}

// Pi's run summaries and session entries repeat the turn's messages whole, tool results and images included, and so do
// the message events of a tool result: the pages read none of them (the bounded tool_execution_end carries the result).
// agent_end still goes out, empty: the mobile app resyncs on it.
const unread = (event: RecordValue) => event.type === 'turn_end' || event.type === 'entry_appended' ||
  ((event.type === 'message_start' || event.type === 'message_end') && record(event.message)?.role === 'toolResult');

class PiRuntime implements Runtime {
  /**
   * Pi's frames of a call whose arguments are being written (toolcall_start/delta/end), as their throttled size: a
   * delta carries a piece of the arguments, the end all of them, and the call's own start carries them again. Any other
   * update goes out as Pi wrote it.
   */
  private callUpdate(event: RecordValue): RecordValue | undefined {
    const update = record(event.assistantMessageEvent);
    const index = update?.contentIndex;
    if (!update || typeof update.type !== 'string' || !update.type.startsWith('toolcall_')) return event;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
    if (update.type === 'toolcall_start') {
      const { toolName, id } = update;
      return typeof toolName === 'string' && toolName ? this.calls.start(index, toolName, typeof id === 'string' && id ? id : undefined) : undefined;
    }
    if (update.type === 'toolcall_delta') return typeof update.delta === 'string' ? this.calls.delta(index, update.delta) : undefined;
    if (update.type === 'toolcall_end') return this.calls.end(index);
  }

  private readonly input: RuntimeInput;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly childClosed: Promise<void>;
  private readonly closed = Promise.withResolvers<void>();
  // The shared RPC frames (@polyforge/harness/frame attachPi): bounded stdout lines decoded by decodePi, commands
  // paired with their responses by id, the exit reported once stdout caught up. Aborting `stopping` (with the reason)
  // ends every command still waiting, as this runtime's shutdown and exit do.
  private readonly frames: PiFrames;
  private readonly stopping = new AbortController();
  private exitStatus?: { code: number | null; signal: NodeJS.Signals | null };
  private readonly deliveries = new Set<Promise<void>>();
  private readonly dialogs = new Map<string, Dialog>();
  // Native arguments of calls still running, for a write's patch at its end.
  private readonly toolInputs = new Map<string, unknown>();
  // The reply's calls whose arguments are being written: their frames go out as a throttled size (call-progress.ts).
  private readonly calls = new CallProgress();
  private ready = false;
  private closing = false;
  private failure?: Error;
  private killTimer?: NodeJS.Timeout;
  private running = false;
  private turn?: Turn;
  private stop?: Promise<void>;
  private assistantError?: string;
  private observed: RuntimeOptions = {};
  private restrictedReady = false;
  private readonly restricted?: RestrictedPi;
  private readonly hosted?: HostToolsLaunch;
  private hostedReady = false;
  private readonly policy?: PolicyLaunch;
  private policyReady = false;
  // Background commands and sub-agents of the Bundle extensions still running; they end with this Pi process.
  private readonly background = new Set<string>();
  /** Keeps an image with the session's history (RuntimeInput.saveImage), when the host offers it. */
  private readonly save?: SaveImage;

  constructor(input: RuntimeInput, stateDir: string, binary: string, restricted?: RestrictedPi, extensions?: PiExtensionLaunch,
    policy?: PolicyLaunch, variables: Readonly<Record<string, string>> = {}) {
    this.input = input;
    if (input.saveImage) this.save = image => input.saveImage!(image);
    this.restricted = restricted;
    const hosted = restricted ? undefined : input.hosted;
    this.hosted = hosted;
    this.policy = restricted || hosted ? undefined : policy;
    const native = this.policy ? [...nativeArgs(extensions, this.policy.builtins), '-e', this.policy.extension] : nativeArgs(extensions);
    const launch = harnessLaunch(restricted?.bin ?? binary, [
      '--mode', 'rpc', '--session-dir', stateDir,
      ...(restricted ? [] : ['--session-id', input.id]),
      '--offline', '--no-approve', '--no-mcp', ...(restricted ? ['--no-skills'] : []), '--no-prompt-templates',
      ...(restricted?.args ?? (hosted ? hostedArgs(hosted) : native)),
    ]);
    const policyEnv = this.policy ? { [POLICY_ENV]: this.policy.text, [POLICY_NONCE_ENV]: this.policy.nonce } : {};
    // The owner's variables (设置 › Harness › 环境变量) go over the station's own; the launch's own protocol variables
    // over them, and last the session's marker (preview.ts sessionMarker), by which 端口 names this session for a server
    // its tools start. A restricted Pi keeps its minimal environment (it has no shell).
    this.child = spawn(launch.command, launch.args, { cwd: restricted?.cwd ?? hosted?.cwd ?? input.cwd,
      env: restricted?.env ?? { ...childEnv(), ...variables, ...input.env, ...hosted?.env, ...policyEnv, [sessionMarker]: input.id }, stdio: 'pipe', windowsHide: true });
    this.child.once('exit', (code, signal) => { this.exitStatus = { code, signal }; });
    // The end of stderr is the exit's diagnostic; a restricted Pi's is not kept.
    this.frames = attachPi(this.child, record => this.read(record), {
      maxLineBytes: rpcLineLimit, stderrBytes: restricted ? 0 : 2048,
      log: text => console.warn(`[pi] ${text}`),
      onOverlong: () => { if (!this.closing) this.shutdown(new Error('Pi RPC record exceeds the size limit')); },
      onExit: info => void this.exited(info.stderrTail),
    });
    this.child.once('error', error => this.shutdown(error));
    this.child.stdin.on('error', error => this.shutdown(error));
    this.child.stdout.on('error', error => this.shutdown(error));
    this.child.stderr.on('error', error => this.shutdown(error));
    this.childClosed = this.closed.promise;
  }

  /** The frames reported the exit (every record of the process went through read()). */
  private async exited(diagnostic: string) {
    clearTimeout(this.killTimer);
    const { code, signal } = this.exitStatus ?? { code: null, signal: null };
    let error = this.failure;
    if (!this.closing && (code !== 0 || !this.ready || this.running || this.turn)) {
      error = new Error(`Pi RPC exited (${signal ?? code})${diagnostic ? `: ${diagnostic}` : ''}`);
    }
    this.closing = true;
    this.clear(error ?? new Error('Pi RPC exited'));
    if (this.restricted) await this.restricted.cleanup().catch(() => {});
    this.closed.resolve();
    if (this.ready) this.input.onExit(error);
  }

  async initialize(stateDir: string) {
    const deadline = setTimeout(() => this.shutdown(new Error('Pi RPC startup timed out')), 25_000);
    try {
      const response = await this.request('get_state');
      const state = record(response.data);
      if (state?.sessionId !== this.input.id || typeof state.sessionFile !== 'string' ||
          (this.restricted ? state.sessionFile !== this.restricted.sessionFile : dirname(resolve(state.sessionFile)) !== stateDir)) {
        throw new Error('Pi RPC returned a different session or session directory');
      }
      this.observed = piRuntimeOptions(state);
      if (this.restricted) {
        const commands = record((await this.request('get_commands')).data)?.commands;
        if (!this.restrictedReady || !Array.isArray(commands) || commands.length ||
            !sameModel(this.restricted.selected, this.observed.model) || !this.restrictedModelMatches(state)) {
          throw new Error('Pi did not confirm the restricted tools, commands and model.');
        }
      }
      if (this.hosted) {
        const commands = record((await this.request('get_commands')).data)?.commands;
        if (!this.hostedReady || !Array.isArray(commands) || commands.length) throw new Error('Pi did not confirm the session\'s only tools and commands.');
      }
      // Pi runs session_start before it reads stdin: the policy's startup proof came before this first response.
      if (this.policy && !this.policyReady) throw new Error('Pi did not prove the session\'s access policy.');
      if (this.input.requested) await this.configure(this.input.requested);
      if (this.restricted) this.input.authorizePermissionApplication?.();
      if (this.closing) throw new Error('Pi RPC closed during startup');
      this.ready = true;
    } catch (error) {
      this.close();
      if (this.restricted) await this.childClosed;
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  options(): RuntimeOptions { return { ...this.observed, busy: this.running || this.observed.busy }; }

  /** The launch's point once it runs: a restricted Pi's once its startup proved the profile; none for a hosted session. */
  access() {
    if (!this.ready || this.closing || this.hosted || (this.restricted && !this.restrictedReady) || (this.policy && !this.policyReady)) {
      return undefined;
    }
    return this.input.access ?? allowAll;
  }

  /** The extension commands and skills this Pi loaded (its prompt templates are off: --no-prompt-templates). */
  async commands(): Promise<SessionCommand[]> {
    return sessionCommands(record((await this.request('get_commands')).data)?.commands, 'extension');
  }

  /** Retiring this runtime (a rewind, a permission change) would end its background work: the host refuses those meanwhile. */
  permissionsBusy() { return this.background.size > 0; }

  /** An extension's entry about its background work becomes the host's `background_task`; the raw entry stays here. */
  private backgroundEntry(value: unknown): void {
    const task = piBackgroundTask(value);
    if (!task) return;
    const key = `${task.kind}:${task.taskId}`;
    if (task.status === 'running') this.background.add(key);
    else this.background.delete(key);
    this.input.onEvent(task);
  }

  private restrictedModelMatches(state: unknown) {
    const native = record(record(state)?.model);
    const permitted = this.restricted?.models.find(model => model.provider === native?.provider && model.id === native?.id);
    return permitted !== undefined && native?.api === 'openai-completions' && native.baseUrl === permitted.baseUrl;
  }

  async configure(picks: HarnessPicks): Promise<void> {
    if (this.restricted && picks.model && !this.restricted.models.some(model => sameModel(model, picks.model))) {
      throw new Error('Model is outside the restricted Pi configuration.');
    }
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
        const native = (await this.request('get_state')).data;
        if (this.restricted && !this.restrictedModelMatches(native)) throw new Error('Pi returned an unverified model endpoint.');
        const state = piRuntimeOptions(native);
        this.observed = state;
        // Active runtime capabilities can differ from the isolated workstation catalog.
        const levels = record((await this.request('get_available_thinking_levels').catch(() => undefined))?.data)?.levels;
        if (Array.isArray(levels)) state.efforts = piEfforts.filter(level => levels.includes(level));
      } catch {
        this.observed = {};
        if (this.restricted) this.shutdown(new Error('Pi could not confirm its restricted model.'));
      } finally { clearTimeout(deadline); }
    }
    if (this.restricted && this.closing) throw new Error('Pi could not confirm its restricted model.');
    if (picks.model && !sameModel(picks.model, this.observed.model)) throw new Error('Pi did not report the selected model');
  }

  private validatePrompt(text: string): void {
    if ((this.restricted || this.hosted) && text.trimStart().startsWith('/')) throw new Error('Slash commands are disabled in restricted Pi.');
  }

  async prompt(text: string, images?: readonly ImageAttachment[]): Promise<void> {
    this.validatePrompt(text);
    if (this.closing) throw new Error('Pi RPC is closed');
    if (this.turn || this.running || this.stop) throw new Error('Pi session is busy');
    const turn: Turn = { accepted: false, cancelRequested: false };
    this.turn = turn;
    this.assistantError = undefined;
    const compact = images?.length ? null : /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (compact) {
      // Pi's RPC reads no `/compact` prompt (the command is its TUI's): its manual compaction, answered when it ends,
      // with the rest of the line as the instructions. A stop cancels it (abort); Pi's refusal is the turn's error.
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
      // Apply the response in wire order, including when a later event is in the same chunk.
      const disposition = record(response.data)?.disposition;
      if (!this.running && (turn.settled || disposition === 'handled')) {
        this.finishPrompt(turn, turn.settled?.aborted ?? turn.cancelRequested);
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

  async deliver(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[]): Promise<void> {
    this.validatePrompt(text);
    if (this.closing) throw new Error('Pi RPC is closed');
    if (this.stop) throw new Error('Pi session is stopping');
    // Pi runs no agent turn while it compacts: a steer or follow-up would not be taken in. Nothing is written.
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
      if (deliveries.length) {
        // An RPC input handler may finish and enqueue after the first clear_queue.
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
    const dialog = this.dialogs.get(id);
    if (!dialog || (dialog.expiresAt !== undefined && dialog.expiresAt <= Date.now())) {
      throw new Error('Pi input request is no longer pending');
    }
    let response: RecordValue;
    if (value.cancelled === true) response = { cancelled: true };
    else if (dialog.method === 'confirm' && typeof value.confirmed === 'boolean') response = { confirmed: value.confirmed };
    else if (dialog.method !== 'confirm' && typeof value.value === 'string' &&
             (dialog.method !== 'select' || (Array.isArray(dialog.options) && dialog.options.includes(value.value)))) {
      response = { value: value.value };
    } else throw new Error('Invalid Pi input response');
    const sent = this.write({ type: 'extension_ui_response', id, ...response });
    this.closeDialog(id);
    await sent;
  }

  close(): void {
    this.shutdown();
  }

  private shutdown(error?: Error) {
    if (this.closing) return;
    this.closing = true;
    this.failure = error;
    this.clear(error ?? new Error('Pi RPC closed'));
    // EOF requests disposal and gives Pi time to finish writing its session.
    this.frames.closeInput();
    this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), 3_000);
    this.killTimer.unref();
  }

  /** Ends every command still waiting with `error`, and every open dialog. */
  private clear(error: Error) {
    if (!this.stopping.signal.aborted) this.stopping.abort(error);
    for (const id of this.dialogs.keys()) this.closeDialog(id);
  }

  private write(event: RecordValue): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Pi RPC is closed'));
    return this.frames.write(event);
  }

  /**
   * One command and its response (`onSuccess` runs at the response's place in the stream). It rejects with Pi's
   * refusal, with the reason this runtime stopped or exited, or — after shutting the runtime down — with why the
   * command could not be written.
   */
  private request(command: Command, payload: RecordValue = {}, onSuccess?: (response: RecordValue) => void): Promise<RecordValue> {
    if (this.closing) return Promise.reject(new Error('Pi RPC is closed'));
    const { signal } = this.stopping;
    return this.frames.request(signal, { ...payload, type: command }, onSuccess).catch((error: unknown) => {
      if (signal.aborted) throw signal.reason;
      if (!(error instanceof PiCommandError)) this.shutdown(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
  }

  /** One stdout record (decodePi): a response is the frames' to pair; anything that is no JSON record ends the session. */
  private read({ json, raw: event }: PiRecord) {
    if (this.closing) return;
    if (!json || typeof event.type !== 'string') {
      this.shutdown(new Error('Pi RPC returned an invalid JSONL record'));
      return;
    }
    if (event.type !== 'response') this.receive(event);
  }

  private receive(event: RecordValue) {
    if (event.type === 'extension_ui_request') {
      if (this.restricted) {
        if (!this.ready && event.method === 'notify' && typeof event.message === 'string') {
          let startup: RecordValue | undefined;
          try { startup = record(JSON.parse(event.message)); } catch { /* not an attestation */ }
          if (startup?.nonce === this.restricted.nonce && startup.profile === this.restricted.profile && startup.hasUI === true &&
              Array.isArray(startup.tools) && startup.tools.length === this.restricted.tools.length &&
              this.restricted.tools.every(tool => (startup.tools as unknown[]).includes(tool))) this.restrictedReady = true;
          return;
        }
        if (!this.ready || this.restricted.profile !== 'confirm' || event.method !== 'confirm' ||
            event.title !== 'Approve workspace write') return;
      } else if (this.hosted) {
        if (this.hostedCall(event)) return;
      } else if (this.policyProof(event) || piExtensionHandshake(event)) {
        // The policy's startup proof, or a Bundle extension announcing itself (checked by pi-extensions.ts); not a
        // message for the page.
        return;
      }
      this.openDialog(event);
      return;
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const { toolCallId, toolName } = event;
      if (typeof toolCallId !== 'string' || !toolCallId || typeof toolName !== 'string' || !toolName) return;
      // A foreground Agent call of the Bundle extension reports its sub-agent in the details, read before bounding.
      let agent: RecordValue | undefined;
      if (event.type === 'tool_execution_start') {
        this.toolInputs.set(toolCallId, event.args);
      } else if (event.type === 'tool_execution_update') {
        if (!Object.hasOwn(event, 'partialResult')) return;
        if (!this.restricted) agent = piForegroundAgent(toolName, event.partialResult);
        event = { ...event, partialResult: boundedToolResult(event.partialResult) };
      } else {
        if (typeof event.isError !== 'boolean' || !Object.hasOwn(event, 'result')) return;
        const args = this.toolInputs.get(toolCallId);
        this.toolInputs.delete(toolCallId);
        // Pi's edit reports a unified patch in its details. A write reports none.
        const patch = record(record(event.result)?.details)?.patch;
        const diff = event.isError ? undefined : typeof patch === 'string' ? patch : argumentDiff(toolName, args);
        if (!this.restricted) agent = piForegroundAgent(toolName, event.result);
        // An isolated Agent call names its worktree in the details, which bounding drops (SA4).
        const worktree = this.restricted ? undefined : piAgentWorktree(toolName, event.result);
        // A read of a picture returns it inline: the host keeps it, the event carries its reference (history-images.ts).
        const { result, images: lifted } = liftImages(event.result, this.save);
        const images = toolImages(lifted);
        event = { ...event, result: boundedToolResult(result), ...(diff ? { diff } : {}), ...(worktree ? { worktree } : {}),
          ...(images.length ? { images } : {}) };
      }
      const update = agent && { type: 'subagent_update', toolCallId, toolName, agent };
      // The host saves a call's sub-agent with its end row, so the final state goes first; progress follows its frame.
      if (update && event.type === 'tool_execution_end') this.input.onEvent(update);
      this.input.onEvent(event);
      if (update && event.type !== 'tool_execution_end') this.input.onEvent(update);
      return;
    }
    const turn = this.turn;
    if (event.type === 'entry_appended' && !this.restricted) this.backgroundEntry(event.entry);
    if (event.type === 'agent_start') {
      this.running = true;
      if (turn) turn.settled = undefined;
      this.assistantError = undefined;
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
      }
    } else if (event.type === 'agent_settled') {
      this.running = false;
      this.observed.busy = false;
      this.toolInputs.clear();
      const aborted = event.aborted === true;
      const error = this.assistantError;
      this.assistantError = undefined;
      if (turn) turn.settled = { aborted };
      for (const id of this.dialogs.keys()) this.closeDialog(id);
      if (error && !aborted) this.input.onEvent({ type: 'prompt_error', errorMessage: error });
    } else if (event.type === 'compaction_end' && !this.running) {
      // A compaction ends without an agent round: an options read it made busy must not stick until the next round.
      this.observed.busy = false;
    }
    if (event.type === 'message_start' && record(event.message)?.role === 'assistant') for (const frame of this.calls.clear()) this.input.onEvent(frame);
    if (event.type === 'agent_settled') this.calls.clear();
    const out = event.type === 'agent_end' ? { type: 'agent_end' } : event.type === 'message_update' ? this.callUpdate(event)
      : projectMessageEvent(event, this.save);
    if (out && !unread(event)) this.input.onEvent(out);
    // A compaction that took place (not cancelled, not refused as needless) leaves a notice row, as Claude's does (#328).
    if (event.type === 'compaction_end' && event.aborted !== true && record(event.result)) {
      this.input.onEvent({ type: 'message_end', message: compactionNotice() });
    }
    // A listener can submit a new prompt as soon as an independent run settles.
    if (event.type === 'agent_settled' && turn?.accepted) this.finishPrompt(turn, event.aborted === true);
    if (event.type === 'agent_settled' || event.type === 'compaction_end') this.refreshUsage();
  }

  // Pi reports the context of the active branch, the session's running totals (sub-sessions and compaction summaries
  // included, rebuilt from its entries) and its compaction switch only on request. A settled run and a finished
  // compaction are the points they change.
  private refreshUsage(): void {
    if (this.closing) return;
    const state = this.request('get_state').catch(() => undefined);
    void Promise.all([this.request('get_session_stats'), state]).then(async ([response, stateResponse]) => {
      const data = record(response.data);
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
      const model = modelRef(native?.model, true) ?? this.observed.model;
      const size = usage?.contextWindow ?? record(native?.model)?.contextWindow;
      const contextWindow = isCount(size) && size > 0 ? size : undefined;
      // Owner ruling: with compaction settings in the project directory neither the threshold nor 「已关闭」 is shown,
      // since those settings may turn it back on. Otherwise Pi's switch and the global reserve decide.
      let autoCompact: number | false | undefined;
      const enabled = native?.autoCompactionEnabled;
      if (typeof enabled === 'boolean' && !await piProjectCompaction(this.restricted?.cwd ?? this.input.cwd).catch(() => true)) {
        if (!enabled) autoCompact = false;
        else if (model?.provider && contextWindow) {
          const agentDir = this.restricted?.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
          const reserve = await piReserveTokens(agentDir, { provider: model.provider, id: model.id }).catch(() => undefined);
          if (reserve !== undefined && contextWindow > reserve) autoCompact = contextWindow - reserve;
        }
      }
      if (this.closing) return;
      const stats = {
        ...(model?.provider ? { model: `${model.provider}/${model.id}` } : {}),
        ...(autoCompact !== undefined ? { autoCompact } : {}), ...(totals ? { totals } : {}),
      };
      this.input.onEvent({
        type: 'context_usage',
        ...(typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) ? { usedTokens: Math.round(usage.tokens) } : {}),
        ...(typeof usage?.contextWindow === 'number' ? { contextWindow: usage.contextWindow } : {}),
        ...(Object.keys(stats).length ? { stats } : {}),
      });
    }, () => undefined);
  }

  private finishPrompt(turn: Turn, aborted = false) {
    if (this.turn !== turn) return;
    this.turn = undefined;
    for (const id of this.dialogs.keys()) this.closeDialog(id);
    this.input.onEvent({ type: 'prompt_done', ...(aborted ? { aborted: true } : {}) });
  }

  private openDialog(event: RecordValue) {
    const { id, method, timeout } = event;
    if (typeof id === 'string' && typeof method === 'string' && ['confirm', 'select', 'input', 'editor'].includes(method)) {
      if (this.dialogs.has(id)) return;
      if (this.stop) {
        this.sendDialogResponse(id, { cancelled: true });
        return;
      }
      const dialog: Dialog = { method, options: event.options };
      if (typeof timeout === 'number' && timeout > 0 && timeout <= 2_147_483_647) {
        dialog.expiresAt = Date.now() + timeout;
        dialog.timer = setTimeout(() => this.closeDialog(id), timeout);
      }
      this.dialogs.set(id, dialog);
      if (dialog.expiresAt !== undefined) event = { ...event, expiresAt: dialog.expiresAt };
    }
    this.input.onEvent(event);
  }

  /**
   * The policy extension's startup proof (PROTOCOL.md §12.2), true when the event is one: before the session is ready,
   * the launch's nonce, the SHA-256 of the policy it was given, a dialog-capable UI, and no active tool the launch did
   * not name (a named one may be absent: `ask_question` comes from the operator's own extension, when there is one).
   */
  private policyProof(event: RecordValue): boolean {
    const policy = this.policy;
    if (!policy || event.method !== 'notify' || typeof event.message !== 'string') return false;
    let proof: RecordValue | undefined;
    try { proof = record(JSON.parse(event.message)); } catch { return false; }
    if (proof?.polyforgeExtension !== POLICY_EXTENSION) return false;
    const tools = proof.tools;
    if (!this.ready && proof.nonce === policy.nonce && proof.digest === policyDigest(policy.text) && proof.hasUI === true &&
        Array.isArray(tools) && tools.every(tool => typeof tool === 'string' && policy.tools.includes(tool))) {
      this.policyReady = true;
    }
    return true;
  }

  /**
   * A hosted-tools session's own requests (HostToolsLaunch): before it is ready, the extension's handshake, which must
   * carry the launch's nonce and exactly its tools; then each tool call's bridge dialog, answered by the host. True when
   * the event was one of them (the page never sees these); any other notify of the handshake phase is dropped too.
   */
  private hostedCall(event: RecordValue): boolean {
    const hosted = this.hosted!;
    if (event.method === 'notify') {
      if (this.ready || typeof event.message !== 'string') return false;
      let hello: RecordValue | undefined;
      try { hello = record(JSON.parse(event.message)); } catch { /* not the handshake */ }
      const tools = hello?.tools;
      if (hello?.polyforgeExtension === hosted.id && hello.nonce === hosted.nonce && Array.isArray(tools) &&
          tools.length === hosted.tools.length && hosted.tools.every(tool => tools.includes(tool))) this.hostedReady = true;
      return true;
    }
    if (event.method !== 'input' || event.title !== hosted.bridge || typeof event.id !== 'string') return false;
    const id = event.id;
    const request = typeof event.placeholder === 'string' ? event.placeholder : '';
    void hosted.call(request).then(value => value, () => JSON.stringify({ ok: false, error: 'The host could not answer the tool call.' }))
      .then(value => { if (!this.closing) this.sendDialogResponse(id, { value }); });
    return true;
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

/**
 * `variables`: the owner's Pi variables (harness-env.ts piVariables), read at each start, so a change saved in Settings
 * reaches the next Pi; a running one keeps what it started with.
 */
export function createPiAdapter(select = executable as () => string | undefined, extensions: PiExtensions = bundledExtensions,
  policyExtension = bundledPolicy, variables: () => Readonly<Record<string, string>> = () => ({})): Adapter {
  return {
    accessCapability(cwd, requested, stateDir) {
      const binary = select();
      return binary ? restrictedPiCapability(binary, cwd, requested, stateDir)
        : Promise.resolve({ refusal: access => sameAccess(access, allowAll) ? undefined : restrictedPiMissing });
    },
    async extensionStatus() {
      const binary = select();
      return binary ? extensions.status(binary) : undefined;
    },
    async catalog(cwd) {
      const binary = select();
      return binary ? piCatalog(await readPi(cwd, binary)) : null;
    },
    async available() {
      const binary = select();
      return !!binary && new Promise<boolean>(resolve => {
        const launch = harnessLaunch(binary, ['--offline', '--version']);
        execFile(launch.command, launch.args, {
          env: childEnv(), timeout: 5_000, killSignal: 'SIGKILL', windowsHide: true,
        }, error => resolve(!error));
      });
    },
    async start(input) {
      const binary = select();
      if (!binary) throw new Error('Pi executable not found.');
      const stateDir = resolve(input.stateDir);
      if (input.hosted) {
        // Its one extension is the launch's, not the Bundle's (no self-check); no permission profile applies.
        const runtime = new PiRuntime(input, stateDir, binary, undefined, undefined, undefined, variables());
        await runtime.initialize(stateDir);
        return runtime;
      }
      // The point's dev.30 path: 全部放行 → the native Pi; a hard point → the restricted Pi (pi-restricted.ts).
      if (input.access === undefined || sameAccess(input.access, allowAll)) {
        const native = async (launch?: PiExtensionLaunch) => {
          const runtime = new PiRuntime(input, stateDir, binary, undefined, launch, undefined, variables());
          await runtime.initialize(stateDir);
          return runtime;
        };
        const launch = await extensions.launch(binary);
        if (!launch) return native();
        try {
          return await native(launch);
        } catch (error) {
          // Pi exits on an extension it cannot load: this installation goes without them, starting with this session.
          if (!await extensions.startFailed(binary, error)) throw error;
          return native();
        }
      }
      const profile = restrictedPiProfile(input.access);
      if (!profile) {
        // A soft point: the native Pi under the policy extension. Its startup proof is required, and a start that dies
        // (the policy failing to load among them) is the session's failure — never a start without the policy.
        input.authorizePermissionApplication?.();
        const launch = await extensions.launch(binary);
        const compiled = compilePiSession(input.access, {
          cwd: input.cwd, readOnlyTools: (launch?.tools ?? []).filter(tool => bundleReadOnlyTools.includes(tool)),
        });
        if (compiled.restricted || !compiled.policy) throw new Error('Unsupported Pi permission point');
        const builtins = compiled.tools;
        const policy: PolicyLaunch = { extension: policyExtension, text: JSON.stringify(compiled.policy), nonce: randomUUID(),
          builtins, tools: [...builtins, ...(launch?.tools ?? [])] };
        try {
          const runtime = new PiRuntime(input, stateDir, binary, undefined, launch, policy, variables());
          await runtime.initialize(stateDir);
          return runtime;
        } catch (error) {
          // A Bundle extension it died on is left out of later starts (pi-extensions.ts); this one still fails.
          await extensions.startFailed(binary, error);
          throw error;
        }
      }
      input.authorizePermissionApplication?.();
      const restricted = await prepareRestrictedPi(input, stateDir, binary, profile);
      let runtime: PiRuntime;
      try {
        input.authorizePermissionApplication?.();
        await restricted.prepareSession();
        input.authorizePermissionApplication?.();
        runtime = new PiRuntime(input, stateDir, binary, restricted);
      } catch (error) {
        await restricted.cleanup();
        throw error;
      }
      await runtime.initialize(stateDir);
      return runtime;
    },
  };
}

export const pi = createPiAdapter();
