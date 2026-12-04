// subagents.ts — Go: internal/polyforge/runtime/subagents.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the claude
// half of a step's subagent conversations. Claude Code writes each subagent's conversation beside the native
// session (~/.claude/projects/<cwd>/<uuid>/subagents/agent-<id>.jsonl + .meta.json); every sync point that copies
// the main session also copies these, under their own names, into capsule.subagentDir of the conversation's FIRST
// capsule transcript. Copies are only added or refreshed, never removed. pi's subagent conversations are recorded
// by the driver from the step's stdout (driver/subagentrec, D2b): nothing of pi's is copied here.

/**
 * Go: SyncSubagentTranscripts — best-effort (failures written to process.stderr, never a rejection): one claude
 * conversation per distinct canonical native session uuid of the spawn journal, its trusted first line naming the
 * destination directory.
 */
export function syncSubagentTranscripts(claudeConfigDir: string, capsuleDir: string): Promise<void> {
  void claudeConfigDir, capsuleDir;
  throw new Error('unimplemented: syncSubagentTranscripts');
}

/**
 * Go: copyIfChanged — src → dst (sessionjsonl copyReadonly) unless dst already holds it (same size, written no
 * earlier than src); a non-regular src or a symlink dst rejects.
 */
export function copyIfChanged(src: string, dst: string): Promise<void> {
  void src, dst;
  throw new Error('unimplemented: copyIfChanged');
}
