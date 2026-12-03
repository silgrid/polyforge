import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { CLAUDE_SUBAGENT_LIMIT, claudeSubagentsFile, isClaudeModelId, isClaudeSubagentLimit } from './adapters/claude-subagents.ts';
import type { ClaudeSubagentSettings } from './adapters/claude-subagents.ts';
import { claudeEfforts, piEfforts } from './harness-options.ts';
import type { Catalog } from './harness-options.ts';
import type { Data } from './http.ts';
import { writeFileAtomic } from './state-file.ts';

/**
 * 设置 → Harness → 子代理 → Claude Code: the `claude` row of `<state>/subagent-settings.json` (subagent-settings.ts) and
 * its publication to `<data root>/claude-subagents.json`, which every native Claude start reads
 * (adapters/claude-subagents.ts says what each value does in Claude Code, as measured).
 *
 * - `enabled` (default true): off, new Claude sessions start without the Agent and Workflow tools.
 * - `limit` (1–32, or null: Claude's own 20): subagents one Claude session runs at once.
 * - `model`: `native` (default: Claude's own choice — the Agent call's model, the agent definition's, else the parent's),
 *   `parent` (every subagent on the parent session's current model, whatever the call or the definition says) or
 *   `tier:<id>`, a capability tier of the host's `[step_tiers]`: its first `claude:` candidate that Claude's model catalog
 *   lists (any first one when there is no catalog). A tier with none falls back to `parent`, and the snapshot says why.
 * The values apply from the next start of a Claude session: a running Claude process keeps the ones it started with.
 */

const tierId = /^[a-z][a-z0-9-]{0,39}$/;
export type ClaudeModelChoice = 'native' | 'parent' | `tier:${string}`;
export type ClaudeSubagentValues = { enabled: boolean; limit: number | null; model: ClaudeModelChoice };
export type ClaudeEffective =
  | { kind: 'native' }
  | { kind: 'parent' }
  | { kind: 'tier'; tier: string; model: string; label: string; effort?: string }
  | { kind: 'fallback'; tier: string; reason: string };

function isModelChoice(value: unknown): value is ClaudeModelChoice {
  return value === 'native' || value === 'parent' || (typeof value === 'string' && value.startsWith('tier:') && tierId.test(value.slice(5)));
}

/** The `claude` fields of subagent-settings.ts: how a stored value is read and how a written string becomes one. */
export const claudeFields: Record<string, { read(value: unknown): boolean; parse(value: string): unknown }> = {
  enabled: { read: value => typeof value === 'boolean', parse: value => value === 'true' ? true : value === 'false' ? false : undefined },
  // '' clears it: Claude's own limit.
  limit: { read: value => value === null || isClaudeSubagentLimit(value),
    parse: value => value === '' ? null : /^\d{1,3}$/.test(value) && isClaudeSubagentLimit(Number(value)) ? Number(value) : undefined },
  model: { read: isModelChoice, parse: value => isModelChoice(value) ? value : undefined },
};

export const claudeRefusals: Record<string, string> = {
  'claude.enabled': '启用子代理须为开或关。',
  'claude.limit': `子代理数量须为 ${CLAUDE_SUBAGENT_LIMIT.min}–${CLAUDE_SUBAGENT_LIMIT.max} 之间的整数，或留空沿用 Claude 默认值。`,
  'claude.model': '子代理模型须为「沿用 Claude 默认」「跟随父会话」或一个能力档。',
};

export function claudeValues(row: Data | undefined): ClaudeSubagentValues {
  const field = <T>(name: string, fallback: T): T => claudeFields[name].read(row?.[name]) ? row![name] as T : fallback;
  return { enabled: field('enabled', true), limit: field<number | null>('limit', null), model: field<ClaudeModelChoice>('model', 'native') };
}

/** Whether resolving the row needs Claude's model catalog (a catalog read starts a Claude probe). */
export function needsClaudeCatalog(row: Data | undefined): boolean {
  return claudeValues(row).model.startsWith('tier:');
}

/** `claude:<model>[:<effort>]` as pf's harness.ParseCandidate splits it; undefined for another harness. */
export function claudeCandidate(candidate: string): { model: string; effort?: string } | undefined {
  const [harness, ...parts] = candidate.split(':');
  if (harness.trim() !== 'claude' || !parts.length) return;
  const last = parts.at(-1)!.trim();
  const effort = parts.length > 1 && piEfforts.includes(last) ? (parts.pop(), last) : undefined;
  const model = parts.join(':').trim();
  if (!isClaudeModelId(model)) return;
  return { model, ...(effort && claudeEfforts.includes(effort) ? { effort } : {}) };
}

/** What `choice` means now: Claude's own choice, the parent's model, a tier's first usable Claude model, or the fallback. */
export function resolveClaudeModel(choice: ClaudeModelChoice, tiers: ReadonlyMap<string, readonly string[]> | undefined,
  catalog: Catalog | null): ClaudeEffective {
  if (choice === 'native' || choice === 'parent') return { kind: choice };
  const tier = choice.slice(5);
  if (!tiers) return { kind: 'fallback', tier, reason: '无法读取能力档，子代理沿用父会话的模型。' };
  const candidates = tiers.get(tier);
  if (!candidates?.length) return { kind: 'fallback', tier, reason: `能力档 ${tier} 未配置，子代理沿用父会话的模型。` };
  const claude = candidates.map(claudeCandidate).filter(candidate => candidate !== undefined);
  if (!claude.length) return { kind: 'fallback', tier, reason: `能力档 ${tier} 没有 Claude Code 模型，子代理沿用父会话的模型。` };
  for (const candidate of claude) {
    const row = catalog?.models.find(entry => entry.id === candidate.model || entry.resolvedModel === candidate.model);
    // Without a catalog nothing can be checked: the first Claude candidate goes, as pf's own chain would try it first.
    if (row || !catalog) {
      return { kind: 'tier', tier, model: candidate.model, label: row?.name || candidate.model, ...(candidate.effort ? { effort: candidate.effort } : {}) };
    }
  }
  return { kind: 'fallback', tier, reason: `能力档 ${tier} 的 Claude Code 模型都不在 Claude Code 的模型目录里，子代理沿用父会话的模型。` };
}

/** The `claude` section of the route's snapshot. */
export function claudeSnapshot(row: Data | undefined, tiers: ReadonlyMap<string, readonly string[]> | undefined, effective: ClaudeEffective) {
  const values = claudeValues(row);
  const ids = new Set(['default', ...(tiers?.keys() ?? [])]);
  if (values.model.startsWith('tier:')) ids.add(values.model.slice(5));
  const tierOptions = [...ids].map(id => ({ value: `tier:${id}`, label: `能力档 ${id}${tiers && !tiers.get(id)?.length ? '（未配置）' : ''}` }));
  return {
    enabled: values.enabled,
    limit: { value: values.limit, ...CLAUDE_SUBAGENT_LIMIT },
    model: {
      value: values.model,
      options: [{ value: 'native', label: '沿用 Claude 默认' }, { value: 'parent', label: '跟随父会话' }, ...tierOptions],
      effective,
      ...(tiers ? {} : { tiersIssue: '无法读取能力档。' }),
    },
  };
}

export function publishedClaude(values: ClaudeSubagentValues, effective: ClaudeEffective): ClaudeSubagentSettings {
  const model = effective.kind === 'native' ? null
    : effective.kind === 'tier' ? { model: effective.model, ...(effective.effort ? { effort: effective.effort } : {}), tier: effective.tier }
    : 'inherit';
  return { enabled: values.enabled, limit: values.limit, model };
}

/**
 * Writes Claude's effective values where a Claude start reads them, unless the file already says so. With nothing saved
 * and no copy there (and no `force`), Claude's own behaviour applies already and nothing is written under HOME.
 * Throws what the write throws.
 */
export function publishClaude(dataRoot: string, row: Data | undefined, effective: ClaudeEffective, force = false): void {
  const file = claudeSubagentsFile(dataRoot);
  const text = `${JSON.stringify(publishedClaude(claudeValues(row), effective))}\n`;
  const present = existsSync(file);
  if (!force && !present && !Object.keys(row ?? {}).length) return;
  if (present) {
    try { if (readFileSync(file, 'utf8') === text) return; } catch { /* rewritten below */ }
  }
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, text);
}

/** Whether a refresh has anything to do: something saved for Claude, or a copy published earlier. */
export function claudePublished(dataRoot: string, row: Data | undefined): boolean {
  return !!Object.keys(row ?? {}).length || existsSync(claudeSubagentsFile(dataRoot));
}
