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
import type { Frame } from './claude.ts';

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
  void line;
  throw new Error('unimplemented: decodePi');
}

/** The pi --mode rpc translator (Go PiTranslator). */
export class PiTranslator implements Translator {
  constructor(sink: Sink) {
    void sink;
    throw new Error('unimplemented: PiTranslator');
  }

  /** "pi". */
  name(): string {
    throw new Error('unimplemented: PiTranslator.name');
  }

  /** Token: pi streams thinking_delta and text_delta tokens. */
  granularity(): Granularity {
    throw new Error('unimplemented: PiTranslator.granularity');
  }

  feed(line: string): void {
    void line;
    throw new Error('unimplemented: PiTranslator.feed');
  }

  exit(info: ExitInfo): void {
    void info;
    throw new Error('unimplemented: PiTranslator.exit');
  }
}

/** Go NewPi: a pi translator feeding sink. */
export function newPi(sink: Sink): PiTranslator {
  void sink;
  throw new Error('unimplemented: newPi');
}
