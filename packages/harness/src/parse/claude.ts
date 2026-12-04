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
import { GranularityToken, OutputText, OutputThinking, OutputToolCall } from '@polyforge/pf-engine/supervise';
import { goShapeFits, goTrimSpace, goTruncateBytes, rawElements, rawMember, type GoShape } from './gojson.ts';

/** A JSON object as parsed. */
export type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const obj = (value: unknown): Frame => isObject(value) ? value : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const int = (value: unknown): number => typeof value === 'number' && Number.isInteger(value) ? value : 0;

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
  const text = goTrimSpace(line);
  if (text === '') return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const json = isObject(value);
  const raw: Frame = json ? value : {};
  const message = obj(raw.message);
  const event = obj(raw.event);
  const delta = obj(event.delta);
  const error = raw.error;
  const errorObject = isObject(error);
  return {
    raw, json,
    type: str(raw.type),
    subtype: str(raw.subtype),
    session_id: str(raw.session_id),
    parentToolUseId: str(raw.parent_tool_use_id),
    event: {
      raw: event,
      type: str(event.type),
      index: Number.isSafeInteger(event.index) ? event.index as number : undefined,
      deltaType: str(delta.type),
      deltaText: str(delta.text),
      contentBlock: obj(event.content_block),
      message: obj(event.message),
      usage: isObject(event.usage) ? event.usage : undefined,
    },
    message: {
      raw: message,
      id: str(message.id),
      model: str(message.model),
      role: str(message.role),
      usage: isObject(message.usage) ? message.usage : undefined,
      content: message.content,
      blocks: Array.isArray(message.content) ? claudeBlocks(text, message.content) : [],
    },
    error: {
      category: goTrimSpace(typeof error === 'string' ? error : errorObject ? str(error.type) : ''),
      message: goTrimSpace(errorObject ? str(error.message) : ''),
    },
    errorStatus: int(raw.error_status),
    isError: raw.is_error === true,
    result: str(raw.result),
    apiErrorStatus: int(raw.api_error_status),
    terminalReason: str(raw.terminal_reason),
    errors: Array.isArray(raw.errors) ? raw.errors.filter((item): item is string => typeof item === 'string') : [],
    modelUsage: obj(raw.modelUsage),
    isReplay: raw.isReplay === true,
  };
}

// The blocks of message.content (an array), each tool_use's arguments with their raw text from the line.
function claudeBlocks(line: string, content: unknown[]): ClaudeBlock[] {
  const inputs = content.some(item => isObject(item) && Object.hasOwn(item, 'input'))
    ? rawElements(rawMember(rawMember(line, 'message'), 'content')) : undefined;
  return content.map((item, i) => {
    const block = obj(item);
    return {
      raw: block,
      type: str(block.type),
      id: str(block.id),
      name: str(block.name),
      input: block.input,
      inputText: inputs ? rawMember(inputs[i], 'input') ?? '' : '',
      toolUseId: str(block.tool_use_id),
      text: str(block.text),
      isError: block.is_error === true,
      content: block.content,
    };
  });
}

// Go claudeRecord's field types: a record whose fields do not fit them is one Go's json.Unmarshal rejects (noise).
const claudeRecordShape: GoShape = {
  type: 'string', subtype: 'string', parent_tool_use_id: 'string', event: 'raw', message: { struct: { content: 'raw' } },
  error: 'raw', error_status: 'int', is_error: 'bool', result: 'string', api_error_status: 'int',
  terminal_reason: 'string', errors: { slice: 'string' }, modelUsage: { map: 'raw' },
};

/** The Claude Code stream-json translator (Go ClaudeTranslator). */
export class ClaudeTranslator implements Translator {
  readonly #sink: Sink;
  // lastCategory / lastText: the newest API-error assistant message, the result record's fallback when it carries no
  // detail of its own.
  #lastCategory = '';
  #lastText = '';

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  /** "claude". */
  name(): string {
    return 'claude';
  }

  /** Token: --include-partial-messages streams token deltas. */
  granularity(): Granularity {
    return GranularityToken;
  }

  feed(line: string): void {
    const rec = decodeClaude(line);
    if (rec === null) return;
    const sink = this.#sink;
    if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, claudeRecordShape)) {
      sink.noise();
      return;
    }
    if (rec.parentToolUseId !== '') {
      switch (rec.type) {
        case 'system': case 'rate_limit_event':
          sink.noise();
          break;
        case 'tool_progress':
          sink.alive(); // the harness's heartbeat for a running call
          break;
        default:
          sink.toolActive(rec.parentToolUseId); // sub-agent internals
      }
      return;
    }
    switch (rec.type) {
      case 'system':
        if (rec.subtype === 'init') {
          sink.alive();
          sink.waitingModel();
        } else if (rec.subtype === 'api_retry') {
          // Claude's own bounded retry: a NEW request starts (the wait clock restarts — never a model_hung), the
          // error is evidence only; D7 takes over once Claude gives up (the result record).
          sink.alive();
          sink.waitingModel();
          sink.errorSeen(claudeCanonicalError(rec.error.category, rec.errorStatus, '', rec.error.message));
        } else {
          sink.noise(); // task_*, permission_denied, status, compaction chatter
        }
        return;
      case 'stream_event':
        if (rec.event.type === 'content_block_delta') {
          switch (rec.event.deltaType) {
            case 'thinking_delta': sink.modelOutput(OutputThinking); return;
            case 'text_delta': sink.modelOutput(OutputText); return;
            case 'input_json_delta': sink.modelOutput(OutputToolCall); return;
          }
        }
        // message_start / content_block_start / message_delta / message_stop / ping: life, never output
        sink.alive();
        return;
      case 'assistant': {
        sink.alive();
        const blocks = rec.message.blocks;
        const category = rec.error.category;
        if (category !== '') {
          const text: string[] = [];
          for (const b of blocks) {
            if (b.type === 'text' && goTrimSpace(b.text) !== '') text.push(goTrimSpace(b.text));
          }
          this.#lastCategory = category;
          this.#lastText = text.join(' ');
          sink.errorSeen(claudeCanonicalError(category, 0, '', this.#lastText));
        }
        for (const b of blocks) {
          if (b.type === 'tool_use') sink.toolStart(b.id, b.name, boundedArgs(b.inputText));
        }
        return;
      }
      case 'user': {
        let ended = false;
        for (const b of rec.message.blocks) {
          if (b.type === 'tool_result') {
            sink.toolEnd(b.toolUseId, '');
            ended = true;
          }
        }
        if (ended) sink.waitingModel(); // the next request starts
        else sink.alive();
        return;
      }
      case 'result': {
        for (const [model, usage] of Object.entries(rec.modelUsage)) {
          const window = isObject(usage) ? usage.contextWindow : undefined;
          if (typeof window === 'number' && window >= 1 && window < 2 ** 53) sink.contextWindow(model, Math.trunc(window));
        }
        if (rec.subtype === 'success' && !rec.isError) {
          sink.turnEnded(true, '');
          return;
        }
        // Go reads errors as []string: a null entry is ''.
        const errors = Array.isArray(rec.raw.errors) ? rec.raw.errors.map(item => str(item)) : [];
        let msg = goTrimSpace(rec.result);
        if (errors.length > 0) msg = goTrimSpace([msg, ...errors].join(' '));
        if (msg === '') msg = this.#lastText;
        let category = this.#lastCategory;
        if (category === '' && rec.subtype !== '' && rec.subtype !== 'success') category = rec.subtype;
        sink.turnEnded(false, claudeCanonicalError(category, rec.apiErrorStatus, rec.terminalReason, msg));
        return;
      }
      default:
        // rate_limit_event and anything unknown: not work
        sink.noise();
    }
  }

  exit(info: ExitInfo): void {
    this.#sink.processExit(info);
  }
}

/** Go NewClaude: a Claude Code translator feeding sink. */
export function newClaude(sink: Sink): ClaudeTranslator {
  return new ClaudeTranslator(sink);
}

/**
 * Go ClaudeCanonicalError: one Claude failure as the canonical D7 text
 * `claude-code <phrase> (HTTP <status>, terminal_reason=<r>): <message>` — the phrase chosen from the structured
 * fields so the driver's text classifier lands it in the intended class. `status` 0 = none; the message is cut at
 * 400 UTF-8 bytes.
 */
export function claudeCanonicalError(category: string, status: number, terminalReason: string, message: string): string {
  const phrase = claudePhrase(category, status, terminalReason, message);
  const meta: string[] = [];
  if (status > 0) meta.push(`HTTP ${status}`);
  if (terminalReason !== '') meta.push(`terminal_reason=${terminalReason}`);
  let out = `claude-code ${phrase}`;
  if (meta.length > 0) out += ` (${meta.join(', ')})`;
  const m = goTrimSpace(message);
  if (m !== '') out += `: ${goTruncateBytes(m, 400)}`;
  return out;
}

function claudePhrase(category: string, status: number, terminalReason: string, message: string): string {
  const cat = goTrimSpace(category).toLowerCase();
  const low = message.toLowerCase();
  if (cat === 'rate_limit' || status === 429) return 'rate limit (429)';
  if (cat === 'overloaded' || cat === 'overloaded_error' || status === 529) return 'overloaded (529)';
  if (cat === 'authentication_failed' || cat === 'oauth_org_not_allowed' || cat === 'account_on_hold' ||
      cat === 'cloud_credential_error' || status === 401 || status === 403) return 'authentication failed (401)';
  if (cat === 'billing_error' || status === 402 || low.includes('credit balance is too low')) return 'billing: credit balance too low';
  if (cat === 'model_not_found' || status === 404) return 'model not found';
  if (cat === 'server_error' || (status >= 500 && status <= 599) ||
      low.includes('server error mid-response') || low.includes('no response from api') ||
      low.includes('connection error')) return 'upstream connection dropped (HTTP 5xx)';
  if (terminalReason === 'malformed_tool_use_exhausted') return 'malformed tool call arguments';
  if (cat !== '') return cat;
  if (terminalReason !== '') return terminalReason;
  return 'error';
}

// maxToolArgsBytes bounds the raw tool arguments a translator hands on (the tracker parses them for the live-progress
// summary and the changed file paths; an oversized payload is cut and simply not parsed). Go pi.go:160.
const maxToolArgsBytes = 8 << 10;

/** Go boundedArgs: tool args as JSON text, trimmed and bounded. */
export function boundedArgs(raw: string): string {
  return goTruncateBytes(goTrimSpace(raw), maxToolArgsBytes);
}
