import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText, OutputThinking, OutputToolCall, fedRecord } from './supervise.ts';
import { trimSpace } from '@polyforge/contract/host';
import { goTruncateBytes, rawElements, rawMember, type GoShape } from './gojson.ts';

export type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const obj = (value: unknown): Frame => isObject(value) ? value : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const int = (value: unknown): number => typeof value === 'number' && Number.isInteger(value) ? value : 0;

export interface ClaudeBlock {
  raw: Frame;
  type: string;
  id: string;
  name: string;
  input: unknown;
  inputText: string;
  toolUseId: string;
  text: string;
  isError: boolean;
  content: unknown;
}

export interface ClaudeStreamEvent {
  raw: Frame;
  type: string;
  index: number | undefined;
  deltaType: string;
  deltaText: string;
  contentBlock: Frame;
  message: Frame;
  usage: Frame | undefined;
}

export interface ClaudeMessage {
  raw: Frame;
  id: string;
  model: string;
  role: string;
  usage: Frame | undefined;
  content: unknown;
  blocks: ClaudeBlock[];
}

export interface ClaudeErrorField {
  category: string;
  message: string;
}

export interface ClaudeRecord {
  raw: Frame;
  json: boolean;
  type: string;
  subtype: string;
  session_id: string;
  parentToolUseId: string;
  event: ClaudeStreamEvent;
  message: ClaudeMessage;
  error: ClaudeErrorField;
  errorStatus: number;
  isError: boolean;
  result: string;
  apiErrorStatus: number;
  terminalReason: string;
  errors: string[];
  modelUsage: Frame;
  isReplay: boolean;
}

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

const claudeRecordShape: GoShape = {
  type: 'string', subtype: 'string', parent_tool_use_id: 'string', event: 'raw', message: { struct: { content: 'raw' } },
  error: 'raw', error_status: 'int', is_error: 'bool', result: 'string', api_error_status: 'int',
  terminal_reason: 'string', errors: { slice: 'string' }, modelUsage: { map: 'raw' },
};

export class ClaudeTranslator implements Translator {
  readonly #sink: Sink;
  #lastCategory = '';
  #lastText = '';

  constructor(sink: Sink) {
    this.#sink = sink;
  }

  name(): string {
    return 'claude';
  }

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
          sink.alive();
          break;
        default:
          sink.toolActive(rec.parentToolUseId);
      }
      return;
    }
    switch (rec.type) {
      case 'system':
        if (rec.subtype === 'init') {
          sink.alive();
          sink.waitingModel();
        } else if (rec.subtype === 'api_retry') {
          // Claude retries by itself: the error is evidence only until the result record.
          sink.alive();
          sink.waitingModel();
          sink.errorSeen(claudeCanonicalError(rec.error.category, rec.errorStatus, '', rec.error.message));
        } else {
          sink.noise();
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
        if (ended) sink.waitingModel();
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
        sink.noise();
    }
  }

  exit(info: ExitInfo): void {
    this.#sink.processExit(info);
  }
}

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

const maxToolArgsBytes = 8 << 10;

export function boundedArgs(raw: string): string {
  return goTruncateBytes(trimSpace(raw), maxToolArgsBytes);
}
