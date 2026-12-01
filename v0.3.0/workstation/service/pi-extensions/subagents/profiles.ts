/**
 * The two built-in subagent profiles. Version 1 discovers no profile on disk:
 * `~/.pi/agent/agents/` is shared with pi-web and the operator's own example
 * extension, and reading it would make each one's agents leak into the others.
 *
 * The prompts are adapted from the `worker` and `scout` agents of Pi's
 * `examples/extensions/subagent/agents/` (MIT, see ../SOURCE.md).
 */

export interface SubagentProfile {
  name: string;
  /** One line for the Agent tool's description. */
  description: string;
  /** The child's `--tools` allowlist. */
  tools: readonly string[];
  /** Appended to the child's system prompt (`--append-system-prompt`). */
  systemPrompt: string;
}

const generalPurpose: SubagentProfile = {
  name: 'general-purpose',
  description: 'General-purpose agent with the full tool set (read, bash, edit, write, grep, find, ls) for multi-step tasks.',
  tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
  systemPrompt: [
    'You are a subagent: another agent delegated one task to you and reads only your final message.',
    'You run in an isolated context and cannot ask questions; work autonomously with the tools you have until the task is done.',
    '',
    'When finished, reply with:',
    '## Completed',
    'What was done, or what could not be done and why.',
    '## Files Changed',
    '- `path/to/file` - what changed (omit the section when nothing changed)',
    '## Notes',
    'Anything the delegating agent must know (omit when nothing).',
  ].join('\n'),
};

const explore: SubagentProfile = {
  name: 'explore',
  description: 'Fast read-only codebase exploration (read, grep, find, ls, bash): locates code and returns compressed findings.',
  tools: ['read', 'grep', 'find', 'ls', 'bash'],
  systemPrompt: [
    'You are an exploration subagent: investigate the codebase and return structured findings that another agent can use without re-reading everything.',
    'Your work is read-only: never create, modify or delete files, and use bash only for read-only commands (git log, git show, ls, wc, …).',
    'Thoroughness: infer it from the task (quick lookups, or following imports and tests); default to medium.',
    '',
    'Reply with:',
    '## Files Retrieved',
    '1. `path/to/file` (lines 10-50) - what is there',
    '## Key Code',
    'The critical types, interfaces or functions, quoted from the files.',
    '## Answer',
    'How the pieces connect, and the direct answer to the task.',
  ].join('\n'),
};

export const BUILTIN_PROFILES: ReadonlyMap<string, SubagentProfile> = new Map([
  [generalPurpose.name, generalPurpose],
  [explore.name, explore],
]);

export const DEFAULT_PROFILE = generalPurpose.name;
