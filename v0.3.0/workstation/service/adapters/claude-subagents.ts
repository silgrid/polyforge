import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeEfforts } from '../harness-options.ts';
import { polyforgeDataRoot } from '../pi-extensions/common.ts';

/**
 * The owner's subagent settings for Claude Code (设置 → Harness → 子代理 → Claude Code), as a native Claude start reads
 * them. The host keeps the choices in `<state>/subagent-settings.json` (`claude` key, claude-subagent-settings.ts) and
 * publishes the effective values, the tier already resolved to a model, to `<data root>/claude-subagents.json`:
 *
 * ```json
 * {"enabled": true, "limit": null, "model": null}
 * {"enabled": true, "limit": 4, "model": "inherit"}
 * {"enabled": true, "limit": null, "model": {"model": "opus", "effort": "high", "tier": "strong"}}
 * {"enabled": false, "limit": null, "model": null}
 * ```
 *
 * `limit` null and `model` null leave Claude's own behaviour (20 subagents at once; each subagent's model from the Agent
 * call, its definition, else the parent's). A missing, unreadable or invalid file (or field) means exactly that.
 *
 * What each value does, measured on Claude Code 2.1.326 and 2.1.329 (lanes/D26-dist/CSA/handoff.md §1):
 * - `enabled: false` → `--disallowedTools=Agent,Workflow`: no Agent tool in the session nor in its subagents, and no
 *   Workflow tool (a workflow script spawns subagents of its own even without the Agent tool).
 * - `limit` → `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`: a further Agent call while that many run is refused
 *   ("Concurrent subagent limit reached"), foreground and background alike.
 * - `model: "inherit"` → `CLAUDE_CODE_SUBAGENT_MODEL=inherit` + `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`: every subagent
 *   (Agent and Workflow) runs on the parent's current model; the Agent call's `model` and a definition's `model` are ignored.
 * - `model: {model, effort?}` → `CLAUDE_CODE_SUBAGENT_MODEL=<model>` + `…_FORCE=1` (+ `CLAUDE_CODE_SUBAGENT_EFFORT`).
 * - always (subagents on) `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`: subagents have no Agent tool (no nesting; owner 12-02).
 * The environment goes in `--settings {"env":…}`: an `env` in the user's ~/.claude/settings.json overrides the process
 * environment, while `--settings` overrides that file and keeps its other keys (the gateway).
 *
 * SA3: the custom subagent types with `claude-tools` (subagent-types.ts, PROTOCOL.md §10) are compiled by the host into
 * `<data root>/claude-agents.json`; when that file is there (and subagents are on) it goes as `--agents <file>` (Claude
 * 2.1.326/2.1.329 take a file path; a name there wins over ~/.claude/agents — CSA handoff K16/K19).
 *
 * Restricted profiles never read this: they run with `--tools ''` (claude-restricted.ts) and so without subagents.
 */
export const CLAUDE_SUBAGENT_LIMIT = { min: 1, max: 32, native: 20 } as const;

export type ClaudeSubagentModel = { model: string; effort?: string; tier?: string };
export interface ClaudeSubagentSettings {
  enabled: boolean;
  limit: number | null;
  /** null: Claude's own choice; `inherit`: the parent's model for every subagent; else the model every subagent runs on. */
  model: 'inherit' | ClaudeSubagentModel | null;
  /** SA3: the compiled custom types (`--agents`), when there are any. */
  agents?: string;
}

export const NATIVE_CLAUDE_SUBAGENTS: Readonly<ClaudeSubagentSettings> = { enabled: true, limit: null, model: null };
/** The tools that start subagents: removed together when subagents are off. */
export const claudeSubagentTools = ['Agent', 'Workflow'] as const;

export function claudeSubagentsFile(root: string = polyforgeDataRoot()): string {
  return join(root, 'claude-subagents.json');
}

/** SA3: the custom types for Claude, compiled by the host (subagent-types.ts). */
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

// A Claude model alias or ID as `--model` takes it; nothing that could read as an option or carry whitespace.
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,199}$/;
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;

export function isClaudeModelId(value: unknown): value is string {
  return typeof value === 'string' && modelPattern.test(value);
}

export function readClaudeSubagentModel(value: unknown): ClaudeSubagentSettings['model'] {
  if (value === 'inherit') return 'inherit';
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { model, effort, tier } = value as Record<string, unknown>;
  if (!isClaudeModelId(model)) return null;
  return {
    model,
    ...(typeof effort === 'string' && claudeEfforts.includes(effort) ? { effort } : {}),
    ...(typeof tier === 'string' && tierPattern.test(tier) ? { tier } : {}),
  };
}

/** What the host published; each field that is missing or invalid has Claude's own behaviour. */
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

/** The launch arguments for `settings`: always the nesting limit, then what differs from Claude's own behaviour. */
export function claudeSubagentArgs(settings: ClaudeSubagentSettings): string[] {
  // The `=` form: the option is variadic and would take a following positional value as another tool name.
  if (!settings.enabled) return [`--disallowedTools=${claudeSubagentTools.join(',')}`];
  // Owner 12-02: a subagent never starts subagents (Claude allows 3 levels by default; depth 1 removes the Agent tool
  // from every subagent — CSA handoff K14, measured on 2.1.326/2.1.329), as Pi's subagents cannot.
  const env: Record<string, string> = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' };
  if (settings.limit !== null) env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(settings.limit);
  if (settings.model === 'inherit') Object.assign(env, { CLAUDE_CODE_SUBAGENT_MODEL: 'inherit', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' });
  else if (settings.model) {
    Object.assign(env, { CLAUDE_CODE_SUBAGENT_MODEL: settings.model.model, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
      ...(settings.model.effort ? { CLAUDE_CODE_SUBAGENT_EFFORT: settings.model.effort } : {}) });
  }
  return ['--settings', JSON.stringify({ env }), ...(settings.agents ? ['--agents', settings.agents] : [])];
}
