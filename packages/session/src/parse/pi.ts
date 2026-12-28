// `pi --mode rpc` stdout: one JSON record per line. A provider failure rides the ordinary records as
// message.stopReason == "error" with message.errorMessage.

// agent_start; turn_start: a model call is about to start; message_start: a message (user or assistant) begins;
// message_update: assistantMessageEvent {type: thinking_delta | text_delta | …}; message_end; tool_execution_start:
// toolCallId, toolName, args; tool_execution_update: partialResult; tool_execution_end; turn_end: message, toolResults;
// agent_end: messages, willRetry; response, extension_ui_request, agent_settled, …: the RPC host protocol, never work.

import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText, OutputThinking, OutputToolCall, PiSubagentTool, fedRecord } from './supervise.ts';
import { boundedArgs, type Frame } from './claude.ts';
import { trimSpace } from '@polyforge/contract/host';
import { rawMember, type GoShape } from './gojson.ts';

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const obj = (value: unknown): Frame => isObject(value) ? value : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';

export interface PiMessage {
  raw: unknown;
  role: string;
  stopReason: string;
  errorMessage: string;
  model: string;
  provider: string;
  usage: Frame | undefined;
  content: unknown;
}

export interface PiAssistantEvent {
  raw: Frame;
  type: string;
  /** text_delta */
  delta: string;
}

/** One stdout line; a field that is absent or of the wrong JSON type reads as its zero value. */
export interface PiRecord {
  raw: Frame;
  /** False when the line is no JSON object. */
  json: boolean;
  type: string;
  /** message_start, message_end, turn_end */
  message: PiMessage;
  /** agent_end */
  messages: PiMessage[];
  /** agent_end */
  willRetry: boolean;
  /** message_update */
  assistantEvent: PiAssistantEvent;
  /** message_update: the in-flight usage */
  usage: Frame | undefined;
  /** tool_execution_* */
  toolCallId: string;
  /** tool_execution_* */
  toolName: string;
  /** tool_execution_start */
  args: unknown;
  /** The arguments' JSON text exactly as the line carries it. */
  argsText: string;
}

/** null for a blank line. */
export function decodePi(line: string): PiRecord | null {
  const text = trimSpace(line);
  if (text === '') return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const json = isObject(value);
  const raw = obj(value);
  const event = obj(raw.assistantMessageEvent);
  return {
    raw, json,
    type: str(raw.type),
    message: piMessage(raw.message),
    messages: Array.isArray(raw.messages) ? raw.messages.map(piMessage) : [],
    willRetry: raw.willRetry === true,
    assistantEvent: { raw: event, type: str(event.type), delta: str(event.delta) },
    usage: isObject(raw.usage) ? raw.usage : undefined,
    toolCallId: str(raw.toolCallId),
    toolName: str(raw.toolName),
    args: raw.args,
    argsText: Object.hasOwn(raw, 'args') ? rawMember(text, 'args') ?? '' : '',
  };
}

function piMessage(value: unknown): PiMessage {
  const m = obj(value);
  return {
    raw: value,
    role: str(m.role),
    stopReason: str(m.stopReason),
    errorMessage: str(m.errorMessage),
    model: str(m.model),
    provider: str(m.provider),
    usage: isObject(m.usage) ? m.usage : undefined,
    content: m.content,
  };
}

// A record whose fields do not fit is noise.
const piRecordShape: GoShape = {
  type: 'string', message: 'raw', messages: { slice: 'raw' }, willRetry: 'bool',
  assistantMessageEvent: { struct: { type: 'string' } }, toolCallId: 'string', toolName: 'string', args: 'raw',
};

export class PiTranslator implements Translator {
  readonly #sink: Sink;

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  name(): string {
    return 'pi';
  }

  granularity(): Granularity {
    return GranularityToken;
  }

  feed(line: string): void {
    const sink = this.#sink;
    const rec = fedRecord(decodePi(line), piRecordShape, sink);
    if (rec === null) return;
    switch (rec.type) {
      case 'agent_start':
        sink.alive();
        return;
      case 'turn_start':
        sink.alive();
        sink.waitingModel();
        return;
      case 'message_start':
        sink.alive();
        if (rec.message.role === 'assistant' && rec.message.stopReason === 'error') sink.errorSeen(errorText(rec.message));
        return;
      case 'message_update':
        switch (rec.assistantEvent.type) {
          case 'thinking_delta': sink.modelOutput(OutputThinking); return;
          case 'text_delta': sink.modelOutput(OutputText); return;
          case 'toolcall_delta': sink.modelOutput(OutputToolCall); return;
          default: sink.alive(); return;
        }
      case 'message_end': case 'turn_end':
        sink.alive();
        if (rec.message.stopReason === 'error') sink.errorSeen(errorText(rec.message));
        return;
      case 'tool_execution_start':
        sink.toolStart(rec.toolCallId, rec.toolName, boundedArgs(rec.argsText));
        return;
      case 'tool_execution_update':
        if (rec.toolName === PiSubagentTool) sink.toolActive(rec.toolCallId); // the sub-agent works
        else sink.alive(); // a tool's own output: life only
        return;
      case 'tool_execution_end':
        sink.toolEnd(rec.toolCallId, rec.toolName);
        return;
      case 'agent_end': {
        const last = lastAssistant(rec.messages);
        if (last.stopReason === 'error' && !rec.willRetry) sink.turnEnded(false, errorText(last));
        else sink.turnEnded(true, '');
        return;
      }
      default:
        // extension_ui_request, response, agent_settled, auto-retry and compaction chatter, anything unknown: not work.
        sink.noise();
    }
  }

  exit(info: ExitInfo): void {
    this.#sink.processExit(info);
  }
}

const zeroMessage: PiMessage = piMessage(undefined);

function lastAssistant(messages: readonly PiMessage[]): PiMessage {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' || m.stopReason !== '') return m;
  }
  return zeroMessage;
}

function errorText(m: PiMessage): string {
  const t = trimSpace(m.errorMessage);
  return t !== '' ? t : 'harness reported stopReason=error with no errorMessage';
}
