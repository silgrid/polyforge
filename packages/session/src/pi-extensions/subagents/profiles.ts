import { listAgentFiles } from './agent-files.ts';
import type { AgentType, ModelChoice } from './agent-files.ts';

/**
 * The two built-ins, whose prompts are adapted from an MIT source (../SOURCE.md), then the custom types in Polyforge's own
 * `<data root>/agents/` (PROTOCOL.md §10). Never `~/.pi/agent/agents/`: the operator's own extensions share that one, and
 * each one's agents would leak into the others. A file cannot take a built-in name.
 */

export interface SubagentProfile {
  name: string;
  /** One line, for the Agent tool's description. */
  description: string;
  tools: readonly string[];
  systemPrompt: string;
  /** `user`: from a file. */
  source: 'builtin' | 'user';
  file?: string;
  model?: ModelChoice;
  piModel?: string;
  piThinking?: string;
  /** A custom type's default; an explicit Agent{isolation} wins. */
  isolation?: 'worktree';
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
  source: 'builtin',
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
  source: 'builtin',
};

export const BUILTIN_PROFILES: ReadonlyMap<string, SubagentProfile> = new Map([
  [generalPurpose.name, generalPurpose],
  [explore.name, explore],
]);

export const DEFAULT_PROFILE = generalPurpose.name;

/** Before a custom type's prompt: the child must know it is a subagent whose final message is all that counts. */
export const USER_TYPE_PREAMBLE = [
  'You are a subagent: another agent delegated one task to you and reads only your final message.',
  'You run in an isolated context and cannot ask questions; work autonomously with the tools you have until the task is done.',
].join('\n');

export function userProfile(type: AgentType & { piTools: string[] }, file: string): SubagentProfile {
  return {
    name: type.name, description: type.description, tools: type.piTools, systemPrompt: `${USER_TYPE_PREAMBLE}\n\n${type.prompt}`,
    source: 'user', file, model: type.model, ...(type.piModel ? { piModel: type.piModel } : {}),
    ...(type.piThinking ? { piThinking: type.piThinking } : {}),
    ...(type.isolation ? { isolation: type.isolation } : {}),
  };
}

export interface ProfileCatalog {
  /** Built-ins first, then the valid custom types Pi may use. */
  profiles: Map<string, SubagentProfile>;
  /** By type name. */
  invalid: Map<string, { file: string; errors: string[] }>;
  /** Valid types without `pi-tools` (Claude Code only). */
  claudeOnly: Set<string>;
  dir: string;
}

/** Read anew each time; never throws: a bad file is an `invalid` entry, a missing directory means no types. */
export function loadProfiles(root: string, step = false): ProfileCatalog {
  const profiles = new Map<string, SubagentProfile>(BUILTIN_PROFILES);
  const invalid: ProfileCatalog['invalid'] = new Map();
  if (step) return { profiles, invalid, claudeOnly: new Set(), dir: '' };
  const claudeOnly = new Set<string>();
  let dir = '';
  try {
    const listing = listAgentFiles(root);
    dir = listing.dir;
    for (const entry of listing.files) {
      if (!entry.type) {
        if (!profiles.has(entry.name)) invalid.set(entry.name, { file: `${listing.dir}/${entry.file}`, errors: entry.errors });
      } else if (!entry.type.piTools) claudeOnly.add(entry.name);
      else profiles.set(entry.name, userProfile(entry.type as AgentType & { piTools: string[] }, `${listing.dir}/${entry.file}`));
    }
  } catch {
    // The built-ins still work.
  }
  return { profiles, invalid, claudeOnly, dir };
}

/** For the model; undefined when `name` can run on Pi. */
export function profileProblem(catalog: ProfileCatalog, name: string): string | undefined {
  if (catalog.profiles.has(name)) return undefined;
  const available = [...catalog.profiles.keys()].join(', ');
  const bad = catalog.invalid.get(name);
  if (bad) return `Agent: subagent_type ${JSON.stringify(name)} is defined in ${bad.file} but the file is invalid: ${bad.errors.join(' ')} Available: ${available}.`;
  if (catalog.claudeOnly.has(name)) return `Agent: subagent_type ${JSON.stringify(name)} is for Claude Code only (its file has no pi-tools). Available: ${available}.`;
  return `Agent: unknown subagent_type ${JSON.stringify(name)}; available: ${available}.`;
}
