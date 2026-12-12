// subagentrec.ts — Go: internal/polyforge/driver/subagentrec.go (polyforge#286 dev.29 D2b): a pi step's subagent
// conversations, recorded into the capsule while they run. pi's subagent tool streams each child's whole
// conversation on the step's stdout (tool_execution_update partialResult.details.results[i].messages, the final one
// on tool_execution_end); the recorder hangs on the same record tap and keeps each child as a pi-shaped transcript
// beside the conversation's capsule transcript (capsule subagentDir):
//
//   session/<stem>/subagents/<tool call id>-<i>.jsonl      one {"type":"message","timestamp",message} per message
//   session/<stem>/subagents/<tool call id>-<i>.meta.json  {agentType, description, toolUseId, index, finished,
//                                                          exitCode?, isError?, timedOut?, timeoutSeconds?}
//
// feed is synchronous and cheap (it runs on the stdout reader): the file writes it decides are queued in arrival
// order and run asynchronously; flush() settles once every queued write has run (tests, and a caller that must see
// the files).

import { createHash } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync, errorText } from '@polyforge/kernel';
import { ensureSubagentDir } from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { GoRawJSON } from '../../../../kernel/src/index.ts';
import { decode, go, marshal, type GoType } from '../../../../contract/index.ts';
import { PiSubagentTool } from '../../../../session/src/supervise/index.ts';

/** Go: piSubagentResult — one child of a subagent call. */
interface PiSubagentResult {
  agent?: string;
  task?: string;
  exitCode?: number | bigint | null;
  stopReason?: string;
  messages?: (GoRawJSON | undefined)[] | null;
  /** a child stopped by its wall clock (polyforge#200): the stop's kill leaves exitCode null */
  timedOut?: boolean;
  timeoutSeconds?: number | bigint | null;
}
const PiSubagentResult: GoType<PiSubagentResult> = go.struct('driver.piSubagentResult', () => [
  go.field('agent', go.string),
  go.field('task', go.string),
  go.field('exitCode', go.ptr(go.int)),
  go.field('stopReason', go.string),
  go.field('messages', go.slice(go.raw)),
  go.field('timedOut', go.bool),
  go.field('timeoutSeconds', go.ptr(go.int)),
]);

/** Go: piToolOutcome. */
interface PiToolOutcome {
  details?: { mode?: string; results?: PiSubagentResult[] | null };
}
const PiToolOutcome: GoType<PiToolOutcome> = go.struct('driver.piToolOutcome', () => [
  go.field(
    'details',
    go.struct('driver.piToolOutcomeDetails', () => [go.field('mode', go.string), go.field('results', go.slice(PiSubagentResult))]),
  ),
]);

/** Go: piToolExecution — the part of a pi tool_execution_* record the recorder reads. */
interface PiToolExecution {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  partialResult?: PiToolOutcome | null;
  result?: PiToolOutcome | null;
}
const PiToolExecution: GoType<PiToolExecution> = go.struct('driver.piToolExecution', () => [
  go.field('type', go.string),
  go.field('toolCallId', go.string),
  go.field('toolName', go.string),
  go.field('partialResult', go.ptr(PiToolOutcome)),
  go.field('result', go.ptr(PiToolOutcome)),
]);

const exitCodeOf = (r: PiSubagentResult): number | null => (r.exitCode === undefined || r.exitCode === null ? null : Number(r.exitCode));

/** Go: piSubagentResult.failed — a non-zero exit, a turn stopped on an error or an abort, or a timed-out child. */
function failed(r: PiSubagentResult): boolean {
  const code = exitCodeOf(r);
  return (r.timedOut ?? false) || (code !== null && code !== 0) || r.stopReason === 'error' || r.stopReason === 'aborted';
}

/** Go: piSubagentResult.notStarted — a parallel task's placeholder: exitCode -1 and no message yet. */
function notStarted(r: PiSubagentResult): boolean {
  return exitCodeOf(r) === -1 && (r.messages?.length ?? 0) === 0;
}

/** Go: recordedSubagent — what this recorder has written for one child. */
interface RecordedSubagent {
  /** messages appended to its transcript */
  written: number;
  /** the meta file's last written body */
  meta: string;
}

/** Go: piSubagentRecorder — records one pi dispatch's subagent conversations. */
export class PiSubagentRecorder {
  readonly capsuleDir: string;
  /** the conversation's capsule transcript */
  readonly transcript: string;

  /** its subagent dir, once ensured */
  #dir = '';
  /** no trusted directory: record nothing */
  #disabled = false;
  readonly #runs = new Map<string, RecordedSubagent>();
  /** the queued work, in arrival order */
  #chain: Promise<void> = Promise.resolve();

  constructor(capsuleDir: string, transcript: string) {
    this.capsuleDir = capsuleDir;
    this.transcript = transcript;
  }

  /** Go: Feed — takes one stdout record of the dispatch (a cheap filter here; the decode and writes queued). */
  feed(line: string): void {
    if (this.#disabled || !line.includes('"tool_execution_') || !line.includes('"' + PiSubagentTool + '"')) return;
    this.#chain = this.#chain
      .then(() => this.#process(line))
      .catch((e: unknown) => {
        process.stderr.write(`driver: subagent transcripts: ${errorText(e)}\n`);
      });
  }

  /** Settles once every write queued by feed so far has run (TS-only: Go's Feed writes inline). */
  flush(): Promise<void> {
    return this.#chain;
  }

  async #process(line: string): Promise<void> {
    if (this.#disabled) return;
    let rec: PiToolExecution | undefined;
    try {
      rec = decode(PiToolExecution, line);
    } catch {
      return;
    }
    if (!rec || rec.toolName !== PiSubagentTool || !rec.toolCallId) return;
    let outcome: PiToolOutcome | null | undefined;
    let end = false;
    switch (rec.type) {
      case 'tool_execution_update':
        outcome = rec.partialResult;
        break;
      case 'tool_execution_end':
        outcome = rec.result;
        end = true;
        break;
      default:
        return;
    }
    const results = outcome?.details?.results ?? [];
    if (!outcome || results.length === 0) return;
    if (this.#dir === '') {
      const dir = await ensureSubagentDir(this.capsuleDir, this.transcript);
      if (dir === null) {
        this.#disabled = true;
        process.stderr.write(`driver: subagent transcripts not recorded: no trusted directory beside ${gostd.goQuote(this.transcript)}\n`);
        return;
      }
      this.#dir = dir;
    }
    // A child is finished at the call's tool_execution_end or — in a chain — once a later step started (the
    // extension streams a running child's exitCode as 0, so that says nothing).
    for (let i = 0; i < results.length; i++) {
      const res = results[i]!;
      if (!end && notStarted(res)) continue; // a parallel task still queued: nothing to record yet
      const finished = end || (outcome.details?.mode === 'chain' && i < results.length - 1);
      try {
        await this.#record(rec.toolCallId, i, res, finished);
      } catch (e) {
        process.stderr.write(`driver: subagent transcript ${rec.toolCallId}-${i}: ${errorText(e)}\n`);
      }
    }
  }

  /** Go: record — brings one child's transcript and meta up to the update. */
  async #record(callID: string, index: number, res: PiSubagentResult, finished: boolean): Promise<void> {
    const stem = subagentFileStem(callID, index);
    const messages = res.messages ?? [];
    let run = this.#runs.get(stem);
    const fresh = run === undefined || messages.length < run.written;
    if (run === undefined) {
      run = { written: 0, meta: '' };
      this.#runs.set(stem, run);
    }
    if (fresh || messages.length > run.written) {
      const from = fresh ? 0 : run.written;
      let b = '';
      for (const raw of messages.slice(from)) b += piMessageRecord(raw ?? NULL_RAW) + '\n';
      await writeRecords(join(this.#dir, stem + '.jsonl'), b, fresh);
      run.written = messages.length;
    }
    const meta: Record<string, unknown> = {
      agentType: res.agent ?? '',
      description: res.task ?? '',
      toolUseId: callID,
      index,
      finished,
    };
    if (finished) {
      // each child's own failure, never the call's
      meta['isError'] = failed(res);
      const code = exitCodeOf(res);
      if (code !== null) meta['exitCode'] = code;
      if (res.timedOut) meta['timedOut'] = true;
      if (res.timeoutSeconds !== undefined && res.timeoutSeconds !== null) meta['timeoutSeconds'] = Number(res.timeoutSeconds);
    }
    const body = marshal(go.any, meta);
    if (body === run.meta) return;
    await writeAsync(join(this.#dir, stem + '.meta.json'), Buffer.from(body, 'utf8'), 0o644);
    run.meta = body;
  }
}

/** A JSON null message element (json.RawMessage keeps the literal). */
const NULL_RAW = new GoRawJSON('null');

/** Go: writeRecords — appends whole lines to the transcript (truncating it first when fresh); never through a symlink. */
async function writeRecords(path: string, lines: string, fresh: boolean): Promise<void> {
  const flags = fsc.O_WRONLY | fsc.O_CREAT | fsc.O_NOFOLLOW | (fresh ? fsc.O_TRUNC : fsc.O_APPEND);
  const f = await open(path, flags, 0o644);
  try {
    await f.write(Buffer.from(lines, 'utf8'));
  } finally {
    await f.close();
  }
}

/** Go: piMessageLine — one record of a recorded child transcript (pi's session message record shape). */
interface PiMessageLine {
  type: string;
  timestamp?: string;
  message: GoRawJSON;
}
const PiMessageLine: GoType<PiMessageLine> = go.struct('driver.piMessageLine', () => [
  go.field('type', go.string),
  go.field('timestamp', go.string, 'omitempty'),
  go.field('message', go.raw),
]);

/** The probe of a message's `timestamp` (Go: struct{ Timestamp json.Number }). */
const TimestampProbe: GoType<{ timestamp?: GoRawJSON }> = go.struct('driver.timestampProbe', () => [go.field('timestamp', go.raw)]);

/** JSON's number grammar (what json.Number accepts, quoted or not). */
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const INT64_MAX = 2n ** 63n - 1n;

/**
 * The epoch-ms timestamp of a child message: a JSON number (or a quoted number, as json.Number takes it) that
 * strconv.ParseInt reads as a positive int64; null otherwise.
 */
function messageMillis(raw: GoRawJSON): bigint | null {
  let probe: { timestamp?: GoRawJSON } | undefined;
  try {
    probe = decode(TimestampProbe, raw.text);
  } catch {
    return null;
  }
  const text = probe?.timestamp?.text;
  if (text === undefined || text === 'null') return null;
  let lit = text;
  if (text.startsWith('"')) {
    try {
      lit = JSON.parse(text) as string;
    } catch {
      return null;
    }
  }
  // json.Number refuses anything else (Unmarshal fails: no timestamp); ParseInt takes integers only
  if (!JSON_NUMBER.test(lit) || !/^-?\d+$/.test(lit)) return null;
  const ms = BigInt(lit);
  return ms > 0n && ms <= INT64_MAX ? ms : null;
}

/** Go's time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z") (a year past 9999 written in full). */
function isoMillis(ms: bigint): string {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}T` +
    `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}.${pad(d.getUTCMilliseconds(), 3)}Z`
  );
}

/** Go: newPiSubagentRecorder. */
export function newPiSubagentRecorder(capsuleDir: string, transcript: string): PiSubagentRecorder {
  return new PiSubagentRecorder(capsuleDir, transcript);
}

/**
 * Go: piMessageRecord — one child message wrapped as a pi session message record
 * ({"type":"message","timestamp"?,"message"}), its integer epoch-ms timestamp as the record's ISO time.
 */
export function piMessageRecord(raw: GoRawJSON): string {
  const rec: PiMessageLine = { type: 'message', message: raw };
  const ms = messageMillis(raw);
  if (ms !== null) {
    const ts = isoMillis(ms);
    if (ts !== '') rec.timestamp = ts;
  }
  try {
    return marshal(PiMessageLine, rec);
  } catch {
    return '{"type":"message"}';
  }
}

/**
 * Go: subagentFileStem — one child's file stem: the tool call id with every rune outside [A-Za-z0-9_-] replaced by
 * '_' and cut at 64 runes (plus "_" and 8 hex of the id's sha256 when either changed it), then "-<index>".
 */
export function subagentFileStem(callID: string, index: number): string {
  let safe: string[] = [];
  let changed = false;
  for (const c of callID) {
    if (/^[A-Za-z0-9_-]$/.test(c)) {
      safe.push(c);
    } else {
      safe.push('_');
      changed = true;
    }
  }
  if (safe.length > 64) {
    safe = safe.slice(0, 64);
    changed = true;
  }
  let name = safe.join('');
  if (changed) name += '_' + createHash('sha256').update(callID, 'utf8').digest('hex').slice(0, 8);
  return `${name}-${index}`;
}
