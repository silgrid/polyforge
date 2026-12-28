// Every task-lane run carries this section; only the task's own prompt may require a listed action.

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
