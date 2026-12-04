// harness.ts — Go: internal/common/harness/harness.go (polyforge#286 dev.29 D2b): the closed harness set's
// normalization, a candidate's effort argv, and the Claude Code session identity — the daemon-minted session
// uuid, the per-cwd project directory, the native session file and its subagent sidecars. The candidate parse
// itself (ParseCandidate, Normalize, the effort set) is lane B1's port in ../workflow/candidate.ts, re-exported
// by this module's index so `@polyforge/pf-core/harness` reads as Go's package.

import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { Claude, Pi, type Candidate } from '../workflow/candidate.ts';

/** Go: Of — an absent harness ("") is pi (spawn-journal lines that predate the harness field). */
export function of(name: string | undefined | null): string {
  return name ? name : Pi;
}

/**
 * Go: Candidate.EffortArgs — the argv that hands the effort to the candidate's harness: pi `--thinking <level>`,
 * claude `--effort <level>`; null when no effort was given (or for a harness outside the set).
 */
export function effortArgs(c: Candidate): string[] | null {
  if (c.effort === '') return null;
  switch (c.harness) {
    case Claude:
      return ['--effort', c.effort];
    case Pi:
      return ['--thinking', c.effort];
  }
  return null;
}

/** Go: NewSessionID — a random (v4) uuid in canonical lowercase form. */
export function newSessionID(): string {
  // crypto.randomUUID is Go's mint: 16 random bytes, version 4, variant 10, canonical lowercase
  return randomUUID();
}

/** Go: ValidSessionID — s is a canonical lowercase uuid (8-4-4-4-12 hex), the only shape a session id is trusted in. */
export function validSessionID(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
}

/** Go: ClaudeProjectDirName — Claude Code's per-cwd project directory name: every rune outside [A-Za-z0-9] is '-'. */
export function claudeProjectDirName(cwd: string): string {
  let out = '';
  for (const r of cwd) out += /^[A-Za-z0-9]$/.test(r) ? r : '-';
  return out;
}

/**
 * Go: claudeProjectDirs — the project directory names a capsule's claude sessions may live under: the capsule dir as
 * given, and with its symlinks resolved when that differs.
 */
async function claudeProjectDirs(capsuleDir: string): Promise<string[]> {
  const dirs = [claudeProjectDirName(capsuleDir)];
  try {
    const real = await realpath(capsuleDir);
    if (real !== capsuleDir) dirs.push(claudeProjectDirName(real));
  } catch {
    // unresolvable: the name as given only
  }
  return dirs;
}

/** Go: realDir — p is a directory itself, not a symlink to one. */
async function realDir(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Go: claudeSidecarName — the name shape of Claude Code's subagent sidecars. */
const claudeSidecarName = /^agent-[A-Za-z0-9_-]+\.(jsonl|meta\.json)$/;

/**
 * Go: LocateClaudeSession — the native session file of uuid id for a step that ran in capsuleDir
 * (<configDir>/projects/<dir of capsuleDir>/<id>.jsonl, a non-empty regular file, the capsule dir as given or with
 * its symlinks resolved), or "" when id is not a canonical uuid, a dir is unnamed or no such file exists.
 * configDir is explicit: never the process env.
 */
export async function locateClaudeSession(id: string, configDir: string, capsuleDir: string): Promise<string> {
  if (!validSessionID(id) || configDir === '' || capsuleDir === '') return '';
  for (const d of await claudeProjectDirs(capsuleDir)) {
    const p = join(configDir, 'projects', d, id + '.jsonl');
    try {
      const st = await lstat(p);
      if (st.isFile() && st.size > 0) return p;
    } catch {
      // absent here: the next directory
    }
  }
  return '';
}

/**
 * Go: ClaudeSubagentFiles — the subagent sidecars (agent-<id>.jsonl, agent-<id>.meta.json) Claude Code wrote for
 * the native session id of a step that ran in capsuleDir, sorted, from the first project directory whose
 * <id>/subagents is a real directory (never a symlink); null when there are none or an input is unusable.
 */
export async function claudeSubagentFiles(id: string, configDir: string, capsuleDir: string): Promise<string[] | null> {
  if (!validSessionID(id) || configDir === '' || capsuleDir === '') return null;
  for (const d of await claudeProjectDirs(capsuleDir)) {
    const session = join(configDir, 'projects', d, id);
    const sub = join(session, 'subagents');
    if (!(await realDir(session)) || !(await realDir(sub))) continue; // absent, or a symlink: never followed
    let ents;
    try {
      ents = await readdir(sub, { withFileTypes: true });
    } catch {
      continue;
    }
    const out: string[] = [];
    for (const e of ents) {
      if (!e.isFile() || !claudeSidecarName.test(e.name)) continue;
      out.push(join(sub, e.name));
    }
    // sort.Strings: the names are ASCII (the sidecar shape), so code-unit order is byte order
    out.sort();
    return out.length > 0 ? out : null;
  }
  return null;
}
