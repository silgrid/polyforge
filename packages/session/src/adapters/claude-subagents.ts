import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeEfforts } from '@polyforge/contract';
import { polyforgeDataRoot } from '../pi-extensions/common.ts';
import { claudeModelPattern } from '../pi-extensions/subagents/agent-files.ts';

export const CLAUDE_SUBAGENT_LIMIT = { min: 1, max: 32, native: 20 } as const;

export type ClaudeSubagentModel = { model: string; effort?: string };
export interface ClaudeSubagentSettings {
  enabled: boolean;
  limit: number | null;
  model: 'inherit' | ClaudeSubagentModel | null;
  agents?: string;
}

export const NATIVE_CLAUDE_SUBAGENTS: Readonly<ClaudeSubagentSettings> = { enabled: true, limit: null, model: null };
/** Workflow too: its script spawns subagents of its own even without the Agent tool. */
export const claudeSubagentTools = ['Agent', 'Workflow'] as const;

export function claudeSubagentsFile(root: string = polyforgeDataRoot()): string {
  return join(root, 'claude-subagents.json');
}

export function claudeAgentsFile(root: string = polyforgeDataRoot()): string {
  return join(root, 'claude-agents.json');
}

function agentsFileOf(root: string): string | undefined {
  const file = claudeAgentsFile(root);
  try { return statSync(file).isFile() ? file : undefined; } catch { return undefined; }
}

export function isClaudeSubagentLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= CLAUDE_SUBAGENT_LIMIT.min && (value as number) <= CLAUDE_SUBAGENT_LIMIT.max;
}

export function isClaudeModelId(value: unknown): value is string {
  return typeof value === 'string' && claudeModelPattern.test(value);
}

export function readClaudeSubagentModel(value: unknown): ClaudeSubagentSettings['model'] {
  if (value === 'inherit') return 'inherit';
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { model, effort } = value as Record<string, unknown>;
  if (!isClaudeModelId(model)) return null;
  return {
    model,
    ...(typeof effort === 'string' && claudeEfforts.includes(effort) ? { effort } : {}),
  };
}

export function readClaudeSubagents(root: string = polyforgeDataRoot()): ClaudeSubagentSettings {
  let value: unknown;
  const agents = agentsFileOf(root);
  try { value = JSON.parse(readFileSync(claudeSubagentsFile(root), 'utf8')); }
  catch { return { ...NATIVE_CLAUDE_SUBAGENTS, ...(agents ? { agents } : {}) }; }
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    enabled: typeof row.enabled === 'boolean' ? row.enabled : true,
    limit: isClaudeSubagentLimit(row.limit) ? row.limit : null,
    model: readClaudeSubagentModel(row.model),
    ...(agents ? { agents } : {}),
  };
}

// In `--settings`: an `env` in ~/.claude/settings.json overrides the process environment, and `--settings` overrides that file.
// `_FORCE=1` makes Claude ignore the Agent call's `model` and a definition's (2.1.326, 2.1.329).
export function claudeSubagentArgs(settings: ClaudeSubagentSettings): string[] {
  // The `=` form: the option is variadic and would take a following positional value as another tool name.
  if (!settings.enabled) return [`--disallowedTools=${claudeSubagentTools.join(',')}`];
  const env: Record<string, string> = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' };
  if (settings.limit !== null) env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(settings.limit);
  if (settings.model === 'inherit') Object.assign(env, { CLAUDE_CODE_SUBAGENT_MODEL: 'inherit', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' });
  else if (settings.model) {
    Object.assign(env, { CLAUDE_CODE_SUBAGENT_MODEL: settings.model.model, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
      ...(settings.model.effort ? { CLAUDE_CODE_SUBAGENT_EFFORT: settings.model.effort } : {}) });
  }
  return ['--settings', JSON.stringify({ env }), ...(settings.agents ? ['--agents', settings.agents] : [])];
}
