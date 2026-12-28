// `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`: one JSON
// record per line. decodeClaude is what the workstation's adapter and the engine's supervision read; what its view does
// not lift (control requests, task_* records, …) stays in `raw`.

// system/init: session ready, the first model call; system/api_retry: attempt, max_retries, retry_delay_ms, error_status,
// error; stream_event: token-level partial messages; assistant: `message.content` with tool_use blocks, and `error` when
// the API failed; user: tool_result blocks; result: the end, with is_error, result, api_error_status, terminal_reason,
// errors and `modelUsage: {"<model>": {contextWindow, …}}`; command_lifecycle: a command_uuid queued, started or
// completed; control_request / control_response / control_cancel_request: the host protocol.

import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText, OutputThinking, OutputToolCall, fedRecord } from './supervise.ts';
import { trimSpace } from '@polyforge/contract/host';
import { goTruncateBytes, rawElements, rawMember, type GoShape } from './gojson.ts';

export type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const obj = (value: unknown): Frame => isObject(value) ? value : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const int = (value: unknown): number => typeof value === 'number' && Number.isInteger(value) ? value : 0;

/**
 * A field that is absent or of the wrong JSON type reads as its zero value. `id`, `name` and `input` are a tool_use's;
 * `toolUseId`, `isError` and `content` a tool_result's.
 */
export interface ClaudeBlock {
  raw: Frame;
  type: string;
  id: string;
  name: string;
  input: unknown;
  /** The arguments' JSON text exactly as the line carries it: what the translator hands on as the tool args. */
  inputText: string;
  toolUseId: string;
  text: string;
  isError: boolean;
  content: unknown;
}

/** Absent or mistyped fields read as their zero value; most belong to one type of event, named below. */
export interface ClaudeStreamEvent {
  raw: Frame;
  type: string;
  /** undefined unless a safe integer. */
  index: number | undefined;
  /** content_block_delta: thinking_delta, text_delta, input_json_delta, … */
  deltaType: string;
  /** content_block_delta of a text_delta */
  deltaText: string;
  /** content_block_start */
  contentBlock: Frame;
  /** message_start */
  message: Frame;
  /** message_delta */
  usage: Frame | undefined;
}

export interface ClaudeMessage {
  raw: Frame;
  id: string;
  model: string;
  role: string;
  usage: Frame | undefined;
  content: unknown;
  /** [] when `content` is no array. */
  blocks: ClaudeBlock[];
}

/** A category string, or an object carrying one. */
export interface ClaudeErrorField {
  /** The string itself, or the object's `type`. */
  category: string;
  message: string;
}

/** One stdout line; a field that is absent or of the wrong JSON type reads as its zero value. */
export interface ClaudeRecord {
  raw: Frame;
  /** False when the line is no JSON object (a startup notice, garbage). */
  json: boolean;
  type: string;
  subtype: string;
  session_id: string;
  /** '' at the top level. */
  parentToolUseId: string;
  event: ClaudeStreamEvent;
  /** assistant, user */
  message: ClaudeMessage;
  /** assistant, api_retry */
  error: ClaudeErrorField;
  /** api_retry */
  errorStatus: number;
  /** This and the fields down to modelUsage: result. */
  isError: boolean;
  result: string;
  apiErrorStatus: number;
  terminalReason: string;
  errors: string[];
  /** The session's running totals per model. */
  modelUsage: Frame;
  /** user: an echo of an earlier input, never work of this turn. */
  isReplay: boolean;
}

/** null for a blank line. */
export function decodeClaude(line: string): ClaudeRecord | null {
  const text = trimSpace(line);
  if (text === '') return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const json = isObject(value);
  const raw = obj(value);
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
      category: trimSpace(typeof error === 'string' ? error : errorObject ? str(error.type) : ''),
      message: trimSpace(errorObject ? str(error.message) : ''),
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

// Each tool_use's arguments keep their raw text from the line.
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

// A record whose fields do not fit is noise.
const claudeRecordShape: GoShape = {
  type: 'string', subtype: 'string', parent_tool_use_id: 'string', event: 'raw', message: { struct: { content: 'raw' } },
  error: 'raw', error_status: 'int', is_error: 'bool', result: 'string', api_error_status: 'int',
  terminal_reason: 'string', errors: { slice: 'string' }, modelUsage: { map: 'raw' },
};

export class ClaudeTranslator implements Translator {
  readonly #sink: Sink;
  // lastCategory / lastText: the newest API-error assistant message, the result record's fallback when it carries no
  // detail of its own.
  #lastCategory = '';
  #lastText = '';

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  name(): string {
    return 'claude';
  }

  /** --include-partial-messages streams token deltas. */
  granularity(): Granularity {
    return GranularityToken;
  }

  feed(line: string): void {
    const sink = this.#sink;
    const rec = fedRecord(decodeClaude(line), claudeRecordShape, sink);
    if (rec === null) return;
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
          // Claude's own bounded retry: a new request starts (the wait clock restarts — never a model_hung), and the error is
          // evidence only until Claude gives up (the result record).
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
            if (b.type === 'text' && trimSpace(b.text) !== '') text.push(trimSpace(b.text));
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
        // A null entry of `errors` counts as ''.
        const errors = Array.isArray(rec.raw.errors) ? rec.raw.errors.map(item => str(item)) : [];
        let msg = trimSpace(rec.result);
        if (errors.length > 0) msg = trimSpace([msg, ...errors].join(' '));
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

/**
 * `claude-code <phrase> (HTTP <status>, terminal_reason=<r>): <message>`. The driver's text classifier reads the phrase,
 * so it is chosen to land the failure in the intended class. `status` 0 = none; the message is cut at 400 UTF-8 bytes.
 */
export function claudeCanonicalError(category: string, status: number, terminalReason: string, message: string): string {
  const phrase = claudePhrase(category, status, terminalReason, message);
  const meta: string[] = [];
  if (status > 0) meta.push(`HTTP ${status}`);
  if (terminalReason !== '') meta.push(`terminal_reason=${terminalReason}`);
  let out = `claude-code ${phrase}`;
  if (meta.length > 0) out += ` (${meta.join(', ')})`;
  const m = trimSpace(message);
  if (m !== '') out += `: ${goTruncateBytes(m, 400)}`;
  return out;
}

function claudePhrase(category: string, status: number, terminalReason: string, message: string): string {
  const cat = trimSpace(category).toLowerCase();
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

// The tracker parses the arguments for the live-progress summary and the changed file paths; an oversized payload is cut
// and so not parsed.
const maxToolArgsBytes = 8 << 10;

export function boundedArgs(raw: string): string {
  return goTruncateBytes(trimSpace(raw), maxToolArgsBytes);
}
