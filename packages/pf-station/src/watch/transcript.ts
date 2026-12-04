// transcript.ts — the transcript read face (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/transcript.go —
// GET /jobs/{wi}/transcript, `pf watch <wi> --transcript`: one step agent's conversation (user and agent messages,
// tool calls with their arguments, tool results) read from the work item's capsule on THIS machine, as a paged
// timeline.
//
// The capsule's spawn journal is the index: one line per dispatch (step, round, harness, spawn, start). A selection is
// one step's round — every dispatch of that step carrying that round — or the one dispatch a spawn names. The work
// item's latest dispatch reads its live harness session file (the Cell's locateTranscript), else its capsule copy;
// every other dispatch reads its capsule copy (session/), by the journal line's base name inside the capsule's real
// session/ directory, never a symlink (the journal is agent-writable). Conversations that span dispatches are split
// by time (a resumed dispatch starts at its own start less resumeSlack; a dispatch a later one resumes ends where that
// one starts). Nothing here writes or talks to aihub beyond the one work-item read that names a capsule the Cell holds
// no job of.
//
// Reach: a step token is refused DAEMON-403 (Go stepOriginRefusal); a task token and the user face may read.

import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule, config } from '@polyforge/pf-core';
import { ERROR_CODES, GO_ZERO_TIME, decode, marshal, protocol, type api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import * as harness from '@polyforge/pf-core/harness';
import { timeline } from '@polyforge/pf-engine/sessionjsonl';
import { stepOriginRefusal } from '../guard/index.ts';
import { answerError, answerJSON, type RouteHandler } from '../routes/index.ts';
import { contextOf, type WatchCtx, type WatchDeps } from './deps.ts';
import { parseInt64, pidAlive, queryGet, queryValues, stepDispatchLive, wireInt } from './util.ts';

/** Go strconv.Quote (fmt %q), on Go's own Unicode tables. */
const goQuote = config.gotext.goQuote;

// The transcript page bounds (Go internal/common/protocol/transcript.go:15-18): entries per page (limit) and the cut
// of each text or tool input (max_chars, code points).
export const TranscriptDefaultLimit = 200;
export const TranscriptMaxLimit = 1000;
export const TranscriptDefaultMaxChars = 4000;
export const TranscriptMaxMaxChars = 65536;

/**
 * Go transcriptPageBytes: one page's text and input bytes (the artifact face's 4 MiB) — a page that would pass it ends
 * early, at least one entry long, with more set.
 */
const transcriptPageBytes = 4 << 20;
/**
 * Go resumeSlack (2s, in ns): widens a resumed dispatch's start backwards (its start stamp is second-granular; a
 * record dropped at the seam would be lost to both dispatches).
 */
const resumeSlack = 2_000_000_000n;

/** time.Time{} in ns since the Unix epoch: Go's IsZero instant (timeline takes it, like null, as an open bound). */
const GO_ZERO_NS = capsule.parseRFC3339Nano(GO_ZERO_TIME)!;

/** Go transcriptQuery: step/round or spawn (0 = not given), the page cursor and size, and the field cut. */
export interface TranscriptQuery {
  step: string;
  round: bigint;
  spawn: bigint;
  after: bigint;
  limit: number;
  maxChars: number;
}

type Journal = capsule.SpawnJournalEntry;
/** The latest dispatch's live transcript ("" = none). */
type LiveFn = (entries: Journal[]) => Promise<string>;
/** Whether the latest dispatch is live now. */
type RunningFn = (last: Journal) => Promise<boolean>;

/** A journal integer (Go int/int64) as a bigint. */
const int = (n: capsule.GoInt | undefined): bigint => BigInt(n ?? 0);

/** Go parseTranscriptQuery: the query with its defaults; the error is the text after "transcript: ". */
export function parseTranscriptQuery(v: Map<string, string[]>): [TranscriptQuery, Error | null] {
  const q: TranscriptQuery = { step: queryGet(v, 'step'), round: 0n, spawn: 0n, after: 0n, limit: TranscriptDefaultLimit, maxChars: TranscriptDefaultMaxChars };
  const num = (key: string, min: bigint, max: bigint): [bigint | null, Error | null] => {
    const s = queryGet(v, key);
    if (s === '') return [null, null];
    const n = parseInt64(s);
    if (n === null || n < min || n > max) return [null, new Error(`${key}=${goQuote(s)}: want an integer in [${min}, ${max}]`)];
    return [n, null];
  };
  let limit = BigInt(q.limit);
  let maxChars = BigInt(q.maxChars);
  const fields: [key: string, min: bigint, max: bigint, set: (n: bigint) => void][] = [
    ['round', 1n, 1n << 31n, (n) => (q.round = n)],
    ['spawn', 1n, 1n << 31n, (n) => (q.spawn = n)],
    ['after', 0n, 1n << 62n, (n) => (q.after = n)],
    ['limit', 1n, BigInt(TranscriptMaxLimit), (n) => (limit = n)],
    ['max_chars', 1n, BigInt(TranscriptMaxMaxChars), (n) => (maxChars = n)],
  ];
  for (const [key, min, max, set] of fields) {
    const [n, err] = num(key, min, max);
    if (err !== null) return [q, err];
    if (n !== null) set(n);
  }
  q.limit = Number(limit);
  q.maxChars = Number(maxChars);
  if (q.spawn > 0n && (q.step !== '' || q.round > 0n)) {
    return [q, new Error("spawn selects one dispatch; step and round select a step's round — not both")];
  }
  return [q, null];
}

/** Go transcriptRoute: GET /jobs/{wi}/transcript. */
export function transcriptRoute(deps: WatchDeps): RouteHandler {
  return async (req) => {
    const wi = req.params.wi ?? '';
    const reason = stepOriginRefusal(req.method, `/jobs/${wi}/transcript`, req.identity);
    if (reason !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, reason);
    const [q, qerr] = parseTranscriptQuery(queryValues(req.rawQuery));
    if (qerr !== null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'transcript: ' + qerr.message);
    const ctx = contextOf(deps, req.cell);
    let [canonical, item] = await ctx.fns.resolveWI(ctx.cell, wi);
    if (canonical === '') canonical = wi;
    // a PfError (CORE-404) or the journal's read error answers through the router (Go writeErrOf)
    const [dir, slug, running] = await transcriptCapsule(ctx, canonical, item);
    const locate = ctx.cell.locateTranscript;
    const live: LiveFn | null = locate !== null ? (entries) => locate(dir, entries) : null;
    const ans = await readTranscript(dir, live, running, q);
    ans.work_item = canonical;
    ans.slug = slug;
    return answerJSON(200, marshal(protocol.TranscriptAnswer, ans));
  };
}

/**
 * Go transcriptCapsule: the work item's capsule on this machine — a held job's own, else the one its hub record names
 * under the project's mapped workspace (capsules/<project>-<seq>, its capsule.json naming the work item). running
 * reports whether the job's current dispatch is live (a running job with a live driver, the current step in progress,
 * the dispatch's process alive). Throws PfError CORE-404 when there is none.
 */
export async function transcriptCapsule(ctx: WatchCtx, wi: string, item: api.WorkItem | null): Promise<[dir: string, slug: string, running: RunningFn]> {
  const ji = ctx.cell.rt.info(wi);
  if (ji !== null && ji.capsuleDir !== '') {
    const running: RunningFn = async (last) => (await stepDispatchLive(ji, ctx.fns)) && pidAlive(Number(last.pid ?? 0));
    return [ji.capsuleDir, ji.slug, running];
  }
  if (item === null) {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `work item ${wi} is unknown or unreadable at aihub, and this machine holds no job of it`);
  }
  let ws: string;
  try {
    const plan = ctx.cell.plan();
    if (plan === null) throw new Error('no workspace mapping');
    ws = plan.workspaceFor(item.project);
  } catch {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `work item ${wi}: project ${goQuote(item.project)} is not mapped on this machine`);
  }
  const dir = goJoin(ws, 'capsules', ctx.fns.pathName(item.slug, wi));
  let isDir = false;
  try {
    isDir = (await stat(dir)).isDirectory();
  } catch {
    // isDir stays false
  }
  if (!isDir) {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `work item ${wi} has no capsule on this machine (it did not run here, or its capsule was removed)`);
  }
  const [id, ok] = await capsuleWorkItem(dir);
  if (ok && id !== wi) throw new PfError(ERROR_CODES.ErrCoreNotFound, `the capsule ${dir} belongs to work item ${id}, not ${wi}`);
  return [dir, item.slug, async () => false];
}

/** Go capsuleWorkItem: the work item id capsule.json names. */
export async function capsuleWorkItem(dir: string): Promise<[string, boolean]> {
  let id: capsule.Identity | null;
  try {
    id = decode(capsule.Identity, await readFile(join(dir, capsule.CapsuleJSON), 'utf8'));
  } catch {
    return ['', false];
  }
  const w = id?.work_item_id ?? '';
  return w === '' ? ['', false] : [w, true];
}

/**
 * Go readTranscript: the selection q names from the capsule at dir. live resolves the latest dispatch's live
 * transcript ("" = none; null = no locator), running whether that dispatch is live now. Throws (Go's fmt.Errorf, a
 * DAEMON-500) when the journal is unreadable.
 */
export async function readTranscript(dir: string, live: LiveFn | null, running: RunningFn | null, q: TranscriptQuery): Promise<protocol.TranscriptAnswer> {
  const dispatches: protocol.TranscriptDispatch[] = [];
  const page: protocol.TranscriptEntry[] = [];
  const ans: protocol.TranscriptAnswer = {
    work_item: '',
    dispatches,
    selection: { spawns: [] },
    entries: page,
    total: 0,
    after: wireInt(q.after),
    next_after: wireInt(q.after),
    more: false,
  };
  let entries: Journal[];
  try {
    entries = await capsule.readSpawnJournal(dir);
  } catch (e) {
    const path = join(dir, capsule.DirRuntimeState, capsule.SpawnJournalFile);
    throw new Error(`transcript: the capsule spawn journal is unreadable: ${readFileErrorText(path, e)}`, { cause: e });
  }
  if (entries.length === 0) return ans;
  const latest = entries.length - 1;
  // each dispatch's source: its capsule copy, the latest one's live file
  const copies: string[] = [];
  const sources: string[] = [];
  for (const [i, e] of entries.entries()) {
    copies[i] = await capsuleTranscript(dir, e);
    sources[i] = copies[i]!;
    if (i === latest && live !== null) {
      const p = await live(entries);
      if (p !== '') sources[i] = p;
    }
    const disp: protocol.TranscriptDispatch = {
      spawn: wireInt(int(e.spawn_n)),
      step: e.step_id ?? '',
      round: wireInt(int(e.round)),
      harness: harness.of(e.harness),
      resume: e.resume ?? false,
      started_at: e.started_at ?? '',
    };
    if (!(await isRegularFile(sources[i]!))) disp.missing = true;
    dispatches.push(disp);
  }
  if (running !== null && (await running(entries[latest]!))) dispatches[latest]!.running = true;
  const [selection, picked] = selectDispatches(entries, q);
  ans.selection = selection;
  let seq = 0n;
  let nextAfter = q.after;
  let budget = transcriptPageBytes;
  let full = false;
  for (const i of picked) {
    if (dispatches[i]!.missing) continue;
    const [from, until] = dispatchWindow(entries, copies, i);
    // a read failure keeps what was read before it: the entries counted stay stable for the next read
    const { entries: es } = await timeline(sources[i]!, harness.of(entries[i]!.harness), from, until, q.maxChars);
    for (const e of es) {
      seq++;
      if (seq <= q.after || full) continue;
      const size = Buffer.byteLength(e.text ?? '') + Buffer.byteLength(e.input ?? '');
      if (page.length >= q.limit || (page.length > 0 && size > budget)) {
        full = true; // the page ends here; later entries are counted only
        continue;
      }
      budget -= size;
      e.seq = wireInt(seq);
      e.spawn = wireInt(int(entries[i]!.spawn_n));
      page.push(e);
      nextAfter = seq;
    }
  }
  ans.total = wireInt(seq);
  ans.next_after = wireInt(nextAfter);
  ans.more = nextAfter < seq;
  return ans;
}

/**
 * Go selectDispatches: the one dispatch spawn names, or every dispatch of step (default: the latest dispatch's)
 * carrying round (default: that step's highest), in journal order. entries is never empty.
 */
export function selectDispatches(entries: Journal[], q: TranscriptQuery): [protocol.TranscriptSelection, number[]] {
  let step = '';
  let round = 0n;
  let spawn = 0n;
  let picked: number[] = [];
  if (q.spawn > 0n) {
    spawn = q.spawn;
    for (const [i, e] of entries.entries()) {
      if (int(e.spawn_n) === q.spawn) {
        step = e.step_id ?? '';
        round = int(e.round);
        picked = [i];
      }
    }
  } else {
    step = q.step;
    round = q.round;
    if (step === '') step = entries[entries.length - 1]!.step_id ?? '';
    if (round === 0n) {
      for (const e of entries) if ((e.step_id ?? '') === step && int(e.round) > round) round = int(e.round);
    }
    for (const [i, e] of entries.entries()) if ((e.step_id ?? '') === step && int(e.round) === round) picked.push(i);
  }
  const sel: protocol.TranscriptSelection = {
    step,
    round: wireInt(round),
    spawn: wireInt(spawn),
    spawns: picked.map((i) => wireInt(int(entries[i]!.spawn_n))),
  };
  return [sel, picked];
}

/**
 * Go dispatchWindow: the time window (ns; null = open) of dispatch i's records in its transcript — a resumed dispatch
 * starts at its own start less resumeSlack (its file holds the conversation before it too), a fresh one at its file's
 * beginning; it ends where the next dispatch writing the same capsule file (a resume of it) starts, else open.
 */
export function dispatchWindow(entries: Journal[], copies: string[], i: number): [from: bigint | null, until: bigint | null] {
  let from: bigint | null = null;
  if (entries[i]!.resume) from = dispatchStart(entries[i]!);
  if (copies[i] === '') return [from, null];
  for (let j = i + 1; j < entries.length; j++) {
    if (copies[j] === copies[i]) return [from, dispatchStart(entries[j]!)];
  }
  return [from, null];
}

/**
 * Go dispatchStart: a dispatch's start less resumeSlack — the earlier of its process start stamp and its journal
 * stamp (null, Go's zero time, when neither parses).
 */
export function dispatchStart(e: Journal): bigint | null {
  const isZero = (t: bigint | null) => t === null || t === GO_ZERO_NS;
  let start: bigint | null = null;
  for (const s of [e.started_at ?? '', e.at ?? '']) {
    const t = capsule.parseRFC3339Nano(s);
    if (t !== null && (isZero(start) || t < start!)) start = t;
  }
  if (isZero(start)) return null;
  return start! - resumeSlack;
}

/**
 * Go capsuleTranscript: a dispatch's capsule copy — the file its journal line names, taken by its base name inside
 * the capsule's own session/ directory (itself no symlink), and not when it exists as a symlink or anything else but
 * a regular file (the line is agent-writable, so its path is never followed verbatim). A resumed pi dispatch names
 * its predecessor's file. "" = no copy.
 */
export async function capsuleTranscript(dir: string, e: Journal): Promise<string> {
  const transcript = e.transcript ?? '';
  if (transcript === '') return '';
  const base = goBase(transcript);
  if (base === '.' || base === '..' || base === '/') return '';
  const sess = join(dir, capsule.DirSession);
  try {
    if (!(await lstat(sess)).isDirectory()) return '';
  } catch {
    return '';
  }
  const path = join(sess, base);
  try {
    if (!(await lstat(path)).isFile()) return '';
  } catch {
    // absent (or unreadable): the path stands; the stat of the dispatch index marks it missing
  }
  return path;
}

// ---------------------------------------------------------------------------
// Go standard-library readings this file needs

/** os.Stat(p) succeeded on a regular file (Go: p != "" && err == nil && fi.Mode().IsRegular()). */
async function isRegularFile(p: string): Promise<boolean> {
  if (p === '') return false;
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** filepath.Base: the last element, trailing slashes dropped; "." for "", "/" for slashes only. */
function goBase(p: string): string {
  if (p === '') return '.';
  let s = p;
  while (s.length > 0 && s.endsWith('/')) s = s.slice(0, -1);
  if (s === '') return '/';
  return s.slice(s.lastIndexOf('/') + 1);
}

/** filepath.Join: path.join without the trailing slash Node keeps from the last element. */
function goJoin(...parts: string[]): string {
  const j = join(...parts);
  return j.length > 1 && j.endsWith('/') ? j.slice(0, -1) : j;
}

/** glibc strerror texts (Go syscall.Errno.Error on linux) of the errors os.ReadFile can meet. */
const STRERROR: Readonly<Record<string, string>> = {
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  EISDIR: 'is a directory',
  ENOTDIR: 'not a directory',
  ELOOP: 'too many levels of symbolic links',
  ENAMETOOLONG: 'file name too long',
  EIO: 'input/output error',
  EMFILE: 'too many open files',
  ENFILE: 'too many open files in system',
  ENXIO: 'no such device or address',
  EINVAL: 'invalid argument',
};

/**
 * os.ReadFile's *fs.PathError text: a directory fails at the read (`read <path>: is a directory`), anything else at
 * the open (`open <path>: <strerror>`); an errno outside STRERROR keeps Node's message.
 */
function readFileErrorText(path: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code ?? '';
  const text = STRERROR[code] ?? (err instanceof Error ? err.message : String(err));
  return `${code === 'EISDIR' ? 'read' : 'open'} ${path}: ${text}`;
}
