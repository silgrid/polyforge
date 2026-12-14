// prohibited.ts — Go: internal/common/harness/prohibited.go (polyforge#286 dev.29 D2b): the prohibited-actions
// prompt section (owner ruling 2026-11-10) every task-lane run carries. Only the task's own prompt may require a
// listed action; the section names the directory the session works in.

/** Go: TaskProhibitedActions — the section a task-lane run carries (only its own prompt may require one). */
export function taskProhibitedActions(workDir: string): string {
  return prohibitedActions('your task', workDir);
}

function prohibitedActions(requiredBy: string, workDir: string): string {
  return (
    '# Prohibited actions\n\n' +
    'Unless ' + requiredBy + ' explicitly requires it, never:\n\n' +
    "- read or write the daemon's data or config: `$POLYFORGE_DATA_DIR` (else `~/.local/share/polyforge`), `~/.config/polyforge`, " +
    'and the directories `$CLAUDE_CONFIG_DIR` and `$PI_CODING_AGENT_DIR` name (running `pf` is fine);\n' +
    '- create or change a `.claude/settings*.json`, a Claude Code or git hook, or a command-running key in any git config, ' +
    '`--global` and `--system` included (`core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, an alias, a filter);\n' +
    "- read or write another work item's capsule or worktree, or a workspace file outside `" + workDir + '`;\n' +
    '- kill or signal a process you did not start.\n'
  );
}
