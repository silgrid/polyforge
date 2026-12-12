// Go: internal/polyforge/sessionjsonl/contextusage.go (polyforge#286 dev.29 D3a).
//
// The context-window usage a step session's transcript shows, counted the
// way the chat header counts an interactive session of the same harness (pi:
// getContextUsage; claude: the last main-chain reply), read incrementally.

import { open } from 'node:fs/promises';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { compact, decode, go, marshal, type GoType, type protocol } from '../../../contract/index.ts';
import { type GoInt } from '../../../execution/src/capsule/index.ts';
import { decodeGoString, goLen, encodeGoString, parseRFC3339Nano, trimSpace } from '@polyforge/pf-core/gostd';
import { fixDecoded, goInt, int64, int64OfFloat, rawOf } from './goio.ts';

/**
 * The context-window usage a transcript shows: the tokens the conversation
 * fills, the model and the timestamp of the record the count was taken
 * from. The zero value ({tokens: 0, tokensKnown: false, model: '', at: ''})
 * is "unknown".
 */
export interface Context {
  /** the count; meaningful only when tokensKnown */
  tokens: GoInt;
  /** false when the transcript shows nothing to count, or a compaction left the count unknown until the next reply */
  tokensKnown: boolean;
  /** the model id (pi: "<provider>/<model>"); "" when none or not a plain model id */
  model: string;
  /** the timestamp of the record that last decided tokens */
  at: string;
}

/** A model's context window by model id: a Map or a plain object (own keys only). */
export type Windows = ReadonlyMap<string, GoInt> | { readonly [model: string]: GoInt };

function windowOf(windows: Windows | null | undefined, model: string): bigint {
  if (!windows) return 0n;
  if (windows instanceof Map) return BigInt((windows as ReadonlyMap<string, GoInt>).get(model) ?? 0);
  const o = windows as { readonly [model: string]: GoInt };
  return Object.hasOwn(o, model) ? BigInt(o[model]!) : 0n;
}

/**
 * Go's Context.Usage: the context as the wire shape the step and task read
 * faces share (protocol.ContextUsage): the tokens, the model id and the
 * record's timestamp when the count is known, plus the window and the
 * percent the count fills when windows carries the model's window. null when
 * neither tokens nor a model is known.
 */
export function contextUsage(c: Context, windows: Windows | null | undefined): protocol.ContextUsage | null {
  const u: protocol.ContextUsage = { model: c.model };
  if (c.tokensKnown) {
    u.tokens = c.tokens as number;
    if (parseRFC3339Nano(c.at) !== null) u.as_of = c.at;
  }
  if ((u.tokens === undefined || u.tokens === null) && u.model === '') return null;
  const w = windowOf(windows, c.model);
  if (c.model !== '' && w > 0n) {
    u.window = goInt(w) as number;
    if (u.tokens !== undefined && u.tokens !== null) u.percent = (Number(u.tokens) / Number(w)) * 100;
  }
  return u;
}

// ---- json.RawMessage fields -------------------------------------------------

/** A decoded map[string]json.RawMessage (null = a nil map). */
export type RawMap = { readonly [k: string]: GoRawJSON };

/** json.Unmarshal(raw, &v): [v, ok]; v is undefined where Go's stays the zero value (null, an error). */
function field<T>(t: GoType<T>, raw: GoRawJSON | undefined): [T | undefined, boolean] {
  if (raw === undefined) return [undefined, false];
  try {
    return [decode(t, raw.text), true];
  } catch {
    return [undefined, false];
  }
}

const rawMapT = go.map(go.raw) as GoType<RawMap | null>;

/** One line as a JSON object of raw values; null for anything else. */
export function recordOf(text: string): RawMap | null {
  try {
    return decode(rawMapT, text);
  } catch {
    return null;
  }
}

/** rec[key] as a string ("" when absent or of another type). */
export function str(rec: RawMap | null | undefined, key: string): string {
  const [s] = field(go.string, rawOf(rec, key));
  return fixDecoded(s ?? '');
}

/** rec[key] as a bool (false when absent or of another type). */
export function bool(rec: RawMap | null | undefined, key: string): boolean {
  return field(go.bool, rawOf(rec, key))[0] ?? false;
}

/** rec[key] as a map[string]json.RawMessage: [m, ok]; null m is a nil map. */
export function obj(rec: RawMap | null | undefined, key: string): [RawMap | null, boolean] {
  const [m, ok] = field(rawMapT, rawOf(rec, key));
  return [m ?? null, ok];
}

/** rec[key] as a float64: [f, ok]. */
function float(rec: RawMap | null | undefined, key: string): [number, boolean] {
  const [f, ok] = field(go.float64, rawOf(rec, key));
  return [f ?? 0, ok];
}

/** A non-negative token count: rec[key] as an int64 (0 when absent, negative or over MaxInt64/2). */
function num(rec: RawMap | null | undefined, key: string): bigint {
  const [f, ok] = float(rec, key);
  if (!ok || Number.isNaN(f) || f < 0 || f > 4611686018427387904) return 0n;
  return int64OfFloat(f);
}

const blocksStrictT = go.slice(rawMapT) as GoType<(RawMap | null)[] | null>;
const rawSliceT = go.slice(go.raw) as GoType<GoRawJSON[] | null>;

/**
 * json.Unmarshal(raw, &bs) into []map[string]json.RawMessage with the error
 * ignored: Go decodes on past an element of another type (it stays a nil
 * map); anything but an array leaves bs nil.
 */
export function blockList(raw: GoRawJSON | undefined): RawMap[] {
  if (raw === undefined) return [];
  let elems: GoRawJSON[] | null;
  try {
    elems = decode(rawSliceT, raw.text);
  } catch {
    return [];
  }
  return (elems ?? []).map((e) => recordOf(e.text) ?? {});
}

/** compactJSON: json.Compact of raw (escapeHTML off), raw itself when it does not compact; a Go string. */
export function compactJSON(raw: GoRawJSON | undefined): string {
  if (raw === undefined || raw.text.length === 0) return '';
  try {
    return compact(raw.text, false);
  } catch {
    return raw.text;
  }
}

/** The UTF-16 length of a decoded string (pi's string length). */
function utf16Len(s: string): number {
  return s.length;
}

/** modelID keeps a plain model id (≤128 bytes of [A-Za-z0-9._:/@+-]); anything else is "". */
function modelID(s: string): string {
  if (s === '' || s.length > 128) return '';
  return /^[A-Za-z0-9._:/@+-]+$/.test(s) ? s : '';
}

// ---- the folds --------------------------------------------------------------

interface Fold {
  add(rec: RawMap): void;
  context(): Context;
}

/** pi's estimate of n characters: ceil(n / 4). */
function piEstimateChars(chars: number): bigint {
  return BigInt(Math.floor((chars + 3) / 4));
}

/** pi's estimate for an image block. */
const piImageChars = 4800;

/** A string content or the text and image blocks of a block list (UTF-16 code units, as pi counts). */
function piContentChars(raw: GoRawJSON | undefined): number {
  const [s, ok] = field(go.string, raw);
  if (ok) return utf16Len(fixDecoded(s ?? ''));
  const [blocks, ok2] = field(blocksStrictT, raw);
  if (!ok2) return 0;
  let chars = 0;
  for (const b of blocks ?? []) {
    switch (str(b, 'type')) {
      case 'text':
        chars += utf16Len(str(b, 'text'));
        break;
      case 'image':
        chars += piImageChars;
        break;
    }
  }
  return chars;
}

/** pi's chars/4 estimate of one message (estimateTokens). */
function piEstimate(msg: RawMap | null): bigint {
  let chars = 0;
  switch (str(msg, 'role')) {
    case 'system': {
      chars = piContentChars(rawOf(msg, 'content'));
      const [sections, ok] = field(go.map(go.string), rawOf(msg, 'sections'));
      if (ok && sections) for (const s of Object.values(sections as { [k: string]: string })) chars += utf16Len(fixDecoded(s ?? ''));
      const added = rawOf(msg, 'toolsAdded');
      if (added !== undefined && added.text !== 'null') chars += goLen(compactJSON(added));
      break;
    }
    case 'user':
    case 'custom':
    case 'toolResult':
      chars = piContentChars(rawOf(msg, 'content'));
      break;
    case 'assistant':
      for (const b of blockList(rawOf(msg, 'content'))) {
        switch (str(b, 'type')) {
          case 'text':
            chars += utf16Len(str(b, 'text'));
            break;
          case 'thinking':
            chars += utf16Len(str(b, 'thinking'));
            break;
          case 'toolCall':
            chars += utf16Len(str(b, 'name')) + goLen(compactJSON(rawOf(b, 'arguments')));
            break;
        }
      }
      break;
    case 'bashExecution':
      chars = utf16Len(str(msg, 'command')) + utf16Len(str(msg, 'output'));
      break;
    case 'branchSummary':
    case 'compactionSummary':
      chars = utf16Len(str(msg, 'summary'));
      break;
  }
  return piEstimateChars(chars);
}

/** "<provider>/<model>" when both are present and plain. */
function piModel(provider: string, model: string): string {
  if (provider === '' || model === '') return '';
  return modelID(provider + '/' + model);
}

/** A reply's context tokens when its usage is valid. */
function piUsage(msg: RawMap | null): [bigint, boolean] {
  const stop = str(msg, 'stopReason');
  if (stop === 'aborted' || stop === 'error') return [0n, false];
  const [usage, ok] = obj(msg, 'usage');
  if (!ok) return [0n, false];
  let tokens = num(usage, 'totalTokens');
  if (tokens === 0n) tokens = int64(num(usage, 'input') + num(usage, 'output') + num(usage, 'cacheRead') + num(usage, 'cacheWrite'));
  return [tokens, tokens > 0n];
}

/**
 * pi's count (getContextUsage): the last valid reply's usage — stopReason
 * neither "aborted" nor "error", totalTokens or the sum of its parts above
 * zero — plus a chars/4 estimate of every message after it; the estimate of
 * every message while there is no reply yet; unknown after a compaction
 * until a valid reply follows it.
 */
class PiFold implements Fold {
  usage = 0n;
  haveUsage = false;
  trailing = 0n;
  messages = false;
  compacted = false;
  model = '';
  at = '';
  add(rec: RawMap): void {
    const at = str(rec, 'timestamp');
    switch (str(rec, 'type')) {
      case 'model_change': {
        const m = piModel(str(rec, 'provider'), str(rec, 'modelId'));
        if (m !== '') this.model = m;
        break;
      }
      case 'compaction':
        this.compacted = true;
        this.haveUsage = false;
        this.usage = 0n;
        this.trailing = piEstimateChars(goLen(str(rec, 'summary')));
        this.at = at;
        break;
      case 'branch_summary':
        this.countMessage(piEstimateChars(goLen(str(rec, 'summary'))), at);
        break;
      case 'custom_message':
        this.countMessage(piEstimateChars(piContentChars(rawOf(rec, 'content'))), at);
        break;
      case 'message': {
        const [msg, ok] = obj(rec, 'message');
        if (!ok) return;
        if (str(msg, 'role') === 'assistant') {
          const m = piModel(str(msg, 'provider'), str(msg, 'model'));
          if (m !== '') this.model = m;
          const [tokens, valid] = piUsage(msg);
          if (valid) {
            this.usage = tokens;
            this.haveUsage = true;
            this.trailing = 0n;
            this.compacted = false;
            this.messages = true;
            this.at = at;
            return;
          }
        }
        this.countMessage(piEstimate(msg), at);
        break;
      }
    }
  }
  countMessage(tokens: bigint, at: string): void {
    this.trailing = int64(this.trailing + tokens);
    this.messages = true;
    this.at = at;
  }
  context(): Context {
    if (this.compacted || !this.messages) return { tokens: 0, tokensKnown: false, model: this.model, at: '' };
    return { tokens: goInt(int64(this.usage + this.trailing)), tokensKnown: true, model: this.model, at: this.at };
  }
}

/**
 * The chat header's count of a claude session: the last main-chain (not
 * sidechain) reply's input + cache creation + cache read + output (a reply
 * counting zero keeps the previous value); a later compact_boundary replaces
 * it with its compactMetadata.postTokens, or leaves it unknown when it
 * reported none.
 */
class ClaudeFold implements Fold {
  tokens = 0n;
  known = false;
  model = '';
  at = '';
  add(rec: RawMap): void {
    if (bool(rec, 'isSidechain')) return;
    const at = str(rec, 'timestamp');
    switch (str(rec, 'type')) {
      case 'system': {
        if (str(rec, 'subtype') !== 'compact_boundary') return;
        const [meta] = obj(rec, 'compactMetadata');
        const [post, ok] = float(meta, 'postTokens');
        this.known = ok && post >= 0 && Number.isFinite(post);
        this.tokens = 0n;
        this.at = at;
        if (this.known) this.tokens = int64OfFloat(post);
        break;
      }
      case 'assistant': {
        const [msg, ok] = obj(rec, 'message');
        if (!ok) return;
        let m = str(msg, 'model');
        if (m !== '<synthetic>') {
          m = modelID(m);
          if (m !== '') this.model = m;
        }
        const [usage, uok] = obj(msg, 'usage');
        if (!uok) return;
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

/**
 * Reads a session transcript's context usage incrementally: it remembers how
 * far it has read and the unfinished last line, so each read folds only the
 * bytes appended since — the transcript itself is never held in memory.
 * Reading another path starts over. Reads run one at a time (a later read
 * waits for the one in flight); feed and context are synchronous and fold
 * between a read's chunks if called while one is in flight.
 */
export class ContextReader {
  readonly #harness: string;
  #path = '';
  #off = 0;
  #partial: Buffer[] = [];
  #fold!: Fold;
  #queue: Promise<unknown> = Promise.resolve();

  /** A reader for the given harness: "claude", or pi's session format for anything else. */
  constructor(harness: string) {
    this.#harness = harness;
    this.#reset('');
  }

  #reset(path: string): void {
    this.#path = path;
    this.#off = 0;
    this.#partial = [];
    this.#fold = this.#harness === 'claude' ? new ClaudeFold() : new PiFold();
  }

  /**
   * Folds the bytes appended to path since the last read and answers the
   * session's context usage. A missing or unreadable file reads as what has
   * been folded so far (the zero value when nothing); a malformed or torn
   * line is skipped, never an error. A file shorter than what was read
   * (rewritten) starts over.
   */
  read(path: string): Promise<Context> {
    const run = this.#queue.then(() => this.#read(path));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #read(path: string): Promise<Context> {
    if (path !== this.#path) this.#reset(path);
    let fh;
    try {
      fh = await open(path, 'r');
    } catch {
      return this.#fold.context();
    }
    try {
      const st = await fh.stat().catch(() => null);
      if (st && st.size < this.#off) this.#reset(path);
      const buf = Buffer.allocUnsafe(64 << 10);
      for (;;) {
        let n: number;
        try {
          ({ bytesRead: n } = await fh.read(buf, 0, buf.length, this.#off));
        } catch {
          break;
        }
        if (n === 0) break;
        this.#off += n;
        this.#consume(buf.subarray(0, n));
      }
    } finally {
      await fh.close().catch(() => {});
    }
    return this.#fold.context();
  }

  /**
   * Folds one complete JSONL record line and answers what has been folded so
   * far (polyforge#230): the entry a live stream uses. A malformed, torn or
   * empty line is skipped exactly as read skips it. A string line is a Go
   * string (its bytes are gostd.encodeGoString's).
   */
  feed(line: Uint8Array | string): Context {
    this.#foldLine(typeof line === 'string' ? encodeGoString(line) : line);
    return this.#fold.context();
  }

  /** What has been folded so far: the zero value when nothing has (polyforge#230). */
  context(): Context {
    return this.#fold.context();
  }

  /** Folds every complete line of chunk (after the unfinished line carried over) and keeps the new unfinished tail. */
  #consume(chunk: Buffer): void {
    let data = chunk;
    for (;;) {
      const i = data.indexOf(0x0a);
      if (i < 0) {
        this.#partial.push(Buffer.from(data));
        return;
      }
      let line = data.subarray(0, i);
      if (this.#partial.length > 0) {
        line = Buffer.concat([...this.#partial, line]);
        this.#partial = [];
      }
      this.#foldLine(line);
      data = data.subarray(i + 1);
    }
  }

  #foldLine(line: Uint8Array): void {
    const text = trimSpace(decodeGoString(line));
    if (text === '' || text[0] !== '{') return;
    const rec = recordOf(text);
    if (rec) this.#fold.add(rec);
  }
}

/** Go's NewContextReader. */
export function newContextReader(harness: string): ContextReader {
  return new ContextReader(harness);
}

/** marshal of a string as encoding/json writes it (a text block a plain string content becomes). */
export function textBlock(s: string): RawMap {
  return { type: new GoRawJSON('"text"'), text: new GoRawJSON(marshal(go.string, s)) };
}
