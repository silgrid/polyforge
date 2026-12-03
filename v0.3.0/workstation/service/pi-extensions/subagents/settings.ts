import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The owner's subagent settings for Pi (设置 → Harness → 子代理 → Pi), as the extension reads them.
 *
 * The host keeps them with its other settings in `<state>/subagent-settings.json` (per-harness keys, the host's
 * `subagent-settings.ts`) and publishes Pi's effective values to `<data root>/settings.json` (PROTOCOL.md §9.3):
 *
 * ```json
 * {"subagents": {"enabled": true, "limit": 20, "model": null}}
 * {"subagents": {"enabled": true, "limit": 20, "model": {"model": "provider/id", "thinking": "high", "tier": "cheap"}}}
 * ```
 *
 * `tiers` (optional, `{"<tier>": {model, thinking?} | null}`) resolves the tiers custom types name (PROTOCOL.md §10).
 * `model` is already resolved by the host from the chosen capability tier (null: follow the parent session's model, or
 * the tier had no usable Pi model). The extension reads the file on every Agent call, so a change applies to the next
 * spawn of every running session. A missing, unreadable or invalid file (or field) means the defaults.
 *
 * Limit bounds: at least 1 (turning subagents off is `enabled`); at most 32, since every running subagent is a child Pi
 * of about 110 MB RSS (SUBAGENT-v2 plan §1.5): 32 is about 3.5 GB for one session.
 */
export const SUBAGENT_LIMIT = { min: 1, max: 32, default: 20 } as const;

export interface SubagentModel {
  /** `--model`: `provider/id` or a bare id. */
  model: string;
  /** `--thinking`, when the tier's candidate names an effort. */
  thinking?: string;
  /** The tier it was resolved from, for messages. */
  tier?: string;
}

export interface SubagentSettings {
  enabled: boolean;
  limit: number;
  model: SubagentModel | null;
  /**
   * The capability tiers custom types name (`model: tier:<id>`, agent-files.ts), resolved by the host like `model`:
   * a model, or null when the tier has no usable Pi model. A tier missing here is not resolved (yet).
   */
  tiers: Record<string, SubagentModel | null>;
}

export const DEFAULT_SUBAGENT_SETTINGS: Readonly<SubagentSettings> = { enabled: true, limit: SUBAGENT_LIMIT.default, model: null, tiers: {} };

/** The file the host publishes Pi's subagent settings to, under the Polyforge data root. */
export function subagentSettingsFile(root: string): string {
  return join(root, 'settings.json');
}

export function isSubagentLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= SUBAGENT_LIMIT.min && (value as number) <= SUBAGENT_LIMIT.max;
}

const modelPattern = /^[^\s\0]{1,256}$/;
const thinkingPattern = /^[a-z]{1,16}$/;
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;

/** A published model, or null when it is absent or not one. */
export function readSubagentModel(value: unknown): SubagentModel | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { model, thinking, tier } = value as Record<string, unknown>;
  if (typeof model !== 'string' || !modelPattern.test(model) || model.startsWith('-')) return null;
  return {
    model,
    ...(typeof thinking === 'string' && thinkingPattern.test(thinking) ? { thinking } : {}),
    ...(typeof tier === 'string' && tierPattern.test(tier) ? { tier } : {}),
  };
}

/** What the host published; each field that is missing or invalid has its default. */
export function readSubagentSettings(root: string): SubagentSettings {
  let value: unknown;
  try {
    value = (JSON.parse(readFileSync(subagentSettingsFile(root), 'utf8')) as { subagents?: unknown })?.subagents;
  } catch {
    return { ...DEFAULT_SUBAGENT_SETTINGS, tiers: {} };
  }
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const tiers: Record<string, SubagentModel | null> = {};
  if (row.tiers && typeof row.tiers === 'object' && !Array.isArray(row.tiers)) {
    for (const [id, item] of Object.entries(row.tiers as Record<string, unknown>)) {
      if (tierPattern.test(id) && (item === null || readSubagentModel(item))) tiers[id] = item === null ? null : readSubagentModel(item);
    }
  }
  return {
    enabled: typeof row.enabled === 'boolean' ? row.enabled : DEFAULT_SUBAGENT_SETTINGS.enabled,
    limit: isSubagentLimit(row.limit) ? row.limit : SUBAGENT_LIMIT.default,
    model: readSubagentModel(row.model),
    tiers,
  };
}
