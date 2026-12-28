import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SUBAGENT_LIMIT = { min: 1, max: 32, default: 20 } as const;

export interface SubagentModel {
  model: string;
  thinking?: string;
}

export interface SubagentSettings {
  enabled: boolean;
  limit: number;
  model: SubagentModel | null;
  default?: SubagentModel | null;
}

export const DEFAULT_SUBAGENT_SETTINGS: Readonly<SubagentSettings> = { enabled: true, limit: SUBAGENT_LIMIT.default, model: null };

export function subagentSettingsFile(root: string): string {
  return join(root, 'settings.json');
}

export function isSubagentLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= SUBAGENT_LIMIT.min && (value as number) <= SUBAGENT_LIMIT.max;
}

const modelPattern = /^[^\s\0]{1,256}$/;
const thinkingPattern = /^[a-z]{1,16}$/;

export function readSubagentModel(value: unknown): SubagentModel | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { model, thinking } = value as Record<string, unknown>;
  if (typeof model !== 'string' || !modelPattern.test(model) || model.startsWith('-')) return null;
  return {
    model,
    ...(typeof thinking === 'string' && thinkingPattern.test(thinking) ? { thinking } : {}),
  };
}

export function readSubagentSettings(root: string): SubagentSettings {
  let value: unknown;
  try {
    value = (JSON.parse(readFileSync(subagentSettingsFile(root), 'utf8')) as { subagents?: unknown })?.subagents;
  } catch {
    return { ...DEFAULT_SUBAGENT_SETTINGS };
  }
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    enabled: typeof row.enabled === 'boolean' ? row.enabled : DEFAULT_SUBAGENT_SETTINGS.enabled,
    limit: isSubagentLimit(row.limit) ? row.limit : SUBAGENT_LIMIT.default,
    model: readSubagentModel(row.model),
    ...(row.default === null || readSubagentModel(row.default) ? { default: readSubagentModel(row.default) } : {}),
  };
}
