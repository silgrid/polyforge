// pi.ts — Go: internal/polyforge/supervise/pi.go (polyforge#286 dev.29 HX1, F12).
//
// `pi --mode rpc` stdout: one JSON record per line. Two layers, both pure:
//
//   - decodePi: one line in, one normalized record out (PiRecord), reading the fields the workstation's adapter
//     (apps/workstation/service/adapters/pi.ts, the reference parser, cut-list O3) and the engine read, with V's
//     tolerance (a field of the wrong JSON type reads as its zero value); the record object stays in `raw`.
//   - PiTranslator (newPi): the supervision Sink adapter, signal for signal Go's NewPi.
//
// The record shapes (Go pi.go:5-26):
//
//	{"type":"agent_start"}                         agent loop begins
//	{"type":"turn_start"}                          a model call is about to start
//	{"type":"message_start","message":{...}}       a message begins (user/assistant)
//	{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta"|"text_delta"|...}}
//	{"type":"message_end","message":{...}}
//	{"type":"tool_execution_start","toolCallId","toolName","args"}
//	{"type":"tool_execution_update","toolCallId","toolName","partialResult"}
//	{"type":"tool_execution_end","toolCallId","toolName",...}
//	{"type":"turn_end","message":{...},"toolResults":[...]}
//	{"type":"agent_end","messages":[...],"willRetry":false}
//	{"type":"response"|"extension_ui_request"|"agent_settled"|...}   the RPC host protocol (HX2): never work
//
// A provider failure rides the ordinary records as message.stopReason == "error" + message.errorMessage.

import type { ExitInfo, Granularity, Sink, Translator } from '@polyforge/pf-engine/supervise';
import { GranularityToken, OutputText, OutputThinking, OutputToolCall, PiSubagentTool } from '@polyforge/pf-engine/supervise';
import { boundedArgs, type Frame } from './claude.ts';
import { goShapeFits, goTrimSpace, rawMember, type GoShape } from './gojson.ts';

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const obj = (value: unknown): Frame => isObject(value) ? value : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';

/** A pi message object (message_start / message_end / turn_end `message`, an agent_end `messages` entry). */
export interface PiMessage {
  /** The message as parsed (undefined when absent). */
  raw: unknown;
  /** '' when absent or not a string; the same for every string field below. */
  role: string;
  stopReason: string;
  errorMessage: string;
  model: string;
  provider: string;
  /** message.usage (undefined when absent or not an object). */
  usage: Frame | undefined;
  /** message.content as parsed. */
  content: unknown;
}

/** message_update's assistantMessageEvent. */
export interface PiAssistantEvent {
  /** The event object ({} when absent or not an object). */
  raw: Frame;
  /** thinking_delta / text_delta / toolcall_delta / … */
  type: string;
  /** text_delta: its delta. */
  delta: string;
}

/** One stdout line of pi, normalized. */
export interface PiRecord {
  /** The record object ({} when the line is not a JSON object). */
  raw: Frame;
  /** False when the line is not a JSON object. */
  json: boolean;
  type: string;
  /** message_start / message_end / turn_end: the message (an all-zero view when absent). */
  message: PiMessage;
  /** agent_end: its messages ([] when absent or not an array). */
  messages: PiMessage[];
  /** agent_end: willRetry === true. */
  willRetry: boolean;
  /** message_update: the assistant event. */
  assistantEvent: PiAssistantEvent;
  /** message_update: the top-level in-flight usage (undefined when absent or not an object). */
  usage: Frame | undefined;
  /** tool_execution_*: the call id. */
  toolCallId: string;
  /** tool_execution_*: the tool name. */
  toolName: string;
  /** tool_execution_start: the arguments as parsed. */
  args: unknown;
  /** tool_execution_start: the arguments' JSON text exactly as the line carries it ('' when absent). */
  argsText: string;
}

/** Decodes one stdout line; null for a blank line. */
export function decodePi(line: string): PiRecord | null {
  const text = goTrimSpace(line);
  if (text === '') return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const json = isObject(value);
  const raw: Frame = json ? value : {};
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

// Go piRecord's field types (a record that does not fit them is one Go's json.Unmarshal rejects: noise).
const piRecordShape: GoShape = {
  type: 'string', message: 'raw', messages: { slice: 'raw' }, willRetry: 'bool',
  assistantMessageEvent: { struct: { type: 'string' } }, toolCallId: 'string', toolName: 'string', args: 'raw',
};

/** The pi --mode rpc translator (Go PiTranslator). */
export class PiTranslator implements Translator {
  readonly #sink: Sink;

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  /** "pi". */
  name(): string {
    return 'pi';
  }

  /** Token: pi streams thinking_delta and text_delta tokens. */
  granularity(): Granularity {
    return GranularityToken;
  }

  feed(line: string): void {
    const rec = decodePi(line);
    if (rec === null) return;
    const sink = this.#sink;
    if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, piRecordShape)) {
      sink.noise();
      return;
    }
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

/** Go NewPi: a pi translator feeding sink. */
export function newPi(sink: Sink): PiTranslator {
  return new PiTranslator(sink);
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
  const t = goTrimSpace(m.errorMessage);
  return t !== '' ? t : 'harness reported stopReason=error with no errorMessage';
}
