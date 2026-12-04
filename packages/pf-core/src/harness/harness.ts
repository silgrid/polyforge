// harness.ts — Go: internal/common/harness/harness.go (polyforge#286 dev.29 D2b): the closed harness set's
// normalization, a candidate's effort argv, and the Claude Code session identity — the daemon-minted session
// uuid, the per-cwd project directory, the native session file and its subagent sidecars. The candidate parse
// itself (ParseCandidate, Normalize, the effort set) is lane B1's port in ../workflow/candidate.ts, re-exported
// by this module's index so `@polyforge/pf-core/harness` reads as Go's package.

import type { Candidate } from '../workflow/candidate.ts';

/** Go: Of — an absent harness ("") is pi (spawn-journal lines that predate the harness field). */
export function of(name: string | undefined | null): string {
  void name;
  throw new Error('unimplemented: of');
}

/**
 * Go: Candidate.EffortArgs — the argv that hands the effort to the candidate's harness: pi `--thinking <level>`,
 * claude `--effort <level>`; null when no effort was given (or for a harness outside the set).
 */
export function effortArgs(c: Candidate): string[] | null {
  void c;
  throw new Error('unimplemented: effortArgs');
}

/** Go: NewSessionID — a random (v4) uuid in canonical lowercase form. */
export function newSessionID(): string {
  throw new Error('unimplemented: newSessionID');
}

/** Go: ValidSessionID — s is a canonical lowercase uuid (8-4-4-4-12 hex), the only shape a session id is trusted in. */
export function validSessionID(s: string): boolean {
  void s;
  throw new Error('unimplemented: validSessionID');
}

/** Go: ClaudeProjectDirName — Claude Code's per-cwd project directory name: every rune outside [A-Za-z0-9] is '-'. */
export function claudeProjectDirName(cwd: string): string {
  void cwd;
  throw new Error('unimplemented: claudeProjectDirName');
}

/**
 * Go: LocateClaudeSession — the native session file of uuid id for a step that ran in capsuleDir
 * (<configDir>/projects/<dir of capsuleDir>/<id>.jsonl, a non-empty regular file, the capsule dir as given or with
 * its symlinks resolved), or "" when id is not a canonical uuid, a dir is unnamed or no such file exists.
 * configDir is explicit: never the process env.
 */
export async function locateClaudeSession(id: string, configDir: string, capsuleDir: string): Promise<string> {
  void id, configDir, capsuleDir;
  throw new Error('unimplemented: locateClaudeSession');
}

/**
 * Go: ClaudeSubagentFiles — the subagent sidecars (agent-<id>.jsonl, agent-<id>.meta.json) Claude Code wrote for
 * the native session id of a step that ran in capsuleDir, sorted, from the first project directory whose
 * <id>/subagents is a real directory (never a symlink); null when there are none or an input is unusable.
 */
export async function claudeSubagentFiles(id: string, configDir: string, capsuleDir: string): Promise<string[] | null> {
  void id, configDir, capsuleDir;
  throw new Error('unimplemented: claudeSubagentFiles');
}
