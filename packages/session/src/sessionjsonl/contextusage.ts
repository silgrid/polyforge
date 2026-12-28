// What a one-shot task's stream fills of the context window, counted the way the chat header counts an interactive
// session of the same harness. A record without a timestamp of its own is stamped with the receive time. A malformed
// line is skipped, never an error.

import { type protocol } from '@polyforge/contract/host';
import { goTrimSpace } from '../parse/gojson.ts';
import { agyEventPayload, agyEventType, agyUsageTotal } from '../parse/agy-task.ts';
import { instantNanos } from '../record-time.ts';

type GoInt = number | bigint;
type Obj = Record<string, unknown>;

/** The zero value ({tokens: 0, tokensKnown: false, model: '', at: ''}) is "unknown". */
export interface Context {
  /** the count; meaningful only when tokensKnown */
  tokens: GoInt;
  /** false when the conversation shows nothing to count, or a compaction left the count unknown until the next reply */
  tokensKnown: boolean;
  /** the model id (pi: "<provider>/<model>"); "" when none or not a plain model id */
  model: string;
  /** the timestamp of the record that last decided tokens */
  at: string;
}

export type Windows = ReadonlyMap<string, GoInt> | { readonly [model: string]: GoInt };

function windowOf(windows: Windows | null | undefined, model: string): bigint {
  if (!windows) return 0n;
  if (windows instanceof Map) return BigInt((windows as ReadonlyMap<string, GoInt>).get(model) ?? 0);
  const o = windows as { readonly [model: string]: GoInt };
  return Object.hasOwn(o, model) ? BigInt(o[model]!) : 0n;
}

/** null when neither tokens nor a model is known; the window and the percent only when `windows` carries the model's. */
export function contextUsage(c: Context, windows: Windows | null | undefined): protocol.ContextUsage | null {
  const u: protocol.ContextUsage = { model: c.model };
  if (c.tokensKnown) {
    u.tokens = c.tokens as number;
    if (instantNanos(c.at) !== null) u.as_of = c.at;
  }
  if ((u.tokens === undefined || u.tokens === null) && u.model === '') return null;
  const w = windowOf(windows, c.model);
  if (c.model !== '' && w > 0n) {
    u.window = goInt(w) as number;
    if (u.tokens !== undefined && u.tokens !== null) u.percent = (Number(u.tokens) / Number(w)) * 100;
  }
  return u;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function own(rec: Obj, key: string): unknown {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/** As amd64's CVTTSD2SI answers: out of range or NaN is math.MinInt64. */
function int64OfFloat(f: number): bigint {
  if (!Number.isFinite(f) || f >= 2 ** 63 || f < -(2 ** 63)) return -(2n ** 63n);
  return BigInt(Math.trunc(f));
}

/** Two's-complement wrap. */
function int64(b: bigint): bigint {
  return BigInt.asIntN(64, b);
}

/** A number when it is safe, else the bigint. */
function goInt(b: bigint): number | bigint {
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/** 0 when absent, null, negative, another type or over MaxInt64/2. */
function num(rec: Obj, key: string): bigint {
  const v = own(rec, key);
  if (v === null || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 4611686018427387904) return 0n;
  return int64OfFloat(v);
}

/** null reads as 0; ok is false for anything that is no number. */
function float(rec: Obj | null, key: string): [number, boolean] {
  const v = rec !== null && Object.hasOwn(rec, key) ? rec[key] : undefined;
  if (v === null) return [0, true];
  return typeof v === 'number' && Number.isFinite(v) ? [v, true] : [0, false];
}

/** "" for anything but a plain model id. */
function modelID(s: string): string {
  if (s === '' || s.length > 128) return '';
  return /^[A-Za-z0-9._:/@+-]+$/.test(s) ? s : '';
}

/** "<provider>/<model>"; "" when either is missing or not plain. */
function piModel(provider: string, model: string): string {
  if (provider === '' || model === '') return '';
  return modelID(provider + '/' + model);
}

function utf16Len(s: string): number {
  return s.length;
}

/** Of compact JSON text; a lone surrogate counts as one byte. */
function byteCount(text: string): number {
  return Buffer.byteLength(text) - 2 * (text.match(/[\udc80-\udcff]/gu)?.length ?? 0);
}

function compactJSON(v: unknown): string {
  return v === undefined ? '' : JSON.stringify(v);
}

const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

function piEstimateChars(chars: number): bigint {
  return BigInt(Math.floor((chars + 3) / 4));
}

/** pi's own estimate for an image. */
const piImageChars = 4800;

/** In UTF-16 code units, as pi counts. */
function piContentChars(content: unknown): number {
  if (typeof content === 'string') return utf16Len(content);
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const b of content) {
    if (b === null) continue;
    if (!isObj(b)) return 0; // an element that is not a block spoils the estimate
    switch (str(b.type)) {
      case 'text':
        chars += utf16Len(str(b.text));
        break;
      case 'image':
        chars += piImageChars;
        break;
    }
  }
  return chars;
}

/** A plain string content has no blocks; an element that is no object reads as an empty block. */
function blocks(content: unknown): Obj[] {
  if (!Array.isArray(content)) return [];
  const out: Obj[] = [];
  for (const b of content) out.push(isObj(b) ? b : {});
  return out;
}

/** The same as pi's estimateTokens. */
function piEstimate(msg: Obj): bigint {
  let chars = 0;
  switch (str(own(msg, 'role'))) {
    case 'system': {
      chars = piContentChars(own(msg, 'content'));
      const sections = own(msg, 'sections');
      if (isObj(sections) && Object.values(sections).every(s => s === null || typeof s === 'string')) {
        for (const key of Object.keys(sections)) chars += utf16Len(str(sections[key]));
      }
      const added = own(msg, 'toolsAdded');
      if (added !== undefined && added !== null) chars += byteCount(compactJSON(added));
      break;
    }
    case 'user':
    case 'custom':
    case 'toolResult':
      chars = piContentChars(own(msg, 'content'));
      break;
    case 'assistant':
      for (const b of blocks(own(msg, 'content'))) {
        switch (str(own(b, 'type'))) {
          case 'text':
            chars += utf16Len(str(own(b, 'text')));
            break;
          case 'thinking':
            chars += utf16Len(str(own(b, 'thinking')));
            break;
          case 'toolCall':
            chars += utf16Len(str(own(b, 'name'))) + byteCount(compactJSON(own(b, 'arguments')));
            break;
        }
      }
      break;
    case 'bashExecution':
      chars = utf16Len(str(own(msg, 'command'))) + utf16Len(str(own(msg, 'output')));
      break;
    case 'branchSummary':
    case 'compactionSummary':
      chars = utf16Len(str(own(msg, 'summary')));
      break;
  }
  return piEstimateChars(chars);
}

/** Only a valid reply's usage counts. */
function piUsage(msg: Obj): [bigint, boolean] {
  const stop = str(own(msg, 'stopReason'));
  if (stop === 'aborted' || stop === 'error') return [0n, false];
  const usage = own(msg, 'usage');
  if (usage === undefined || !isObj(usage)) return [0n, false];
  let tokens = num(usage, 'totalTokens');
  if (tokens === 0n) tokens = int64(num(usage, 'input') + num(usage, 'output') + num(usage, 'cacheRead') + num(usage, 'cacheWrite'));
  return [tokens, tokens > 0n];
}

class AcpFold {
  tokens = 0n;
  known = false;
  at = '';

  set(used: number, at: string): void {
    this.tokens = int64OfFloat(used);
    this.known = true;
    this.at = at;
  }

  context(): Context {
    if (!this.known) return { tokens: 0, tokensKnown: false, model: '', at: '' };
    return { tokens: goInt(this.tokens), tokensKnown: true, model: '', at: this.at };
  }
}

class AgyFold {
  tokens = 0n;
  known = false;
  model = '';
  at = '';
  stepUsage = false;
  resultSeen = false;

  add(rec: Obj, at: string): void {
    const type = agyEventType(rec);
    const step = agyEventPayload(rec, type);
    const model = modelID(str(own(step, 'model')) || str(own(rec, 'model')));
    if (model !== '') this.model = model;
    if (type === 'result') {
      if (this.resultSeen) return;
      this.resultSeen = true;
      if (this.stepUsage) return;
    } else if (type !== 'step_update') return;
    const total = agyUsageTotal(step);
    if (total <= 0) return;
    this.tokens = int64(this.tokens + int64OfFloat(total));
    this.known = true;
    this.at = at;
    this.stepUsage = true;
  }

  context(): Context {
    if (!this.known) return { tokens: 0, tokensKnown: false, model: this.model, at: '' };
    return { tokens: goInt(this.tokens), tokensKnown: true, model: this.model, at: this.at };
  }
}

/**
 * As pi's getContextUsage: the last valid reply's usage (stopReason neither "aborted" nor "error", totalTokens or the sum
 * of its parts above zero) plus a chars/4 estimate of every message after it; without a reply yet, of every message.
 */
class PiFold {
  usage = 0n;
  trailing = 0n;
  messages = false;
  model = '';
  at = '';

  add(message: Obj, at: string): void {
    if (str(own(message, 'role')) === 'assistant') {
      const m = piModel(str(own(message, 'provider')), str(own(message, 'model')));
      if (m !== '') this.model = m;
      const [tokens, valid] = piUsage(message);
      if (valid) {
        this.usage = tokens;
        this.trailing = 0n;
        this.messages = true;
        this.at = at;
        return;
      }
    }
    this.countMessage(piEstimate(message), at);
  }

  countMessage(tokens: bigint, at: string): void {
    this.trailing = int64(this.trailing + tokens);
    this.messages = true;
    this.at = at;
  }

  context(): Context {
    if (!this.messages) return { tokens: 0, tokensKnown: false, model: this.model, at: '' };
    return { tokens: goInt(int64(this.usage + this.trailing)), tokensKnown: true, model: this.model, at: this.at };
  }
}

/**
 * As the chat header counts a claude session: the last main-chain reply's input + cache creation + cache read + output (a
 * reply counting zero keeps the previous value). A later compact_boundary replaces it with its
 * compactMetadata.postTokens, or leaves it unknown when it reported none.
 */
class ClaudeFold {
  tokens = 0n;
  known = false;
  model = '';
  at = '';

  add(rec: Obj, at: string): void {
    if (own(rec, 'isSidechain') === true) return;
    switch (str(own(rec, 'type'))) {
      case 'system': {
        if (str(own(rec, 'subtype')) !== 'compact_boundary') return;
        const meta = own(rec, 'compactMetadata');
        const [post, ok] = float(isObj(meta) ? meta : null, 'postTokens');
        this.known = ok && post >= 0 && Number.isFinite(post);
        this.tokens = 0n;
        this.at = at;
        if (this.known) this.tokens = int64OfFloat(post);
        break;
      }
      case 'assistant': {
        const msg = own(rec, 'message');
        if (msg === undefined || (msg !== null && !isObj(msg))) return;
        let m = str(own(isObj(msg) ? msg : {}, 'model'));
        if (m !== '<synthetic>') {
          m = modelID(m);
          if (m !== '') this.model = m;
        }
        const usage = isObj(msg) ? own(msg, 'usage') : undefined;
        if (usage === undefined || !isObj(usage)) return;
        const total = int64(num(usage, 'input_tokens') + num(usage, 'cache_creation_input_tokens') + num(usage, 'cache_read_input_tokens') + num(usage, 'output_tokens'));
        if (total > 0n) {
          this.tokens = total;
          this.known = true;
          this.at = at;
        }
        break;
      }
    }
  }

  context(): Context {
    if (!this.known) return { tokens: 0, tokensKnown: false, model: this.model, at: '' };
    return { tokens: goInt(this.tokens), tokensKnown: true, model: this.model, at: this.at };
  }
}

/** RFC 3339 without trailing zeros in the fraction, and none when it is zero. */
function rfc3339Nano(t: Date): string {
  const iso = t.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  const fraction = iso.slice(20, 23).replace(/0+$/, '');
  return `${iso.slice(0, 19)}${fraction ? `.${fraction}` : ''}Z`;
}

/**
 * `feed` answers the context after folding the line, or null for a line it does not take (a turn marker, a tool event, a
 * malformed record). A pi `message_end` is stamped with the receive time; a claude `assistant` / `system` record with its
 * own timestamp when it carries one.
 */
export class ContextReader {
  readonly #claude: boolean;
  readonly #acp: boolean;
  readonly #agy: boolean;
  #fold: PiFold | ClaudeFold | AcpFold | AgyFold;
  readonly #now: () => Date;

  constructor(harness: string, now: () => Date = () => new Date()) {
    if (harness !== 'claude' && harness !== 'pi' && harness !== 'acp' && harness !== 'antigravity') throw new Error(`Unsupported context protocol: ${harness}`);
    this.#claude = harness === 'claude';
    this.#acp = harness === 'acp';
    this.#agy = harness === 'antigravity';
    this.#fold = this.#claude ? new ClaudeFold() : this.#acp ? new AcpFold() : this.#agy ? new AgyFold() : new PiFold();
    this.#now = now;
  }

  feed(line: string): Context | null {
    const text = goTrimSpace(line);
    if (text === '' || text[0] !== '{') return null;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isObj(value)) return null;
    const rec = value;
    if (this.#agy) {
      const type = agyEventType(rec);
      if (type !== 'step_update' && type !== 'result' && type !== 'init') return null;
      const stamp = str(own(rec, 'timestamp'));
      (this.#fold as AgyFold).add(rec, stamp !== '' ? stamp : rfc3339Nano(this.#now()));
      return this.#fold.context();
    }
    if (this.#acp) {
      if (own(rec, 'method') !== 'session/update') return null;
      const params = own(rec, 'params');
      if (!isObj(params)) return null;
      const update = own(params, 'update');
      if (!isObj(update) || own(update, 'sessionUpdate') !== 'usage_update') return null;
      const used = own(update, 'used');
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 4611686018427387904) return null;
      (this.#fold as AcpFold).set(used, rfc3339Nano(this.#now()));
      return this.#fold.context();
    }
    if (typeof own(rec, 'type') !== 'string') return null;
    if (own(rec, 'timestamp') !== undefined && own(rec, 'timestamp') !== null && typeof own(rec, 'timestamp') !== 'string') return null;
    if (this.#claude) {
      const type = own(rec, 'type');
      if (type !== 'assistant' && type !== 'system') return null;
      const stamp = str(own(rec, 'timestamp'));
      (this.#fold as ClaudeFold).add(rec, stamp !== '' ? stamp : rfc3339Nano(this.#now()));
      return this.#fold.context();
    }
    if (own(rec, 'type') !== 'message_end') return null;
    const message = own(rec, 'message');
    if (message === undefined || message === null) return null;
    if (isObj(message)) (this.#fold as PiFold).add(message, rfc3339Nano(this.#now()));
    return this.#fold.context();
  }

  context(): Context {
    return this.#fold.context();
  }
}
