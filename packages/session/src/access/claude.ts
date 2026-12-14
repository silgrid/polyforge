// claude.ts — the Claude Code compilers (auth-model §2.1, §2.3).
//
// A session: the permission mode, the host prompt flags dev.30 passes on every mode (an explicit ask rule prompts
// even under bypassPermissions, so 防误操作 needs them on full too), and one inline `--settings` JSON carrying the
// rules — only when there is a rule, so allow-all's argv carries no rule at all. The rules join the user's own
// ~/.claude rules at the CLI layer: polyforge only adds (a deny anywhere beats an allow anywhere).
//
// A step: rules merged into the step's own `--settings` (claudespawn.ts claudeIsolationSettings) and tools appended
// to its pre-approved surface; an undeclared step changes nothing. Paths are `//` absolute.

import { posix } from 'node:path';
import { expandActions } from './actions.ts';
import { absoluteDir } from './normalize.ts';
import type {
  Access, Action, ClaudePermissionMode, ClaudePermissionRules, ClaudeSessionCompiled, ClaudeStepCompiled,
  StepAccess, StepContext,
} from './types.ts';

const modes: Readonly<Record<Access['autonomy'], ClaudePermissionMode>> = { full: 'bypassPermissions', edits: 'acceptEdits', ask: 'default' };
const promptArgs: readonly string[] = Object.freeze(['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
/** The tools a read-only point removes: an Edit rule covers every file-changing built-in; the bare names drop the tools. */
const fileWriteTools: readonly string[] = Object.freeze(['Edit', 'Write', 'NotebookEdit']);
/** The tools network off removes (OD-AM9: every MCP tool too). */
const networkTools: readonly string[] = Object.freeze(['WebFetch', 'WebSearch', 'mcp__*']);
/** The web tools a step with network open gets on top of claudespawn.ts ClaudeStepTools. */
const stepWebTools: readonly string[] = Object.freeze(['WebFetch', 'WebSearch']);

const bashRules = (actions: readonly Action[]) => expandActions(actions).flatMap(e => e.globs.map(g => `Bash(${g})`));

function rules(block: boolean, deny: readonly string[], ask: readonly string[]): ClaudePermissionRules | undefined {
  if (!block && deny.length === 0 && ask.length === 0) return undefined;
  return {
    ...(block ? { blockWritesOutsideWorkingDirectories: true as const } : {}),
    ...(deny.length > 0 ? { deny } : {}),
    ...(ask.length > 0 ? { ask } : {}),
  };
}

/** A session point → the Claude argv's permission part, its rules and what the init frame must echo. */
export function compileClaudeSession(access: Access): ClaudeSessionCompiled {
  const permissionMode = modes[access.autonomy];
  const removed = [...(access.files === 'read-only' ? fileWriteTools : []), ...(access.network === 'off' ? networkTools : [])];
  const permissions = rules(access.files === 'workspace', [...removed, ...bashRules(access.deny)],
    bashRules(access.confirm.filter(a => !access.deny.includes(a))));
  return {
    permissionMode,
    ...(permissions ? { permissions } : {}),
    args: ['--permission-mode', permissionMode, ...promptArgs, ...(permissions ? ['--settings', JSON.stringify({ permissions })] : [])],
  };
}

/** A step's access → the rules for its `--settings` and the tools for its surface. undefined or all-default: nothing. */
export function compileClaudeStep(access: StepAccess | undefined, ctx: StepContext): ClaudeStepCompiled {
  if (access === undefined) return { harness: 'claude', addTools: [] };
  const deny = [
    // read-only: repos/ under the capsule stays untouched; Write remains for artifacts/
    ...(access.files === 'read-only' ? [`Edit(/${posix.join(absoluteDir('capsuleDir', ctx.capsuleDir), 'repos')}/**)`] : []),
    ...bashRules(access.deny ?? []),
  ];
  const permissions = rules(access.files === 'workspace', deny, []);
  return {
    harness: 'claude',
    ...(permissions ? { permissions } : {}),
    addTools: access.network === 'open' ? stepWebTools : [],
  };
}

/**
 * The step's `--settings` JSON and tool list with a compiled step applied: the very strings given back when it
 * changes nothing; else the rules merged into the settings' `permissions` (lists joined, no repeats) and the tools
 * appended (each once).
 */
export function applyClaudeStep(base: { readonly settings: string; readonly tools: string }, step: ClaudeStepCompiled):
  { settings: string; tools: string } {
  const have = base.tools.split(',');
  const add = step.addTools.filter(t => !have.includes(t));
  const tools = add.length > 0 ? [base.tools, ...add].join(',') : base.tools;
  if (!step.permissions) return { settings: base.settings, tools };
  const doc = JSON.parse(base.settings) as Record<string, unknown>;
  const prior = (doc.permissions ?? {}) as Record<string, unknown>;
  const join = (key: 'deny' | 'ask') => {
    const list = [...new Set([...(Array.isArray(prior[key]) ? prior[key] as string[] : []), ...(step.permissions?.[key] ?? [])])];
    return list.length > 0 ? { [key]: list } : {};
  };
  doc.permissions = {
    ...prior,
    ...(step.permissions.blockWritesOutsideWorkingDirectories ? { blockWritesOutsideWorkingDirectories: true } : {}),
    ...join('deny'),
    ...join('ask'),
  };
  return { settings: JSON.stringify(doc), tools };
}
