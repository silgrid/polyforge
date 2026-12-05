// subagents.ts — Go: internal/polyforge/runtime/subagents.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the claude
// half of a step's subagent conversations. Claude Code writes each subagent's conversation beside the native
// session (~/.claude/projects/<cwd>/<uuid>/subagents/agent-<id>.jsonl + .meta.json); every sync point that copies
// the main session also copies these, under their own names, into capsule.subagentDir of the conversation's FIRST
// capsule transcript. Copies are only added or refreshed, never removed. pi's subagent conversations are recorded
// by the driver from the step's stdout (driver/subagentrec, D2b): nothing of pi's is copied here.

import { lstat } from 'node:fs/promises';
import { basename, join, normalize } from 'node:path';
import { ensureSubagentDir, readSpawnJournal, type SpawnJournalEntry } from '@polyforge/pf-core/capsule';
import { Claude, claudeSubagentFiles, of, validSessionID } from '@polyforge/pf-core/harness';
import { copyReadonly } from '../../sessionjsonl/index.ts';
import { GoPathError, goQuote } from '../../sessionjsonl/goio.ts';
import { sessionPathFor } from '../core/index.ts';
import { errorText } from '@polyforge/pf-core/errors';

/**
 * Go: SyncSubagentTranscripts — best-effort (failures written to process.stderr, never a rejection): one claude
 * conversation per distinct canonical native session uuid of the spawn journal, its trusted first line naming the
 * destination directory.
 */
export async function syncSubagentTranscripts(claudeConfigDir: string, capsuleDir: string): Promise<void> {
  if (claudeConfigDir === '') return;
  let entries: SpawnJournalEntry[];
  try {
    entries = await readSpawnJournal(capsuleDir);
  } catch {
    entries = []; // Go: entries, _ := — an unreadable journal syncs nothing
  }
  const seen = new Set<string>();
  for (const e of entries) {
    const session = e.harness_session ?? '';
    if (of(e.harness ?? '') !== Claude || !validSessionID(session) || seen.has(session)) continue;
    seen.add(session);
    const token = e.spawn_token ?? '';
    const transcript = e.transcript ?? '';
    if (token === '' || token.includes('/') || token.includes('\\') || clean(transcript) !== sessionPathFor(capsuleDir, token)) continue;
    const files = await claudeSubagentFiles(session, claudeConfigDir, capsuleDir);
    if (files === null || files.length === 0) continue;
    const dir = await ensureSubagentDir(capsuleDir, transcript);
    if (dir === null) {
      process.stderr.write(`runtime: subagent sync skipped: no trusted directory beside ${goQuote(transcript)}\n`);
      continue;
    }
    for (const src of files) {
      try {
        await copyIfChanged(src, join(dir, basename(src)));
      } catch (err) {
        process.stderr.write(`runtime: subagent sync: ${errorText(err)}\n`);
      }
    }
  }
}

/**
 * Go: copyIfChanged — src → dst (sessionjsonl copyReadonly) unless dst already holds it (same size, written no
 * earlier than src); a non-regular src or a symlink dst rejects.
 */
export async function copyIfChanged(src: string, dst: string): Promise<void> {
  let si;
  try {
    si = await lstat(src, { bigint: true });
  } catch (err) {
    throw new GoPathError('lstat', src, err);
  }
  if (!si.isFile()) throw new Error(`${src} is not a regular file`);
  let di;
  try {
    di = await lstat(dst, { bigint: true });
  } catch {
    di = null; // absent (or unreadable): copied
  }
  if (di !== null) {
    if (di.isSymbolicLink()) throw new Error(`${dst} is a symlink`);
    if (di.isFile() && di.size === si.size && !(di.mtimeNs < si.mtimeNs)) return;
  }
  await copyReadonly(src, dst);
}

/** filepath.Clean: path.normalize without its kept trailing separator. */
function clean(p: string): string {
  const n = normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}
