// Generic Agent Client Protocol adapter: initialize negotiation, session/new or session/resume, protocol
// session id persistence under the session's stateDir, and the session's streamed updates, tools, usage and
// permission requests. It carries no vendor policy and is assembled only by a caller that injects its command.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PfError, writeAsync } from '@polyforge/kernel';
import type { Catalog, CatalogModel, RuntimeOptions, SessionCommand } from '@polyforge/contract';
import { attachAcp, type AcpFrames, type AcpId, type AcpMessage, type AcpRequest, type AcpResponse } from '../frame/index.ts';
import {
  acpCommands, acpContentText, acpPromptResult, acpResultUsage, acpTool, acpToolContent, acpUpdateOf, acpUsageUpdate,
} from '../parse/index.ts';
import type { AcpTotals, AcpUpdate } from '../parse/index.ts';
import { allowAll, sameAccess } from '../access/index.ts';
import type { Access, StepAccess } from '../access/index.ts';
import { noteStepProcesses } from '../runtime/proc/procinfo_darwin.ts';
import { stepEnv } from '../runtime/proc/stepenv.ts';
import { projectImageBlocks } from '../history-images.ts';
import type { HistoryImage, RawImage } from '../history-images.ts';
import { markTurn, turnErrorNotice } from './types.ts';
import type { Adapter, ImageAttachment, Runtime, RuntimeInput } from './types.ts';

export const acpStateName = 'acp-session.json';
const maxFrame = 32 * 1024 * 1024;
const defaultHandshakeMs = 10_000;
const defaultOptionMs = 5_000;
const permissionTimeout = 30 * 60_000;
const cancelWaitMs = 500;
const establishedName = 'acp-established';
const defaultCatalogCleanupMs = 10_000;

export type AcpPermissionOption = { optionId: string; name: string; kind: string };
export type AcpPermissionDecision = 'allow' | 'deny' | 'confirm';
export interface AcpPermissionContext {
  access: Access;
  step?: StepAccess;
  unattended: boolean;
  cwd: string;
  toolCall: Record<string, unknown>;
  options: readonly AcpPermissionOption[];
}
export interface AcpPolicy {
  /** Refusal reason for a session access point; undefined supports it. */
  sessionRefusal?(access: Access): string | undefined;
  /** Refusal reason for a Step access declaration; undefined supports it. */
  stepRefusal?(access: StepAccess): string | undefined;
  /** Launch additions when the access point was accepted (vendor rules supplied by registration). */
  launch?(input: RuntimeInput): { args?: readonly string[]; env?: Readonly<Record<string, string>> } | undefined;
  /** Full child environment for a policy-configured launch; absent keeps the generic merge. */
  environment?(input: RuntimeInput, extra: Readonly<Record<string, string>>): Record<string, string>;
  /** Extra session/new and session/resume fields (vendor metadata such as system prompt append). */
  sessionParams?(input: RuntimeInput): Record<string, unknown> | undefined;
  /** Default mode applied after the session is established (when the agent advertises modes). */
  defaultMode?: string;
  /** Decides one permission request from the actual tool call and access point. */
  permission?(ctx: AcpPermissionContext): AcpPermissionDecision;
}

export interface AcpCatalogSession {
  sessionId: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Those of the account it was made on, which go before a subcommand. */
  accountArgs: readonly string[];
}

export interface AcpCatalogCleanup extends AcpCatalogSession {
  timeoutMs: number;
}

export interface AcpAdapterOptions {
  args?: readonly string[];
  /** The account in use, read at every start; its arguments go before `args`. Absent for a harness of one account. */
  account?(): { key: string; name: string; args: readonly string[] };
  env?: Readonly<Record<string, string>>;
  policy?: AcpPolicy;
  /** Whether the executable is currently usable (installed, supported version); absent checks the path only. */
  available?: () => boolean | Promise<boolean>;
  handshakeTimeoutMs?: number;
  optionTimeoutMs?: number;
  /** Cleans up the one session a model catalog read created; only `catalog` invokes it. */
  cleanupSession?(session: AcpCatalogCleanup): void | Promise<void>;
  /** How long the cleanup may run before its hook must stop it; defaults to 10 s. */
  cleanupTimeoutMs?: number;
}

export type SelectAcp = () => string | undefined | Promise<string | undefined>;

interface Mapping {
  sessionId: string;
  totals?: AcpTotals;
}

type Turn = { token?: string; cancelled: boolean; settled: boolean; done: Promise<void>; resolveDone(): void };
type SegmentBlock = { kind: 'text'; text: string } | { kind: 'thinking'; thinking: string } | { kind: 'image'; image: Record<string, unknown> };
type Segment = { kind?: 'text' | 'thinking'; blocks: SegmentBlock[] };
type ToolState = { name: string; args?: unknown; ended: boolean; result?: unknown; images?: HistoryImage[] };
type Approval = {
  id: string;
  requestId: AcpId;
  options: Map<string, string>;
  timer: ReturnType<typeof setTimeout>;
  turn: Turn;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const str = (value: unknown): string => typeof value === 'string' ? value : '';

function readTotals(value: unknown): AcpTotals | undefined {
  if (!isRecord(value)) return undefined;
  const keys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  if (!keys.every(key => typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && (value[key] as number) >= 0)) return undefined;
  return { input: value.input as number, output: value.output as number, cacheRead: value.cacheRead as number, cacheWrite: value.cacheWrite as number };
}

async function readMapping(stateDir: string): Promise<Mapping | null> {
  const path = join(stateDir, acpStateName);
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PfError('', `ACP state could not be read: ${messageOf(error)}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new PfError('', 'ACP state is not valid JSON; refusing to create a new session'); }
  if (!isRecord(value) || typeof value.sessionId !== 'string' || !value.sessionId.trim()) {
    throw new PfError('', 'ACP state mapping has no session id; refusing to create a new session');
  }
  const totals = readTotals(value.totals);
  return { sessionId: value.sessionId, ...(totals ? { totals } : {}) };
}

async function hasHistory(stateDir: string): Promise<boolean> {
  try {
    const info = await stat(join(dirname(resolve(stateDir)), 'history.jsonl'));
    return info.isFile() && info.size > 0;
  } catch { return false; }
}

async function hasEstablished(stateDir: string): Promise<boolean> {
  try { return (await stat(join(stateDir, establishedName))).isFile(); } catch { return false; }
}

async function saveMapping(stateDir: string, sessionId: string, totals?: AcpTotals): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, acpStateName);
  await writeAsync(path, Buffer.from(JSON.stringify({ version: 1, sessionId, ...(totals ? { totals } : {}) })), 0o600);
  await writeFile(join(stateDir, establishedName), '1', { mode: 0o600, flag: 'wx' })
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
}

function failure(method: string, error: { code: number; message: string }): Error {
  return new Error(`ACP ${method} failed (${error.code}): ${error.message}`);
}

function resultObject(method: string, response: AcpResponse): Record<string, unknown> {
  if (response.error) throw failure(method, response.error);
  if (!isRecord(response.result)) throw new Error(`ACP ${method} returned an invalid result`);
  return response.result;
}

async function start(input: RuntimeInput, select: SelectAcp, options: AcpAdapterOptions,
  observe?: (catalog: Catalog | null) => void,
  onSessionCreated?: (session: AcpCatalogSession) => void): Promise<Runtime> {
  const mapping = await readMapping(input.stateDir);
  if (!mapping) {
    if (await hasHistory(input.stateDir)) {
      throw new PfError('', 'ACP session mapping is missing for a session with history; refusing to create a new session');
    }
    if (await hasEstablished(input.stateDir)) {
      throw new PfError('', 'ACP session mapping is missing for an established session; refusing to create a new session');
    }
  }
  const step = input.dispatch?.kind === 'step';
  let activeAccess: Access = allowAll;
  let activeStep: StepAccess | undefined;
  if (step) {
    if (input.access !== undefined && !sameAccess(input.access, allowAll)) {
      throw new PfError('', 'ACP step does not accept a session permission point');
    }
    const stepAccess = input.dispatch?.access;
    if (options.policy?.stepRefusal) {
      const reason = options.policy.stepRefusal(stepAccess ?? {});
      if (reason) throw new PfError('', reason);
      activeStep = stepAccess;
      input.authorizePermissionApplication?.();
    } else if (stepAccess !== undefined) {
      throw new PfError('', 'ACP adapter does not support step access points without an injected policy');
    }
  } else if (input.access !== undefined && !sameAccess(input.access, allowAll)) {
    const refuse = options.policy?.sessionRefusal;
    const reason = refuse ? refuse(input.access) : 'ACP adapter does not support this permission point without an injected policy';
    if (reason) throw new PfError('', reason);
    activeAccess = input.access;
    input.authorizePermissionApplication?.();
  } else {
    activeAccess = input.access ?? allowAll;
  }
  const unattended = step || input.env?.PF_ACTOR === 'butler';
  const policyLaunch = options.policy?.launch?.(input);
  const policyEnv = policyLaunch?.env ?? {};
  const env = options.policy?.environment
    ? options.policy.environment(input, options.env ?? {})
    : step
      ? stepEnv({ base: process.env, secrets: input.dispatch?.secrets ?? [], additions: { ...options.env, ...policyEnv, ...input.dispatch?.env } })
      : { ...process.env, ...options.env, ...input.env, ...policyEnv };
  if (options.available && !await options.available()) throw new Error('ACP executable is not available.');
  const command = await select();
  if (!command) throw new Error('ACP executable not found.');
  const account = options.account?.();
  const accountArgs = account?.args ?? [];
  const child = spawn(command, [...accountArgs, ...(options.args ?? []), ...(policyLaunch?.args ?? [])], { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  let started = false;
  let closing = false;
  let exited = false;
  let failureText: Error | undefined;
  let sessionId = '';
  let modelId: string | undefined;
  let availableModelIds: string[] = [];
  let modeId: string | undefined;
  let modelsSupported = false;
  let modesSupported = false;
  let imagePrompt = false;
  let listed: SessionCommand[] | undefined;
  let usedTokens: number | undefined;
  let contextWindowSize: number | undefined;
  let totals: AcpTotals | undefined = mapping?.totals;
  let turn: Turn | undefined;
  let segment: Segment | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let frames: AcpFrames;
  const tools = new Map<string, ToolState>();
  const approvals = new Map<string, Approval>();
  const save = input.saveImage && ((image: RawImage) => input.saveImage!(image));

  function emit(event: Record<string, unknown>): void {
    if (closing || exited) return;
    input.onEvent(event);
  }

  function clearTimers(): void {
    if (stopTimer) clearTimeout(stopTimer);
    if (killTimer) clearTimeout(killTimer);
    stopTimer = undefined;
    killTimer = undefined;
  }

  function applyModelOption(value: string): void {
    if (modelId && modelId !== value && modelId.startsWith(`${value}-`)) return;
    if (availableModelIds.includes(value)) { modelId = value; return; }
    const variants = availableModelIds.filter(id => id.startsWith(`${value}-`));
    if (variants.length) {
      modelId = modelId && variants.includes(modelId) ? modelId
        : variants.find(id => id.endsWith('-high')) ?? variants[0]!;
      return;
    }
    modelId = value;
  }

  function applyConfigOptionsList(value: unknown): void {
    if (!Array.isArray(value)) return;
    for (const raw of value) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.currentValue !== 'string' || !raw.currentValue) continue;
      if (raw.id === 'mode') modeId = raw.currentValue;
      else if (raw.id === 'model') applyModelOption(raw.currentValue);
    }
  }

  function catalogOf(reply: Record<string, unknown>): Catalog | null {
    const models = isRecord(reply.models) ? reply.models : null;
    if (!models || !Array.isArray(models.availableModels)) return null;
    const rows: CatalogModel[] = [];
    for (const raw of models.availableModels) {
      if (!isRecord(raw) || typeof raw.modelId !== 'string' || !raw.modelId.trim()) continue;
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.modelId;
      rows.push({ id: raw.modelId, name });
    }
    if (!rows.length) return null;
    const current = typeof models.currentModelId === 'string' && rows.some(row => row.id === models.currentModelId)
      ? models.currentModelId : rows[0]!.id;
    return { models: rows, defaultModel: { id: current } };
  }

  function applySession(reply: Record<string, unknown>): void {
    modelsSupported = false;
    modesSupported = false;
    const models = isRecord(reply.models) ? reply.models : null;
    if (models) {
      modelsSupported = typeof models.currentModelId === 'string' || Array.isArray(models.availableModels);
      availableModelIds = Array.isArray(models.availableModels) ? models.availableModels.flatMap(raw =>
        isRecord(raw) && typeof raw.modelId === 'string' && raw.modelId.trim() ? [raw.modelId] : []) : [];
      if (typeof models.currentModelId === 'string' && models.currentModelId) modelId = models.currentModelId;
      else if (availableModelIds.length) modelId = availableModelIds[0];
    }
    const modes = isRecord(reply.modes) ? reply.modes : null;
    if (modes) {
      modesSupported = typeof modes.currentModeId === 'string' || Array.isArray(modes.availableModes);
      if (typeof modes.currentModeId === 'string' && modes.currentModeId) modeId = modes.currentModeId;
    }
    applyConfigOptionsList(reply.configOptions);
    observe?.(catalogOf(reply));
  }

  function emitUsage(): void {
    if (usedTokens === undefined && contextWindowSize === undefined && !totals && !modelId) return;
    const stats = { ...(modelId ? { model: modelId } : {}), ...(totals ? { totals } : {}) };
    emit(markTurn({
      type: 'context_usage',
      ...(usedTokens !== undefined ? { usedTokens } : {}),
      ...(contextWindowSize !== undefined ? { contextWindow: contextWindowSize } : {}),
      ...(Object.keys(stats).length ? { stats } : {}),
    }, turn?.token));
  }

  function assistant(content: unknown[]): Record<string, unknown> {
    return { role: 'assistant', content, timestamp: Date.now(), ...(modelId ? { model: modelId } : {}) };
  }

  function flushSegment(): void {
    if (!segment) return;
    const current = segment;
    segment = undefined;
    if (!current.blocks.length) return;
    const content = current.blocks.map(block => block.kind === 'text' ? { type: 'text', text: block.text }
      : block.kind === 'thinking' ? { type: 'thinking', thinking: block.thinking } : block.image);
    emit({ type: 'message_end', message: assistant(content) });
  }

  function streamChunk(kind: 'text' | 'thinking', text: string): void {
    if (!text) return;
    if (segment?.kind && segment.kind !== kind) flushSegment();
    if (!segment) {
      segment = { blocks: [] };
      emit({ type: 'message_start', message: assistant([]) });
    }
    segment.kind ??= kind;
    const last = segment.blocks.at(-1);
    if (last?.kind === kind) {
      if (last.kind === 'text') last.text += text;
      else if (last.kind === 'thinking') last.thinking += text;
    } else {
      segment.blocks.push(kind === 'text' ? { kind: 'text', text } : { kind: 'thinking', thinking: text });
    }
    const contentIndex = segment.blocks.length - 1;
    emit({
      type: 'message_update',
      assistantMessageEvent: kind === 'text'
        ? { type: 'text_delta', contentIndex, delta: text }
        : { type: 'thinking_delta', contentIndex, delta: text },
    });
  }

  function streamImage(block: Record<string, unknown>): void {
    if (!segment) {
      segment = { blocks: [] };
      emit({ type: 'message_start', message: assistant([]) });
    }
    const projected = projectImageBlocks([block], save, true).content[0];
    segment.blocks.push({ kind: 'image', image: isRecord(projected) ? projected : { type: 'image' } });
  }

  function echoUser(text: string, images: readonly ImageAttachment[]): void {
    const blocks: Record<string, unknown>[] = [];
    if (text) blocks.push({ type: 'text', text });
    for (const image of images) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    const projected = projectImageBlocks(blocks, save, true);
    emit({ type: 'message_end', message: { role: 'user', content: projected.content, timestamp: Date.now() } });
  }

  function handleUpdate(update: AcpUpdate): void {
    if (update.sessionId && sessionId && update.sessionId !== sessionId) return;
    const value = update.update;
    switch (update.type) {
      case 'agent_message_chunk':
        if (isRecord(value.content) && value.content.type === 'image') streamImage(value.content);
        else streamChunk('text', acpContentText(value.content));
        return;
      case 'agent_thought_chunk':
        streamChunk('thinking', acpContentText(value.content));
        return;
      case 'tool_call': {
        flushSegment();
        const tool = acpTool(value);
        if (!tool.id || !tool.name) return;
        const state: ToolState = { name: tool.name, args: tool.args, ended: false };
        const content = acpToolContent(value);
        if (content.length || value.rawOutput !== undefined) {
          const projected = projectImageBlocks(content, save, false);
          state.result = { content: projected.content };
          if (projected.images.length) state.images = projected.images;
          else delete state.images;
        }
        tools.set(tool.id, state);
        emit({ type: 'tool_execution_start', toolCallId: tool.id, toolName: tool.name, ...(tool.args !== undefined ? { args: tool.args } : {}) });
        if (tool.status === 'completed' || tool.status === 'failed') {
          state.ended = true;
          emit({ type: 'tool_execution_end', toolCallId: tool.id, toolName: tool.name, result: state.result ?? { content: [] },
            isError: tool.status === 'failed', ...(state.images?.length ? { images: state.images } : {}) });
        }
        return;
      }
      case 'tool_call_update': {
        const tool = acpTool(value);
        const known = tool.id ? tools.get(tool.id) : undefined;
        if (!tool.id) return;
        const name = known?.name || tool.name;
        if (!name) return;
        if (known?.ended) return;
        let state = known;
        if (!state) {
          flushSegment();
          state = { name, args: tool.args, ended: false };
          tools.set(tool.id, state);
          emit({ type: 'tool_execution_start', toolCallId: tool.id, toolName: name, ...(tool.args !== undefined ? { args: tool.args } : {}) });
        }
        const content = acpToolContent(value);
        if (content.length || value.rawOutput !== undefined) {
          const projected = projectImageBlocks(content, save, false);
          state.result = { content: projected.content };
          if (projected.images.length) state.images = projected.images;
          else delete state.images;
        }
        if (tool.status === 'completed' || tool.status === 'failed') {
          state.ended = true;
          emit({
            type: 'tool_execution_end', toolCallId: tool.id, toolName: name, result: state.result ?? { content: [] },
            isError: tool.status === 'failed', ...(state.images?.length ? { images: state.images } : {}),
          });
        } else if (state.result) {
          emit({ type: 'tool_execution_update', toolCallId: tool.id, toolName: name, partialResult: state.result });
        }
        return;
      }
      case 'usage_update': {
        const usage = acpUsageUpdate(value);
        if (!usage) return;
        if (usage.used !== undefined) usedTokens = usage.used;
        if (usage.size !== undefined) contextWindowSize = usage.size;
        emitUsage();
        return;
      }
      case 'available_commands_update':
        if (Array.isArray(value.availableCommands)) listed = acpCommands(value);
        return;
      case 'current_mode_update':
        if (typeof value.currentModeId === 'string' && value.currentModeId) modeId = value.currentModeId;
        return;
      case 'config_option_update':
        applyConfigOptionsList(value.configOptions);
        return;
      default:
        return;
    }
  }

  async function settleApproval(approval: Approval, outcome: string, respond = true): Promise<void> {
    if (!approvals.delete(approval.id)) return;
    clearTimeout(approval.timer);
    emit({ type: 'extension_ui_closed', id: approval.id });
    if (!respond || closing || exited) return;
    const result = outcome === 'cancelled'
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: outcome } };
    try { await frames.respond(approval.requestId, result); }
    catch (error) { fail(error); throw error; }
  }

  function clearApprovals(owner: Turn | undefined, respond: boolean): void {
    for (const approval of [...approvals.values()]) {
      if (owner !== undefined && approval.turn !== owner) continue;
      void settleApproval(approval, 'cancelled', respond).catch(() => {});
    }
  }

  function handlePermission(message: AcpRequest): void {
    const params = isRecord(message.params) ? message.params : null;
    if (!params) {
      void frames.fail(message.id, { code: -32602, message: 'Invalid params' }).catch(error => { if (!closing && !exited) fail(error); });
      return;
    }
    const sid = str(params.sessionId);
    if (sid && sessionId && sid !== sessionId) {
      void frames.fail(message.id, { code: -32004, message: 'Session not found' }).catch(error => { if (!closing && !exited) fail(error); });
      return;
    }
    if (!turn || turn.cancelled || closing || exited) {
      void frames.respond(message.id, { outcome: { outcome: 'cancelled' } }).catch(error => { if (!closing && !exited) fail(error); });
      return;
    }
    const labels: string[] = [];
    const optionMap = new Map<string, string>();
    const parsedOptions: AcpPermissionOption[] = [];
    for (const raw of Array.isArray(params.options) ? params.options : []) {
      if (!isRecord(raw) || typeof raw.optionId !== 'string' || !raw.optionId) continue;
      const base = str(raw.name).trim() || raw.optionId;
      let label = base;
      let suffix = 2;
      while (optionMap.has(label)) label = `${base} (${suffix++})`;
      optionMap.set(label, raw.optionId);
      labels.push(label);
      parsedOptions.push({ optionId: raw.optionId, name: base, kind: str(raw.kind) });
    }
    if (!labels.length) {
      void frames.respond(message.id, { outcome: { outcome: 'cancelled' } }).catch(error => { if (!closing && !exited) fail(error); });
      return;
    }
    const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
    const pick = (kind: 'allow_once' | 'reject_once') => parsedOptions.find(o => o.kind === kind);
    const respondWith = (option: AcpPermissionOption | undefined) => {
      const result = option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } };
      void frames.respond(message.id, result).catch(error => { if (!closing && !exited) fail(error); });
    };
    if (options.policy?.permission) {
      const decision = options.policy.permission({
        access: activeAccess, ...(activeStep ? { step: activeStep } : {}),
        unattended, cwd: input.cwd, toolCall, options: parsedOptions,
      });
      if (decision === 'allow') { respondWith(pick('allow_once')); return; }
      if (decision === 'deny' || (decision === 'confirm' && unattended)) { respondWith(pick('reject_once')); return; }
    }
    const subject = str(toolCall.title) || str(toolCall.kind) || '工具';
    const id = `acp-permission:${randomUUID()}`;
    const expiresAt = Date.now() + permissionTimeout;
    const approval: Approval = {
      id, requestId: message.id, options: optionMap, turn,
      timer: setTimeout(() => { void settleApproval(approval, 'cancelled').catch(() => {}); }, permissionTimeout),
    };
    approval.timer.unref();
    approvals.set(id, approval);
    emit({ type: 'extension_ui_request', id, method: 'select', title: `ACP 请求使用 ${subject}`, options: labels, expiresAt });
  }

  /** Reports that `current` failed. A turn the user stopped leaves no row, whatever its agent answered to the stop. */
  function turnFailed(current: Turn, error: string): void {
    if (!current.cancelled) emit({ type: 'message_end', message: turnErrorNotice(error) });
    emit(markTurn({ type: 'prompt_error', errorMessage: error, ...(current.cancelled ? {} : { recorded: true }) }, current.token));
  }

  async function finishTurn(response: AcpResponse): Promise<void> {
    if (!turn) return;
    const current = turn;
    if (current.settled) return;
    current.settled = true;
    const parsed = acpPromptResult(response);
    flushSegment();
    clearApprovals(current, true);
    if (!parsed.ok) turnFailed(current, (parsed.error ?? 'ACP prompt failed').slice(0, 2000));
    const usage = !response.error ? acpResultUsage(response.result) : null;
    if (usage) {
      totals = {
        input: (totals?.input ?? 0) + usage.input,
        output: (totals?.output ?? 0) + usage.output,
        cacheRead: (totals?.cacheRead ?? 0) + usage.cacheRead,
        cacheWrite: (totals?.cacheWrite ?? 0) + usage.cacheWrite,
      };
      await saveMapping(input.stateDir, sessionId, totals);
      if (closing || exited || turn !== current) { current.resolveDone(); return; }
      emitUsage();
    }
    emit({ type: 'agent_end' });
    turn = undefined;
    const aborted = current.cancelled || parsed.stopReason === 'cancelled';
    emit(markTurn({ type: 'agent_settled', ...(aborted ? { aborted: true } : {}) }, current.token));
    current.resolveDone();
  }

  function settleAborted(current: Turn): void {
    if (current.settled) return;
    current.settled = true;
    if (turn === current) turn = undefined;
    flushSegment();
    emit({ type: 'agent_end' });
    emit(markTurn({ type: 'agent_settled', aborted: true }, current.token));
    current.resolveDone();
  }

  function exitReported(info: { code: number; signal: string; stderrTail: string }): void {
    if (exited) return;
    clearApprovals(undefined, false);
    exited = true;
    clearTimers();
    const active = turn !== undefined;
    if (turn) turn.resolveDone();
    turn = undefined;
    segment = undefined;
    const error = failureText ?? (!closing && (info.code !== 0 || active) ? new Error(`ACP exited (${info.signal || info.code})`) : undefined);
    if (started) input.onExit(error, input.dispatch ? info.stderrTail : undefined);
  }

  frames = attachAcp(child, (message: AcpMessage, line: string) => {
    if (closing || exited) return;
    input.onRecord?.(line);
    if (message.kind === 'response') return;
    if (message.kind === 'request') {
      if (message.method === 'session/request_permission') {
        handlePermission(message);
        return;
      }
      void frames.fail(message.id, { code: -32601, message: `Method not found: ${message.method}` })
        .catch(error => { if (!closing && !exited) fail(error); });
      return;
    }
    const update = acpUpdateOf(message);
    if (update) handleUpdate(update);
  }, {
    maxLineBytes: maxFrame,
    log: text => console.warn(`[acp] ${text}`),
    onExit: exitReported,
    onOverlong: () => { if (!closing && !exited) fail(new Error('ACP frame exceeded workstation read limit')); },
  });

  function close(): void {
    if (closing || exited) return;
    clearApprovals(undefined, false);
    closing = true;
    if (turn) turn.resolveDone();
    turn = undefined;
    segment = undefined;
    noteStepProcesses(input.dispatch?.env, child.pid);
    frames.closeInput();
    stopTimer = setTimeout(() => { if (!exited) child.kill('SIGTERM'); }, 500);
    killTimer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 1500);
    stopTimer.unref();
    killTimer.unref();
  }

  function fail(error: unknown): void {
    failureText ??= error instanceof Error ? error : new Error(messageOf(error));
    close();
  }

  async function stopProcess(): Promise<void> {
    close();
    await frames.exited;
    clearTimers();
  }

  async function call(method: string, params: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const response = await frames.request(method, params, { timeoutMs }).response;
    return resultObject(method, response);
  }

  /** The page shows only a PfError's words: the agent's own say why this conversation cannot go on. */
  async function callToResume(...[method, params, timeoutMs]: Parameters<typeof call>): Promise<Record<string, unknown>> {
    const response = await frames.request(method, params, { timeoutMs }).response;
    if (response.error) throw new PfError('', response.error.message);
    return resultObject(method, response);
  }

  try {
    await spawned;
    const init = await call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'polyforge', version: '0.0.0' },
    }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
    if (init.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${String(init.protocolVersion)}`);
    if (init.agentCapabilities !== undefined && !isRecord(init.agentCapabilities)) {
      throw new Error('ACP initialize returned invalid capabilities');
    }
    const capabilities = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
    if (capabilities.promptCapabilities !== undefined && !isRecord(capabilities.promptCapabilities)) {
      throw new Error('ACP initialize returned invalid prompt capabilities');
    }
    if (capabilities.sessionCapabilities !== undefined && !isRecord(capabilities.sessionCapabilities)) {
      throw new Error('ACP initialize returned invalid session capabilities');
    }
    const promptCaps = isRecord(capabilities.promptCapabilities) ? capabilities.promptCapabilities : {};
    imagePrompt = promptCaps.image === true;
    const sessionCapabilities = isRecord(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
    const resumeSupported = sessionCapabilities.resume === true || isRecord(sessionCapabilities.resume);
    if (mapping) {
      if (!resumeSupported) {
        throw new Error('ACP agent does not support session/resume; refusing to start a new session');
      }
      const resumed = await callToResume('session/resume', {
        sessionId: mapping.sessionId, cwd: input.cwd, mcpServers: [],
        ...(options.policy?.sessionParams?.(input) ?? {}),
      }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
      if (resumed.sessionId !== undefined && (typeof resumed.sessionId !== 'string' || !resumed.sessionId)) {
        throw new Error('ACP session/resume returned an invalid session id');
      }
      sessionId = typeof resumed.sessionId === 'string' ? resumed.sessionId : mapping.sessionId;
      applySession(resumed);
    } else {
      const created = await call('session/new', {
        cwd: input.cwd, mcpServers: [],
        ...(options.policy?.sessionParams?.(input) ?? {}),
      }, options.handshakeTimeoutMs ?? defaultHandshakeMs);
      if (typeof created.sessionId !== 'string' || !created.sessionId.trim()) {
        throw new Error('ACP session/new did not return a session id');
      }
      sessionId = created.sessionId;
      onSessionCreated?.({ sessionId, command, cwd: input.cwd, env, accountArgs });
      await saveMapping(input.stateDir, sessionId);
      applySession(created);
    }
    if (options.policy?.defaultMode && modesSupported && modeId !== options.policy.defaultMode) {
      const reply = await call('session/set_mode', { sessionId, modeId: options.policy.defaultMode },
        options.optionTimeoutMs ?? defaultOptionMs);
      modeId = typeof reply.modeId === 'string' && reply.modeId ? reply.modeId : options.policy.defaultMode;
    }
    const wantedModel = input.requested?.model?.id;
    if (wantedModel) await applyModel(wantedModel, mapping ? callToResume : call);
  } catch (error) {
    await stopProcess();
    throw error;
  }

  async function applyModel(id: string, send = call): Promise<void> {
    if (!modelsSupported) throw new Error('ACP session does not advertise models');
    const reply = await send('session/set_model', { sessionId, modelId: id }, options.optionTimeoutMs ?? defaultOptionMs);
    const returned = reply.modelId;
    if (returned !== undefined && (typeof returned !== 'string' || !returned || returned !== id)) {
      throw new Error(`ACP session did not apply requested model ${id}${typeof returned === 'string' && returned ? `: ${returned}` : ''}`);
    }
    modelId = id;
  }

  started = true;

  return {
    protocol: 'acp',
    ...(account && { account: account.key }),
    continuable: true,
    access: () => closing || exited ? undefined : activeAccess,
    permissionsBusy: () => false,
    commands: async () => closing || exited ? undefined : listed,
    options: () => ({
      ...(modelId ? { model: { id: modelId } } : {}),
      ...(modeId ? { mode: modeId } : {}),
      busy: Boolean(turn),
    }) as RuntimeOptions,
    async configure(picks) {
      if (closing || exited) throw new Error('ACP process is closed');
      if (turn) throw new Error('ACP session is busy');
      if (picks.effort !== undefined) throw new Error('ACP does not support effort selection');
      const extra = picks as unknown as Record<string, unknown>;
      const mode = typeof extra.mode === 'string' ? extra.mode : undefined;
      if (mode !== undefined) {
        if (!modesSupported) throw new Error('ACP session does not advertise modes');
        const reply = await call('session/set_mode', { sessionId, modeId: mode }, options.optionTimeoutMs ?? defaultOptionMs);
        modeId = typeof reply.modeId === 'string' && reply.modeId ? reply.modeId : mode;
      }
      if (picks.model) await applyModel(picks.model.id);
    },
    async prompt(text: string, images: readonly ImageAttachment[] = [], turnId?: string) {
      if (turn) throw new Error('ACP session is busy');
      if (closing || exited) throw new Error('ACP process is closed');
      if (images.length && !imagePrompt) throw new Error('ACP agent does not advertise image prompts');
      const prompt: Record<string, unknown>[] = [];
      if (text) prompt.push({ type: 'text', text });
      for (const image of images) prompt.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      tools.clear();
      const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>();
      const current: Turn = { ...(turnId ? { token: turnId } : {}), cancelled: false, settled: false, done, resolveDone };
      turn = current;
      const pending = frames.request('session/prompt', { sessionId, prompt });
      try { await pending.written; }
      catch (error) {
        void pending.response.catch(() => {});
        current.settled = true;
        if (turn === current) turn = undefined;
        current.resolveDone();
        if (!closing && !exited) fail(error);
        throw error;
      }
      void pending.response.then(response => {
        if (closing || exited || turn !== current) return;
        void finishTurn(response).catch(error => fail(error));
      }, () => {
        if (closing || exited || turn !== current) return;
        current.settled = true;
        turn = undefined;
        turnFailed(current, 'ACP session/prompt failed before a response');
        emit(markTurn({ type: 'agent_settled' }, current.token));
        current.resolveDone();
      });
      emit({ type: 'agent_start' });
      echoUser(text, images);
    },
    async abort() {
      if (!turn || closing || exited) return;
      const current = turn;
      if (current.cancelled) { await current.done; return; }
      current.cancelled = true;
      clearApprovals(current, true);
      try { await frames.notify('session/cancel', { sessionId }); }
      catch (error) { fail(error); throw error; }
      if (closing || exited || turn !== current) return;
      flushSegment();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), cancelWaitMs);
        timer.unref();
      });
      const outcome = await Promise.race([current.done.then(() => 'done' as const), timeout]);
      if (timer) clearTimeout(timer);
      if (outcome === 'done' || current.settled || turn !== current || closing || exited) return;
      settleAborted(current);
      close();
      await frames.exited;
    },
    async answer(id, value) {
      const approval = approvals.get(id);
      if (!approval || !turn || approval.turn !== turn || closing || exited) {
        throw new Error('ACP permission request is no longer pending');
      }
      if (value.cancelled === true) {
        await settleApproval(approval, 'cancelled');
        return;
      }
      const label = typeof value.value === 'string' ? value.value : '';
      const optionId = approval.options.get(label);
      if (!optionId) throw new Error('Invalid ACP permission option');
      await settleApproval(approval, optionId);
    },
    async close() {
      await stopProcess();
    },
  };
}

function startCatalogCleanup(cleanup: NonNullable<AcpAdapterOptions['cleanupSession']>, session: AcpCatalogCleanup): void {
  try {
    void Promise.resolve(cleanup(session)).catch(() => {});
  } catch {
    // The hook reports its own failure; the catalog answer is already decided.
  }
}

/** Builds a generic ACP adapter around `select`; the caller injects the command and any launch options. */
export function createAcpAdapter(select: SelectAcp, options: AcpAdapterOptions = {}): Adapter {
  return {
    protocol: 'acp',
    ...(options.account && { account: options.account }),
    ...(options.policy?.sessionRefusal ? { accessCapability: async () => ({
      refusal: access => sameAccess(access, allowAll) ? undefined : options.policy!.sessionRefusal!(access),
    }) } : {}),
    available: async () => (options.available ? await options.available() : true) && !!await select(),
    catalog: async cwd => {
      const dir = await mkdtemp(join(tmpdir(), 'pf-acp-catalog-'));
      let runtime: Runtime | undefined;
      let found: Catalog | null = null;
      let created: AcpCatalogSession | undefined;
      try {
        runtime = await start({ id: 'acp-catalog', cwd, stateDir: join(dir, 'state'), access: allowAll,
          onEvent() {}, onExit() {} }, select, options, value => { found = value; }, session => { created = session; });
        return found;
      } catch { return null; }
      finally {
        if (runtime) await Promise.resolve(runtime.close()).catch(() => {});
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        if (created && options.cleanupSession) {
          startCatalogCleanup(options.cleanupSession, {
            ...created, timeoutMs: options.cleanupTimeoutMs ?? defaultCatalogCleanupMs,
          });
        }
      }
    },
    start: input => start(input, select, options),
  };
}
