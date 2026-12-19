// acp.ts — ACP JSON-RPC records for the session adapter and the supervision Sink. The decoder reads the frame
// layer's messages; the helpers keep tool, usage and prompt-result interpretation vendor-neutral.

import { sessionCommands, type SessionCommand } from '@polyforge/contract';
import { decodeAcp, type AcpMessage, type AcpResponse } from '../frame/acp.ts';
import { boundedArgs, type Frame } from './claude.ts';
import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText, OutputThinking } from './supervise.ts';

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): Frame => isObject(value) ? value : {};

export interface AcpUpdate {
  sessionId: string;
  type: string;
  update: Frame;
}

/** The session/update carried by one notification, or null for any other frame or a malformed update. */
export function acpUpdateOf(message: AcpMessage): AcpUpdate | null {
  if (message.kind !== 'notification' || message.method !== 'session/update' || !isObject(message.params)) return null;
  const params = message.params;
  const update = params.update;
  if (!isObject(update)) return null;
  return { sessionId: str(params.sessionId), type: str(update.sessionUpdate), update };
}

/** The text of an ACP content block (a plain string or a text block). */
export function acpContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  const block = record(content);
  return block.type === 'text' ? str(block.text) : '';
}

export interface AcpPromptResult {
  ok: boolean;
  stopReason: string;
  error?: string;
}

/** The result of a session/prompt response: normal end or cancellation is ok; every other reason is a failure. */
export function acpPromptResult(response: AcpResponse): AcpPromptResult {
  if (response.error) return { ok: false, stopReason: '', error: `ACP session/prompt failed (${response.error.code}): ${response.error.message}` };
  if (!isObject(response.result)) return { ok: false, stopReason: '', error: 'ACP session/prompt returned an invalid result' };
  const stopReason = str(response.result.stopReason);
  if (!stopReason) return { ok: false, stopReason: '', error: 'ACP session/prompt returned no stopReason' };
  if (stopReason === 'end_turn' || stopReason === 'cancelled') return { ok: true, stopReason };
  return { ok: false, stopReason, error: `ACP stopReason=${stopReason}` };
}

export interface AcpUsageUpdate {
  used?: number;
  size?: number;
}

/** A usage_update's used and size counts when each is a non-negative safe integer. */
export function acpUsageUpdate(update: Frame): AcpUsageUpdate | null {
  const used = count(update.used) ? update.used : undefined;
  const size = count(update.size) && update.size > 0 ? update.size : undefined;
  return used === undefined && size === undefined ? null : { ...(used !== undefined ? { used } : {}), ...(size !== undefined ? { size } : {}) };
}

export interface AcpTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** A prompt result's reported turn usage (vendor-neutral field names) when it carries positive counts. */
export function acpResultUsage(result: unknown): AcpTotals | null {
  if (!isObject(result)) return null;
  const meta = isObject(result._meta) ? result._meta : {};
  const usage = isObject(meta.usage) ? meta.usage : isObject(result.usage) ? result.usage : null;
  if (!usage) return null;
  const input = count(usage.inputTokens) ? usage.inputTokens : 0;
  const output = count(usage.outputTokens) ? usage.outputTokens : 0;
  const cacheRead = count(usage.cacheReadTokens) ? usage.cacheReadTokens
    : count(usage.cachedReadTokens) ? usage.cachedReadTokens
    : count(usage.cachedInputTokens) ? usage.cachedInputTokens : 0;
  const cacheWrite = count(usage.cacheWriteTokens) ? usage.cacheWriteTokens
    : count(usage.cachedWriteTokens) ? usage.cachedWriteTokens
    : count(usage.cacheCreationInputTokens) ? usage.cacheCreationInputTokens : 0;
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  return { input, output, cacheRead, cacheWrite };
}

/** The session's commands from an available_commands_update. */
export function acpCommands(update: Frame): SessionCommand[] {
  return sessionCommands(update.availableCommands);
}

export interface AcpTool {
  id: string;
  name: string;
  args: unknown;
  status: string;
  title: string;
  kind: string;
}

/** One tool_call or tool_call_update's identity, inputs and status. */
export function acpTool(update: Frame): AcpTool {
  const id = str(update.toolCallId);
  const title = str(update.title);
  const kind = str(update.kind);
  return { id, name: title || kind || id, args: update.rawInput, status: str(update.status), title, kind };
}

/** A tool update's content as public result content blocks (ACP content wrappers flattened). */
export function acpToolContent(update: Frame): unknown[] {
  const content: unknown[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      const block = record(item);
      if (block.type === 'content' && isObject(block.content)) content.push(block.content);
      else if (block.type === 'diff') {
        content.push({ type: 'text', text: `${str(block.path)}\n${str(block.newText || block.oldText)}` });
      } else if (isObject(item)) content.push(item);
    }
  }
  if (!content.length) {
    if (typeof update.rawOutput === 'string' && update.rawOutput) content.push({ type: 'text', text: update.rawOutput });
    else if (isObject(update.rawOutput)) content.push({ type: 'text', text: JSON.stringify(update.rawOutput) });
  }
  return content;
}

function argsText(args: unknown): string {
  if (args === undefined) return '';
  try { return boundedArgs(JSON.stringify(args)); } catch { return ''; }
}

/** The ACP supervision translator: notifications and prompt results into the standard Sink signals. */
export class AcpTranslator implements Translator {
  readonly #sink: Sink;
  readonly #tools = new Map<string, { name: string; ended: boolean }>();

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  name(): string {
    return 'acp';
  }

  granularity(): Granularity {
    return GranularityToken;
  }

  feed(line: string): void {
    const sink = this.#sink;
    const message = decodeAcp(line);
    if (!message) {
      sink.noise();
      return;
    }
    if (message.kind === 'response') {
      this.#tools.clear();
      if (message.error) {
        if (message.error.message) sink.errorSeen(message.error.message);
        else sink.noise();
        return;
      }
      if (!isObject(message.result) || typeof message.result.stopReason !== 'string') {
        sink.noise();
        return;
      }
      const result = acpPromptResult(message);
      if (result.ok) sink.turnEnded(true, '');
      else sink.turnEnded(false, result.error ?? 'ACP prompt failed');
      return;
    }
    if (message.kind === 'request') {
      if (message.method === 'session/request_permission') sink.alive();
      else sink.noise();
      return;
    }
    const update = acpUpdateOf(message);
    if (!update) {
      sink.noise();
      return;
    }
    const value = update.update;
    switch (update.type) {
      case 'agent_message_chunk': {
        const text = acpContentText(value.content);
        if (text) sink.modelOutput(OutputText);
        else sink.alive();
        return;
      }
      case 'agent_thought_chunk': {
        const text = acpContentText(value.content);
        if (text) sink.modelOutput(OutputThinking);
        else sink.alive();
        return;
      }
      case 'tool_call': {
        const tool = acpTool(value);
        if (!tool.id) { sink.noise(); return; }
        const ended = tool.status === 'completed' || tool.status === 'failed';
        this.#tools.set(tool.id, { name: tool.name, ended });
        sink.toolStart(tool.id, tool.name, argsText(tool.args));
        if (ended) {
          sink.toolEnd(tool.id, tool.name);
          sink.waitingModel();
        }
        return;
      }
      case 'tool_call_update': {
        const tool = acpTool(value);
        const known = tool.id ? this.#tools.get(tool.id) : undefined;
        const name = known?.name || tool.name;
        if (!tool.id || !name) { sink.noise(); return; }
        if (tool.status === 'completed' || tool.status === 'failed') {
          if (known?.ended) { sink.noise(); return; }
          if (!known) sink.toolStart(tool.id, name, argsText(tool.args));
          this.#tools.set(tool.id, { name, ended: true });
          sink.toolEnd(tool.id, name);
          sink.waitingModel();
        } else if (known) {
          sink.toolActive(tool.id);
        } else {
          this.#tools.set(tool.id, { name, ended: false });
          sink.toolStart(tool.id, name, argsText(tool.args));
          sink.toolActive(tool.id);
        }
        return;
      }
      case 'usage_update':
        sink.alive();
        return;
      case 'available_commands_update':
      case 'current_mode_update':
      case 'config_option_update':
      case 'session_info_update':
        sink.noise();
        return;
      case 'plan':
        sink.alive();
        return;
      default:
        sink.noise();
    }
  }

  exit(info: ExitInfo): void {
    this.#sink.processExit(info);
  }
}
