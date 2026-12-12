// Go: internal/polyforge/sessionjsonl/timeline.go (polyforge#286 dev.29 D3a).
//
// The one conversation reader (polyforge#287) — a step session's transcript
// as the timeline the transcript read face serves: the user's and the
// agent's message blocks, the agent's tool calls with their arguments, the
// tool results, model errors and context compactions, in file order. Each
// harness writes its own session format (pi's `message` records with user /
// assistant / toolResult roles; claude's `user` / `assistant` / `system`
// records), mapped here onto the one wire shape (protocol.TranscriptEntry).
// Only those fields are carried: a record's working directory, environment
// snapshot, request shape, usage and every other key never reach an entry.
//
// Like every reader here, parsing never fails per record: a malformed, torn
// or unknown line is skipped, and only an I/O failure is an error.

import { open } from 'node:fs/promises';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { decode, go, GO_ZERO_TIME, type protocol } from '../../../contract/index.ts';
import { decodeGoString, goLen, parseRFC3339Nano, trimSpace, pathError } from '@polyforge/pf-core/gostd';
import { fixDecoded, rawOf } from './goio.ts';
import { blockList, bool, compactJSON, obj, recordOf, str, textBlock, type RawMap } from './contextusage.ts';

type Entry = protocol.TranscriptEntry;

// The transcript roles and kinds (protocol.TranscriptRole*, TranscriptKind*).
export const TranscriptRoleUser = 'user';
export const TranscriptRoleAssistant = 'assistant';
export const TranscriptRoleTool = 'tool';
export const TranscriptRoleSystem = 'system';
export const TranscriptKindText = 'text';
export const TranscriptKindThinking = 'thinking';
export const TranscriptKindToolCall = 'tool_call';
export const TranscriptKindToolResult = 'tool_result';
export const TranscriptKindError = 'error';
export const TranscriptKindCompaction = 'compaction';

/** time.Time{}: the zero instant, in nanoseconds since the Unix epoch. */
const GO_ZERO_NS = parseRFC3339Nano(GO_ZERO_TIME)!;

/** What timeline answers: the entries read, and the I/O error that ended the read (null at EOF). */
export interface TimelineResult {
  entries: Entry[];
  /** a missing file is the open error with code ENOENT (os.ErrNotExist); entries read before a read error stay */
  err: Error | null;
}

/**
 * Reads the session transcript at path in harness h's format ("claude", or
 * pi's for anything else) and answers its entries whose record is stamped in
 * [from, until) — a bound of null (or Go's zero instant) is open; a bound is
 * nanoseconds since the Unix epoch. A record without a timestamp takes the
 * previous record's. Every text and input longer than maxChars code points is
 * cut to that many (truncated, full_chars); maxChars <= 0 cuts nothing. seq
 * and spawn are left 0 for the caller, which orders several dispatches into
 * one selection. It never rejects: an I/O failure is `err`, beside what was
 * read before it.
 */
export async function timeline(path: string, h: string, from: bigint | null, until: bigint | null, maxChars: number): Promise<TimelineResult> {
  const out: Entry[] = [];
  let fh;
  try {
    fh = await open(path, 'r');
  } catch (e) {
    return { entries: [], err: pathError('open', path, e) };
  }
  const openFrom = from === null || from === GO_ZERO_NS;
  const openUntil = until === null || until === GO_ZERO_NS;
  let cur = GO_ZERO_NS;
  const names = new Map<string, string>(); // claude: tool_use id → tool name
  const take = (line: Buffer) => {
    const rec = record(line);
    if (!rec) return;
    const at = str(rec, 'timestamp');
    const t = parseRFC3339Nano(at);
    if (t !== null) cur = t;
    const es = h === 'claude' ? claudeEntries(rec, names) : piEntries(rec);
    if (!((openFrom || cur >= from!) && (openUntil || cur < until!))) return;
    for (const e of es) {
      e.at = at;
      const [text, cutText, fullText] = cut(e.text ?? '', maxChars);
      e.text = text;
      e.truncated = cutText;
      e.full_chars = fullText;
      const [input, cutIn, fullIn] = cut(e.input ?? '', maxChars);
      if (cutIn) {
        e.input = input;
        e.truncated = true;
        e.full_chars = fullIn;
      }
      out.push(e);
    }
  };
  let parts: Buffer[] = [];
  try {
    const buf = Buffer.allocUnsafe(64 << 10);
    for (;;) {
      let n: number;
      try {
        ({ bytesRead: n } = await fh.read(buf, 0, buf.length, null));
      } catch (e) {
        if (parts.length > 0) take(Buffer.concat(parts));
        return { entries: out, err: pathError('read', path, e) };
      }
      if (n === 0) break;
      let data = buf.subarray(0, n);
      for (;;) {
        const i = data.indexOf(0x0a);
        if (i < 0) {
          parts.push(Buffer.from(data));
          break;
        }
        const line = parts.length > 0 ? Buffer.concat([...parts, data.subarray(0, i)]) : data.subarray(0, i);
        parts = [];
        take(line);
        data = data.subarray(i + 1);
      }
    }
    if (parts.length > 0) take(Buffer.concat(parts));
  } finally {
    await fh.close().catch(() => {});
  }
  return { entries: out, err: null };
}

/** One line as a JSON object; null for anything else (blank, torn, malformed, a scalar). */
function record(line: Buffer): RawMap | null {
  const s = trimSpace(decodeGoString(line));
  if (s === '' || s[0] !== '{') return null;
  return recordOf(s);
}

/** s cut to max code points: the cut text, whether it was cut and the whole length in code points (0 when not cut). */
function cut(s: string, max: number): [string, boolean, number] {
  if (max <= 0 || goLen(s) <= max) return [s, false, 0];
  const runes = [...s];
  if (runes.length <= max) return [s, false, 0];
  return [runes.slice(0, max).join(''), true, runes.length];
}

function entry(role: string, kind: string, text: string): Entry {
  return { seq: 0, spawn: 0, at: '', role, kind, text, tool: '', tool_call_id: '', input: '', is_error: false, truncated: false, full_chars: 0 };
}

/** A content value's blocks: a plain string becomes one text block ("" none). */
function blocks(raw: GoRawJSON | undefined): RawMap[] {
  if (raw === undefined) return [];
  let s: string | undefined;
  let isString = true;
  try {
    s = decode(go.string, raw.text);
  } catch {
    isString = false;
  }
  if (isString) {
    const text = fixDecoded(s ?? '');
    return text === '' ? [] : [textBlock(text)];
  }
  return blockList(raw);
}

/** The text blocks of a content value, newline-joined. */
function joinedText(raw: GoRawJSON | undefined): string {
  return blocks(raw)
    .filter((b) => str(b, 'type') === 'text')
    .map((b) => str(b, 'text'))
    .join('\n');
}

/** One entry per non-empty text block of a content value. */
function textEntries(raw: GoRawJSON | undefined, role: string): Entry[] {
  const out: Entry[] = [];
  for (const b of blocks(raw)) {
    if (str(b, 'type') !== 'text') continue;
    const t = str(b, 'text');
    if (t !== '') out.push(entry(role, TranscriptKindText, t));
  }
  return out;
}

/** A tool call's arguments as compact JSON text; a string argument (pre-encoded arguments) is kept as it is. */
function inputText(raw: GoRawJSON | undefined): string {
  if (raw === undefined || raw.text.length === 0 || raw.text === 'null') return '';
  try {
    const s = decode(go.string, raw.text);
    return fixDecoded(s ?? '');
  } catch {
    return compactJSON(raw);
  }
}

/** Maps one pi session record. */
function piEntries(rec: RawMap): Entry[] {
  switch (str(rec, 'type')) {
    case 'compaction':
      return [entry(TranscriptRoleSystem, TranscriptKindCompaction, str(rec, 'summary'))];
    case 'custom_message':
      return textEntries(rawOf(rec, 'content'), TranscriptRoleSystem);
    case 'message':
      break;
    default:
      return [];
  }
  const [msg, ok] = obj(rec, 'message');
  if (!ok) return [];
  switch (str(msg, 'role')) {
    case 'user':
      return textEntries(rawOf(msg, 'content'), TranscriptRoleUser);
    case 'custom':
      return textEntries(rawOf(msg, 'content'), TranscriptRoleSystem);
    case 'branchSummary':
    case 'compactionSummary':
      return [entry(TranscriptRoleSystem, TranscriptKindCompaction, str(msg, 'summary'))];
    case 'toolResult': {
      const e = entry(TranscriptRoleTool, TranscriptKindToolResult, joinedText(rawOf(msg, 'content')));
      e.tool = str(msg, 'toolName');
      e.tool_call_id = str(msg, 'toolCallId');
      e.is_error = bool(msg, 'isError');
      return [e];
    }
    case 'assistant': {
      const out: Entry[] = [];
      for (const b of blocks(rawOf(msg, 'content'))) {
        switch (str(b, 'type')) {
          case 'text': {
            const t = str(b, 'text');
            if (t !== '') out.push(entry(TranscriptRoleAssistant, TranscriptKindText, t));
            break;
          }
          case 'thinking': {
            const t = str(b, 'thinking');
            if (t !== '') out.push(entry(TranscriptRoleAssistant, TranscriptKindThinking, t));
            break;
          }
          case 'toolCall': {
            const e = entry(TranscriptRoleAssistant, TranscriptKindToolCall, '');
            e.tool = str(b, 'name');
            e.tool_call_id = str(b, 'id');
            e.input = inputText(rawOf(b, 'arguments'));
            out.push(e);
            break;
          }
        }
      }
      const m = str(msg, 'errorMessage');
      if (m !== '') out.push(entry(TranscriptRoleAssistant, TranscriptKindError, m));
      return out;
    }
  }
  return [];
}

/** Maps one claude session record; names collects every tool_use id's tool name (a result names only the id). */
function claudeEntries(rec: RawMap, names: Map<string, string>): Entry[] {
  if (bool(rec, 'isSidechain')) return []; // a subagent's conversation, not the step's
  switch (str(rec, 'type')) {
    case 'system':
      switch (str(rec, 'subtype')) {
        case 'api_error': {
          const [errObj] = obj(rec, 'error');
          let text = str(errObj, 'formatted');
          if (text === '') text = str(errObj, 'message');
          if (text === '') text = str(rec, 'content');
          return [entry(TranscriptRoleSystem, TranscriptKindError, text)];
        }
        case 'compact_boundary':
          return [entry(TranscriptRoleSystem, TranscriptKindCompaction, str(rec, 'content'))];
      }
      return [];
    case 'user': {
      if (bool(rec, 'isMeta')) return []; // a harness-injected note, not the conversation
      const [msg, ok] = obj(rec, 'message');
      if (!ok) return [];
      if (bool(rec, 'isCompactSummary')) return [entry(TranscriptRoleSystem, TranscriptKindCompaction, joinedText(rawOf(msg, 'content')))];
      const out: Entry[] = [];
      for (const b of blocks(rawOf(msg, 'content'))) {
        switch (str(b, 'type')) {
          case 'text': {
            const t = str(b, 'text');
            if (t !== '') out.push(entry(TranscriptRoleUser, TranscriptKindText, t));
            break;
          }
          case 'tool_result': {
            const id = str(b, 'tool_use_id');
            const e = entry(TranscriptRoleTool, TranscriptKindToolResult, joinedText(rawOf(b, 'content')));
            e.tool = names.get(id) ?? '';
            e.tool_call_id = id;
            e.is_error = bool(b, 'is_error');
            out.push(e);
            break;
          }
        }
      }
      return out;
    }
    case 'assistant': {
      const [msg, ok] = obj(rec, 'message');
      if (!ok) return [];
      let textKind = TranscriptKindText;
      if (bool(rec, 'isApiErrorMessage')) textKind = TranscriptKindError;
      else if (str(msg, 'model') === '<synthetic>') return []; // the harness's own placeholder reply, no model's
      const out: Entry[] = [];
      for (const b of blocks(rawOf(msg, 'content'))) {
        switch (str(b, 'type')) {
          case 'text': {
            const t = str(b, 'text');
            if (t !== '') out.push(entry(TranscriptRoleAssistant, textKind, t));
            break;
          }
          case 'thinking': {
            const t = str(b, 'thinking');
            if (t !== '') out.push(entry(TranscriptRoleAssistant, TranscriptKindThinking, t));
            break;
          }
          case 'tool_use':
          case 'server_tool_use': {
            const id = str(b, 'id');
            const name = str(b, 'name');
            if (id !== '') names.set(id, name);
            const e = entry(TranscriptRoleAssistant, TranscriptKindToolCall, '');
            e.tool = name;
            e.tool_call_id = id;
            e.input = inputText(rawOf(b, 'input'));
            out.push(e);
            break;
          }
        }
      }
      return out;
    }
  }
  return [];
}
