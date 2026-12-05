// pitranscript.ts — Go: internal/polyforge/runtime/pitranscript.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the
// live-transcript face. Every pi step gets its capsule's own session directory
// <harness-root>/step-agent-sessions/<dashified-capsule-dir>/ (piSessionDir) as PI_CODING_AGENT_SESSION_DIR; the
// locators find the current dispatch's live transcript (pi: the newest session file since the spawn; claude: the
// native session by its uuid) and syncLiveTranscript copies it onto the dispatch's own capsule session path before
// a seal / pause / bounded-fail commit. The spawn journal is agent-writable, so a path it names is never taken
// verbatim (trustedTranscriptDest, trustedResumeTranscript). The journal's `spawn_token` is the session FILE name,
// never the dispatch token (A1 S2).
//
// TS shape: filepath.EvalSymlinks is fs realpath, which answers an absolute path for a relative one (Go keeps it
// relative); capsule dirs are absolute, and both sides of a comparison resolve the same way. Instants are compared
// in nanoseconds (stat's bigint mtimeNs); a journal's started_at keeps its nanoseconds (parseRFC3339Nano) on the way
// from liveTranscript to the locator, and a Date argument carries milliseconds.

import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import type { capsule } from '@polyforge/pf-core';
import { DirSession, readSpawnJournal, type SpawnJournalEntry } from '@polyforge/pf-core/capsule';
import { parseRFC3339Nano } from '@polyforge/pf-core/gostd';
import { Claude, locateClaudeSession, of } from '@polyforge/pf-core/harness';
import { copyReadonly } from '../../sessionjsonl/index.ts';
import { goQuote } from '../../sessionjsonl/goio.ts';
import { sessionPathFor } from '../core/index.ts';
import type { Config } from '../state/index.ts';
import { claudeConfigDir, stepAgentSessionsDir } from './stepagentdir.ts';
import { syncSubagentTranscripts } from './subagents.ts';

/** Go: locateSlack — how far before the spawn moment a live transcript's mtime may sit. */
export const locateSlackMs = 2_000;

const NS_PER_MS = 1_000_000n;

/**
 * Go: piSessionDirName — the capsule dir (symlinks resolved when it resolves) stripped of one leading separator,
 * every "/ \ :" turned "-", wrapped in "--" … "--".
 */
export async function piSessionDirName(capsuleDir: string): Promise<string> {
  let real = capsuleDir;
  try {
    real = await evalSymlinks(capsuleDir);
  } catch {
    // unresolvable: the dir as given
  }
  // strip exactly one leading separator (the rule's ^[/\\] anchor)
  let trimmed = real.startsWith('/') ? real.slice(1) : real;
  if (trimmed.startsWith('\\')) trimmed = trimmed.slice(1);
  return '--' + trimmed.replace(/[/\\:]/g, '-') + '--';
}

/** Go: piSessionDir — <sessionsRoot>/<piSessionDirName>; "" when no store is configured. */
export async function piSessionDir(sessionsRoot: string, capsuleDir: string): Promise<string> {
  if (sessionsRoot === '') return '';
  return join(sessionsRoot, await piSessionDirName(capsuleDir));
}

/**
 * Go: LocateLiveTranscript — the newest regular *.jsonl in the capsule's session directory whose mtime is at or
 * after notBefore − locateSlackMs; "" when none (never an error).
 */
export function locateLiveTranscript(sessionsRoot: string, capsuleDir: string, notBefore: Date): Promise<string> {
  return locateLiveTranscriptNs(sessionsRoot, capsuleDir, dateNs(notBefore));
}

/** locateLiveTranscript over a nanosecond instant; null is Go's zero time (every file is at/after it). */
async function locateLiveTranscriptNs(sessionsRoot: string, capsuleDir: string, notBeforeNs: bigint | null): Promise<string> {
  const dir = await piSessionDir(sessionsRoot, capsuleDir);
  if (dir === '') return ''; // no step session store configured: never the operator's ~/.pi
  let names: string[];
  try {
    // os.ReadDir: lstat-typed entries in file name order (the first of equally new files wins)
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => e.name);
  } catch {
    return '';
  }
  names.sort(byteOrder);
  const floor = notBeforeNs === null ? null : notBeforeNs - BigInt(locateSlackMs) * NS_PER_MS;
  let best = '';
  let bestMod = 0n;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    let mod: bigint;
    try {
      const info = await lstat(join(dir, name), { bigint: true });
      if (!info.isFile()) continue;
      mod = info.mtimeNs;
    } catch {
      continue;
    }
    if (floor !== null && mod < floor) continue; // an earlier derivation's file (or unrelated residue)
    if (best === '' || mod > bestMod) {
      best = join(dir, name);
      bestMod = mod;
    }
  }
  return best;
}

/**
 * Go: LocateTranscript — per harness: claude → its native session (pf-core harness.locateClaudeSession under
 * claudeConfigDir); else pi → locateLiveTranscript since spawnAt (null = Go's zero time).
 */
export function locateTranscript(
  piSessionsRoot: string,
  claudeConfigDir: string,
  capsuleDir: string,
  spawnAt: Date | null,
  harness: string,
  session: string,
): Promise<string> {
  return locateTranscriptNs(piSessionsRoot, claudeConfigDir, capsuleDir, spawnAt === null ? null : dateNs(spawnAt), harness, session);
}

async function locateTranscriptNs(
  piSessionsRoot: string,
  ccDir: string,
  capsuleDir: string,
  spawnAtNs: bigint | null,
  h: string,
  session: string,
): Promise<string> {
  if (of(h) === Claude) return locateClaudeSession(session, ccDir, capsuleDir);
  return locateLiveTranscriptNs(piSessionsRoot, capsuleDir, spawnAtNs);
}

/**
 * Go: LiveTranscript — the current (latest journal line's) dispatch's live transcript: a resumed pi dispatch's
 * capsule file (trustedResumeTranscript), else locateTranscript; "" when nothing resolves.
 */
export async function liveTranscript(
  piSessionsRoot: string,
  claudeConfigDir: string,
  capsuleDir: string,
  entries: readonly capsule.SpawnJournalEntry[],
): Promise<string> {
  const last = entries.at(-1);
  if (last === undefined) return '';
  const claude = of(last.harness ?? '') === Claude;
  if (last.resume && !claude) {
    // a resumed pi dispatch appends to the capsule file itself
    return trustedResumeTranscript(capsuleDir, entries);
  }
  const spawnAtNs = parseRFC3339Nano(last.started_at ?? '');
  if (spawnAtNs === null && !claude) return '';
  return locateTranscriptNs(piSessionsRoot, claudeConfigDir, capsuleDir, spawnAtNs, last.harness ?? '', last.harness_session ?? '');
}

/**
 * Go: trustedResumeTranscript — the capsule transcript a resumed pi dispatch appends to, when an EARLIER journal
 * line declared it as its own token-derived destination and it resolves inside <capsule>/session/ (not a
 * symlink); "" otherwise.
 */
export async function trustedResumeTranscript(capsuleDir: string, entries: readonly capsule.SpawnJournalEntry[]): Promise<string> {
  const last = lastEntry(entries);
  if ((last.transcript ?? '') === '') return '';
  const want = clean(last.transcript!);
  let ok = false;
  for (const e of entries.slice(0, -1)) {
    const token = e.spawn_token ?? '';
    if (token === '' || namesPath(token)) continue;
    if ((e.transcript ?? '') !== '' && clean(e.transcript!) === want && sessionPathFor(capsuleDir, token) === want) {
      ok = true;
      break;
    }
  }
  if (!ok) return '';
  return (await insideSessionDir(capsuleDir, want)) ? want : '';
}

/**
 * Go: Runtime.syncLiveTranscript — the claude subagent sidecars (syncSubagentTranscripts), then the current
 * dispatch's live transcript copied (read-only) onto its trusted capsule session path. Best-effort: never rejects;
 * failures are written to process.stderr. D1e binds it as Lifecycle.syncLiveTranscript.
 */
export async function syncLiveTranscript(cfg: Pick<Config, 'harnessRoot'>, capsuleDir: string): Promise<void> {
  // the claude subagent sidecars ride the same sync
  await syncSubagentTranscripts(claudeConfigDir(), capsuleDir);
  let entries: SpawnJournalEntry[];
  try {
    entries = await readSpawnJournal(capsuleDir);
  } catch {
    entries = []; // Go: entries, _ := — an unreadable journal is a no-op
  }
  const last = entries.at(-1);
  if (last === undefined) return;
  const claude = of(last.harness ?? '') === Claude;
  // a resumed pi dispatch appends to the capsule file itself: nothing to copy; a claude dispatch's native session is
  // always outside the capsule (resumed or not), so it is always copied
  if ((last.transcript ?? '') === '' || (last.resume && !claude)) return;
  // the journal is agent-writable: the destination is never taken from it verbatim
  const dst = await trustedTranscriptDest(capsuleDir, entries);
  if (dst === null) {
    process.stderr.write(`runtime: transcript sync skipped: the latest spawn-journal line names an untrusted destination ${goQuote(last.transcript!)}\n`);
    return;
  }
  // the current dispatch's live transcript through the shared per-dispatch rule
  const src = await liveTranscript(stepAgentSessionsDir(cfg), claudeConfigDir(), capsuleDir, entries);
  if (src === '' || src === dst) return;
  try {
    await copyReadonly(src, dst);
  } catch (err) {
    process.stderr.write(`runtime: transcript sync before commit failed: ${errText(err)}\n`);
  }
}

/**
 * Go: trustedTranscriptDest — the latest journal line's destination when it equals the runtime's own
 * sessionPathFor(capsule, spawn_token), resolves inside <capsule>/session/ (not a symlink) and no earlier line
 * claims it; null otherwise.
 */
export async function trustedTranscriptDest(capsuleDir: string, entries: readonly capsule.SpawnJournalEntry[]): Promise<string | null> {
  const last = lastEntry(entries);
  const token = last.spawn_token ?? '';
  if (token === '' || namesPath(token)) return null;
  const want = sessionPathFor(capsuleDir, token);
  if (clean(last.transcript ?? '') !== want) return null;
  for (const e of entries.slice(0, -1)) {
    if ((e.spawn_token ?? '') === token || ((e.transcript ?? '') !== '' && clean(e.transcript!) === want)) return null;
  }
  return (await insideSessionDir(capsuleDir, want)) ? want : null;
}

/**
 * The jail both trusted-path checks keep: want's parent, symlinks resolved, is <capsuleDir>/session/ resolved (Go:
 * filepath.Rel(sessDir, parent) == "."), and want itself is not a symlink.
 */
async function insideSessionDir(capsuleDir: string, want: string): Promise<boolean> {
  let sessDir: string;
  let parent: string;
  try {
    sessDir = await evalSymlinks(join(capsuleDir, DirSession));
    parent = await evalSymlinks(dirname(want));
  } catch {
    return false;
  }
  if (parent !== sessDir) return false;
  try {
    if ((await lstat(want)).isSymbolicLink()) return false;
  } catch {
    // absent: the copy creates it
  }
  return true;
}

/** entries[len(entries)-1]: Go indexes an empty journal into a panic; the callers never pass one. */
function lastEntry(entries: readonly SpawnJournalEntry[]): SpawnJournalEntry {
  const last = entries.at(-1);
  if (last === undefined) throw new RangeError('runtime: an empty spawn journal has no latest line');
  return last;
}

/** strings.ContainsAny(token, `/\`). */
function namesPath(token: string): boolean {
  return token.includes('/') || token.includes('\\');
}

/** filepath.Clean: path.normalize without its kept trailing separator. */
function clean(p: string): string {
  const n = normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** filepath.EvalSymlinks: Go answers "." for ""; everything else is realpath (see the header). */
async function evalSymlinks(p: string): Promise<string> {
  return p === '' ? '.' : realpath(p);
}

/**
 * A Date as Unix nanoseconds. An invalid Date has no Go counterpart; it reads as the zero time (null) so a locator
 * still never fails.
 */
function dateNs(d: Date): bigint | null {
  const ms = d.getTime();
  return Number.isNaN(ms) ? null : BigInt(ms) * NS_PER_MS;
}

/** sort.Strings: byte (UTF-8) order. */
function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
