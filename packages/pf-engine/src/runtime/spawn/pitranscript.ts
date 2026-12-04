// pitranscript.ts — Go: internal/polyforge/runtime/pitranscript.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the
// live-transcript face. Every pi step gets its capsule's own session directory
// <harness-root>/step-agent-sessions/<dashified-capsule-dir>/ (piSessionDir) as PI_CODING_AGENT_SESSION_DIR; the
// locators find the current dispatch's live transcript (pi: the newest session file since the spawn; claude: the
// native session by its uuid) and syncLiveTranscript copies it onto the dispatch's own capsule session path before
// a seal / pause / bounded-fail commit. The spawn journal is agent-writable, so a path it names is never taken
// verbatim (trustedTranscriptDest, trustedResumeTranscript). The journal's `spawn_token` is the session FILE name,
// never the dispatch token (A1 S2).

import type { capsule } from '@polyforge/pf-core';
import type { Config } from '../state/index.ts';

/** Go: locateSlack — how far before the spawn moment a live transcript's mtime may sit. */
export const locateSlackMs = 2_000;

/**
 * Go: piSessionDirName — the capsule dir (symlinks resolved when it resolves) stripped of one leading separator,
 * every "/ \ :" turned "-", wrapped in "--" … "--".
 */
export function piSessionDirName(capsuleDir: string): Promise<string> {
  void capsuleDir;
  throw new Error('unimplemented: piSessionDirName');
}

/** Go: piSessionDir — <sessionsRoot>/<piSessionDirName>; "" when no store is configured. */
export function piSessionDir(sessionsRoot: string, capsuleDir: string): Promise<string> {
  void sessionsRoot, capsuleDir;
  throw new Error('unimplemented: piSessionDir');
}

/**
 * Go: LocateLiveTranscript — the newest regular *.jsonl in the capsule's session directory whose mtime is at or
 * after notBefore − locateSlackMs; "" when none (never an error).
 */
export function locateLiveTranscript(sessionsRoot: string, capsuleDir: string, notBefore: Date): Promise<string> {
  void sessionsRoot, capsuleDir, notBefore;
  throw new Error('unimplemented: locateLiveTranscript');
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
  void piSessionsRoot, claudeConfigDir, capsuleDir, spawnAt, harness, session;
  throw new Error('unimplemented: locateTranscript');
}

/**
 * Go: LiveTranscript — the current (latest journal line's) dispatch's live transcript: a resumed pi dispatch's
 * capsule file (trustedResumeTranscript), else locateTranscript; "" when nothing resolves.
 */
export function liveTranscript(
  piSessionsRoot: string,
  claudeConfigDir: string,
  capsuleDir: string,
  entries: readonly capsule.SpawnJournalEntry[],
): Promise<string> {
  void piSessionsRoot, claudeConfigDir, capsuleDir, entries;
  throw new Error('unimplemented: liveTranscript');
}

/**
 * Go: trustedResumeTranscript — the capsule transcript a resumed pi dispatch appends to, when an EARLIER journal
 * line declared it as its own token-derived destination and it resolves inside <capsule>/session/ (not a
 * symlink); "" otherwise.
 */
export function trustedResumeTranscript(capsuleDir: string, entries: readonly capsule.SpawnJournalEntry[]): Promise<string> {
  void capsuleDir, entries;
  throw new Error('unimplemented: trustedResumeTranscript');
}

/**
 * Go: Runtime.syncLiveTranscript — the claude subagent sidecars (syncSubagentTranscripts), then the current
 * dispatch's live transcript copied (read-only) onto its trusted capsule session path. Best-effort: never rejects;
 * failures are written to process.stderr. D1e binds it as Lifecycle.syncLiveTranscript.
 */
export function syncLiveTranscript(cfg: Pick<Config, 'harnessRoot'>, capsuleDir: string): Promise<void> {
  void cfg, capsuleDir;
  throw new Error('unimplemented: syncLiveTranscript');
}

/**
 * Go: trustedTranscriptDest — the latest journal line's destination when it equals the runtime's own
 * sessionPathFor(capsule, spawn_token), resolves inside <capsule>/session/ (not a symlink) and no earlier line
 * claims it; null otherwise.
 */
export function trustedTranscriptDest(capsuleDir: string, entries: readonly capsule.SpawnJournalEntry[]): Promise<string | null> {
  void capsuleDir, entries;
  throw new Error('unimplemented: trustedTranscriptDest');
}
