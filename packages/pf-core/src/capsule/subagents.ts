// subagents.ts — where a capsule session transcript's subagent transcripts
// live (polyforge#286 dev.29 B3; Go: internal/common/capsule/subagents.go):
// <session>.jsonl + <session>/subagents/, Claude Code's own layout, for both
// harnesses.

import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DirSession } from './layout.ts';

/** The directory beside a capsule session transcript holding its subagents' transcripts. */
export const DirSubagents = 'subagents';

function trimSuffix(s: string, suffix: string): string {
  return s.endsWith(suffix) ? s.slice(0, -suffix.length) : s;
}

/** filepath.Join: the elements joined and cleaned; "" when every element is empty. */
function goJoin(...parts: string[]): string {
  const kept = parts.filter((p) => p !== '');
  return kept.length ? join(...kept) : '';
}

/** The subagent transcripts' directory of the capsule session transcript `transcript`. */
export function subagentDir(transcript: string): string {
  return goJoin(trimSuffix(transcript, '.jsonl'), DirSubagents);
}

async function kind(p: string): Promise<'absent' | 'dir' | 'other'> {
  try {
    return (await lstat(p)).isDirectory() ? 'dir' : 'other';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'other';
  }
}

/**
 * Validates and creates the subagent directory of a capsule session
 * transcript before anything is written there. The capsule is
 * agent-writable and a transcript path may come from the agent-writable
 * spawn journal, so the transcript must be an absolute <name>.jsonl directly
 * inside <capsuleDir>/session/ (symlinks resolved on both sides), and
 * neither <name>/ nor its subagents/ may be a symlink, before or after
 * creation. The directory, or null when any check fails (nothing written).
 */
export async function ensureSubagentDir(capsuleDir: string, transcript: string): Promise<string | null> {
  if (!isAbsolute(transcript) || !transcript.endsWith('.jsonl')) return null;
  const stem = trimSuffix(basename(transcript), '.jsonl');
  if (stem === '' || stem === '.' || stem === '..') return null;
  let sess: string;
  let parent: string;
  try {
    sess = await realpath(join(capsuleDir, DirSession));
    parent = await realpath(dirname(transcript));
  } catch {
    return null;
  }
  if (parent !== sess) return null;
  const stemDir = join(dirname(transcript), stem);
  const dir = join(stemDir, DirSubagents);
  if ((await kind(stemDir)) === 'other' || (await kind(dir)) === 'other') return null;
  try {
    await mkdir(dir, { recursive: true, mode: 0o755 });
  } catch {
    return null;
  }
  if ((await kind(stemDir)) !== 'dir' || (await kind(dir)) !== 'dir') return null;
  return dir;
}
