// claude.ts — Go: internal/polyforge/supervise/claude.go (polyforge#286 dev.29 HX1, F12).
//
// Claude Code's headless stream (`claude -p --input-format stream-json --output-format stream-json --verbose
// --include-partial-messages`): one JSON record per line. Two layers, both pure:
//
//   - decodeClaude: one line in, one normalized record out (ClaudeRecord). It reads the fields the workstation's
//     adapter (apps/workstation/service/adapters/claude.ts, the reference parser, cut-list O3) and the engine's
//     supervision read, with V's tolerance: a field of the wrong JSON type reads as its zero value. The record's own
//     object stays in `raw` for the fields this view does not lift (control requests, task_* records, …).
//   - ClaudeTranslator (newClaude): the supervision Sink adapter on top of it, signal for signal Go's NewClaude,
//     including the D7 rewrite of a structured failure into the canonical text (claudeCanonicalError).
//
// The record kinds (Go claude.go:5-19, V claude.ts frame()):
//
//	{"type":"system","subtype":"init",...}            session ready, first model call
//	{"type":"stream_event","event":{"type":...}}       token-level partial messages
//	{"type":"assistant","message":{"content":[...tool_use...]},"error":"<category>"?}
//	{"type":"user","message":{"content":[...tool_result...]}}
//	{"type":"system","subtype":"api_retry","attempt","max_retries","retry_delay_ms","error_status","error"}
//	{"type":"result","subtype":"success"|...,"is_error","result","api_error_status","terminal_reason","errors":[...],
//	 "modelUsage":{"<model>":{"contextWindow":N,...}}}
//	{"type":"command_lifecycle","command_uuid","state":"queued"|"started"|"completed"}
//	{"type":"control_request"|"control_response"|"control_cancel_request",...}   the host protocol (HX2)

import type { ExitInfo, Granularity, Sink, Translator } from '@polyforge/pf-engine/supervise';

/** A JSON object as parsed. */
export type Frame = Record<string, unknown>;

/** One content block of an assistant or user message (Go claudeBlock). */
export interface ClaudeBlock {
  /** The block's own object ({} when the array element is not an object). */
  raw: Frame;
  /** '' when absent or not a string; the same for every string field below. */
  type: string;
  /** tool_use: the call id. */
  id: string;
  /** tool_use: the tool name. */
  name: string;
  /** tool_use: the arguments as parsed (undefined when absent). */
  input: unknown;
  /**
   * tool_use: the arguments' JSON text exactly as the line carries it ('' when absent) — Go's json.RawMessage, what
   * the translator hands on as the tool args.
   */
  inputText: string;
  /** tool_result: the call it answers. */
  toolUseId: string;
  /** text: its text. */
  text: string;
  /** tool_result: `is_error === true`. */
  isError: boolean;
  /** tool_result: its content as parsed (a string or a block array). */
  content: unknown;
}

/** A stream_event's `event` (the token-level partial message). */
export interface ClaudeStreamEvent {
  /** The event object ({} when absent or not an object). */
  raw: Frame;
  /** message_start / content_block_start / content_block_delta / content_block_stop / message_delta / message_stop / ping. */
  type: string;
  /** The content block index; undefined unless a safe integer. */
  index: number | undefined;
  /** content_block_delta: delta.type (thinking_delta / text_delta / input_json_delta …). */
  deltaType: string;
  /** content_block_delta text_delta: delta.text. */
  deltaText: string;
  /** content_block_start: content_block ({} when absent). */
  contentBlock: Frame;
  /** message_start: event.message ({} when absent). */
  message: Frame;
  /** message_delta: event.usage (undefined when absent or not an object). */
  usage: Frame | undefined;
}

/** An assistant/user record's `message`. */
export interface ClaudeMessage {
  /** The message object ({} when absent or not an object). */
  raw: Frame;
  id: string;
  model: string;
  role: string;
  /** message.usage (undefined when absent or not an object). */
  usage: Frame | undefined;
  /** message.content as parsed (a string or a block array). */
  content: unknown;
  /** message.content's blocks when it is an array (else []). */
  blocks: ClaudeBlock[];
}

/** The error field of an assistant or api_retry record: a category string, or an object carrying one. */
export interface ClaudeErrorField {
  /** The category: the string itself, or the object's `type`, trimmed ('' when none). */
  category: string;
  /** The object's `message`, trimmed ('' when none or the field is a string). */
  message: string;
}

/** One stdout line of claude, normalized. */
export interface ClaudeRecord {
  /** The record object ({} when the line is not a JSON object). */
  raw: Frame;
  /** False when the line is not a JSON object (a startup notice, garbage). */
  json: boolean;
  type: string;
  subtype: string;
  session_id: string;
  /** parent_tool_use_id: '' at the top level (absent, null, empty or not a string). */
  parentToolUseId: string;
  /** stream_event: the event. */
  event: ClaudeStreamEvent;
  /** assistant / user: the message. */
  message: ClaudeMessage;
  /** assistant / api_retry: the error field (an assistant without one reads category ''). */
  error: ClaudeErrorField;
  /** api_retry: error_status (0 when absent). */
  errorStatus: number;
  /** result: is_error === true. */
  isError: boolean;
  /** result: the result text. */
  result: string;
  /** result: api_error_status (0 when absent). */
  apiErrorStatus: number;
  /** result: terminal_reason. */
  terminalReason: string;
  /** result: the string entries of errors. */
  errors: string[];
  /** result: modelUsage ({} when absent or not an object): the session's running totals per model. */
  modelUsage: Frame;
  /** user: isReplay === true (an echo of an earlier input, never work of this turn). */
  isReplay: boolean;
}

/** Decodes one stdout line; null for a blank line (nothing to read). */
export function decodeClaude(line: string): ClaudeRecord | null {
  void line;
  throw new Error('unimplemented: decodeClaude');
}

/** The Claude Code stream-json translator (Go ClaudeTranslator). */
export class ClaudeTranslator implements Translator {
  constructor(sink: Sink) {
    void sink;
    throw new Error('unimplemented: ClaudeTranslator');
  }

  /** "claude". */
  name(): string {
    throw new Error('unimplemented: ClaudeTranslator.name');
  }

  /** Token: --include-partial-messages streams token deltas. */
  granularity(): Granularity {
    throw new Error('unimplemented: ClaudeTranslator.granularity');
  }

  feed(line: string): void {
    void line;
    throw new Error('unimplemented: ClaudeTranslator.feed');
  }

  exit(info: ExitInfo): void {
    void info;
    throw new Error('unimplemented: ClaudeTranslator.exit');
  }
}

/** Go NewClaude: a Claude Code translator feeding sink. */
export function newClaude(sink: Sink): ClaudeTranslator {
  void sink;
  throw new Error('unimplemented: newClaude');
}

/**
 * Go ClaudeCanonicalError: one Claude failure as the canonical D7 text
 * `claude-code <phrase> (HTTP <status>, terminal_reason=<r>): <message>` — the phrase chosen from the structured
 * fields so the driver's text classifier lands it in the intended class. `status` 0 = none; the message is cut at
 * 400 UTF-8 bytes.
 */
export function claudeCanonicalError(category: string, status: number, terminalReason: string, message: string): string {
  void category;
  void status;
  void terminalReason;
  void message;
  throw new Error('unimplemented: claudeCanonicalError');
}
