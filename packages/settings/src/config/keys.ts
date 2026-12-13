import { diagnosticString } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
// keys.ts — the canonical key model `pf config` edits and the reload class
// table (Go: internal/polyforge/cli/config_keys.go): the key name, how a
// `pf config` argument addresses it, and its reload class. One fact, one
// place: the argument parser, the rendered key lists and the reload outcomes
// derive from configKeyDefs.

import { parseSectionHeader, StepTiersSection } from '@polyforge/kernel';
import { stepTierName } from './tables.ts';
import { LangEN, LangZhCN } from './daemon.ts';

/** The reload classification of one key. */
export type ConfigClass = 'live' | 'next-claim' | 'restart-only' | 'cli-only';
export const ConfigLive: ConfigClass = 'live';
export const ConfigNextClaim: ConfigClass = 'next-claim';
export const ConfigRestartOnly: ConfigClass = 'restart-only';
export const ConfigCLIOnly: ConfigClass = 'cli-only';

/** How a `pf config` key argument addresses the file. */
export type ConfigKeyKind = 'flat' | 'daemon' | 'workspace' | 'policy' | 'model' | 'step_tiers';

interface ConfigKeyDef {
  name: string;
  kind: ConfigKeyKind;
  class: ConfigClass;
}

const d = (name: string, kind: ConfigKeyKind, cls: ConfigClass): ConfigKeyDef => ({ name, kind, class: cls });

/** The one ordered key model: flat keys, [daemon] keys in the docs' order. */
export const configKeyDefs: readonly ConfigKeyDef[] = Object.freeze([
  d('server', 'flat', ConfigRestartOnly),
  d('api_key', 'flat', ConfigRestartOnly),
  d('daemon_socket', 'flat', ConfigRestartOnly),
  d('user_id', 'flat', ConfigCLIOnly),
  d('claude_bin', 'flat', ConfigLive),
  d('step_timeout', 'daemon', ConfigLive),
  d('stall_window', 'daemon', ConfigLive),
  d('harness_root', 'daemon', ConfigRestartOnly),
  d('operator_agent_dir', 'daemon', ConfigRestartOnly),
  d('python', 'daemon', ConfigRestartOnly),
  d('container_engine', 'daemon', ConfigRestartOnly),
  d('max_concurrent_jobs', 'daemon', ConfigLive),
  d('max_concurrent_tasks', 'daemon', ConfigLive),
  d('max_concurrent_bars', 'daemon', ConfigLive),
  d('bar_load_threshold', 'daemon', ConfigLive),
  d('command_path', 'daemon', ConfigLive),
  d('cell_max_concurrent_jobs', 'daemon', ConfigLive),
  d('machine_id', 'daemon', ConfigRestartOnly),
  d('heartbeat_every', 'daemon', ConfigLive),
  d('agent_language', 'daemon', ConfigLive),
  d('transient_error_patterns', 'daemon', ConfigLive),
  d('model_error_patterns', 'daemon', ConfigLive),
  d('slow_model_median_latency', 'daemon', ConfigLive),
  d('slow_model_p90_latency', 'daemon', ConfigLive),
].map((x) => Object.freeze(x)));

/** The whole [memory_policy] family's reload class, and its label in outcomes. */
export const MemoryPolicyClass: ConfigClass = ConfigNextClaim;
export const MemoryPolicyLabel = '[memory_policy]';
/** A whole [workspace."<path>"] section's class. */
export const ConfigSectionClass: ConfigClass = ConfigNextClaim;
/** The retired [model] source key: `pf config unset` removes it, `pf config set` refuses it. */
export const RetiredModelSourceKey = 'model.source';
/** Why the retired [model] source is refused and what replaces it. */
export const RetiredModelSourceReason =
  '[model] source is retired and never read: every Cell uses the models and credentials set in Settings › Harness';

/** The [step_tiers] catalog's label and class. */
export const StepTiersLabel = '[step_tiers]';
export const StepTiersClass: ConfigClass = ConfigLive;

/** Every cli.toml key in canonical order. */
export function configKeys(): string[] {
  return configKeyDefs.map((x) => x.name);
}

function lookupConfigKey(name: string): ConfigKeyDef | null {
  return configKeyDefs.find((x) => x.name === name) ?? null;
}

/** A key name's reload class (null = not a config key). */
export function configClassOf(name: string): ConfigClass | null {
  return lookupConfigKey(name)?.class ?? null;
}

/** One parsed key argument. */
export interface ConfigKey {
  kind: ConfigKeyKind;
  /** flat/daemon key name, the workspace path as spelled, the policy entry, or the tier. */
  name: string;
  /** policy: the list name (record | skip). */
  list: string;
  /** The argument as given (error messages). */
  raw: string;
  /** null for a workspace section. */
  cls: ConfigClass | null;
}

/** parseConfigKey: a flat key, a [daemon] key (bare or "[daemon] <key>"), a whole [workspace."<path>"] section, … */
export function parseConfigKey(arg: string): ConfigKey {
  const raw = arg;
  const a = trimSpace(arg);
  if (a === '') {
    throw new Error('config: a key is required (a flat key, a [daemon] key or [workspace."<path>"]); see `pf help config`');
  }
  if (a.startsWith('[workspace.')) {
    if (!a.endsWith(']')) throw new Error(`config: malformed workspace section key ${diagnosticString(raw)} (want [workspace."<path>"])`);
    let key: string;
    try {
      key = parseSectionHeader(a, 0);
    } catch (err) {
      throw new Error(`config: ${(err as Error).message}`);
    }
    return { kind: 'workspace', name: key, list: '', raw, cls: null };
  }
  if (a.startsWith('[daemon]')) {
    const rest = trimSpace(a.slice('[daemon]'.length));
    if (rest === '') throw new Error('config: [daemon] names a table, not a key — say `[daemon] <key>` or the bare key name');
    const def = lookupConfigKey(rest);
    if (def === null || def.kind !== 'daemon') throw unknownConfigKey(rest);
    return { kind: 'daemon', name: rest, list: '', raw, cls: def.class };
  }
  if (a.startsWith('memory_policy.')) {
    const parts = a.split('.');
    if (parts.length !== 3 || parts[1] === '' || (parts[2] !== 'record' && parts[2] !== 'skip')) {
      throw new Error(`config: malformed memory_policy key ${diagnosticString(raw)} (want memory_policy.<default|project>.record|skip)`);
    }
    return { kind: 'policy', name: parts[1]!, list: parts[2]!, raw, cls: MemoryPolicyClass };
  }
  if (a.startsWith(StepTiersSection + '.')) {
    const tier = a.slice(StepTiersSection.length + 1);
    if (!stepTierName.test(tier)) {
      throw new Error(`config: malformed step_tiers key ${diagnosticString(raw)} (want step_tiers.<tier>, a tier name ^[a-z][a-z0-9-]{0,39}$)`);
    }
    return { kind: 'step_tiers', name: tier, list: '', raw, cls: StepTiersClass };
  }
  // the retired credential source stays addressable so `unset` can delete an old row and `set` can say why it refuses
  if (a === RetiredModelSourceKey) return { kind: 'model', name: a, list: '', raw, cls: ConfigLive };
  const def = lookupConfigKey(a);
  if (def !== null) return { kind: def.kind, name: a, list: '', raw, cls: def.class };
  throw unknownConfigKey(a);
}

function namesOfKind(kind: ConfigKeyKind): string[] {
  return configKeyDefs.filter((x) => x.kind === kind).map((x) => x.name);
}

/** The unknown-key refusal listing every known key family. */
export function unknownConfigKey(name: string): Error {
  return new Error(`config: unknown key ${diagnosticString(name)} — the known keys are the flat keys (${namesOfKind('flat').join(', ')}), the [daemon] keys (${namesOfKind('daemon').join(', ')}), memory_policy.<default|project>.record|skip, step_tiers.<tier> and whole [workspace."<path>"] sections`);
}

/** classOfKey: a key argument's class (workspace sections and memory_policy are next-claim). */
export function classOfKey(key: ConfigKey): ConfigClass {
  if (key.kind === 'workspace') return ConfigSectionClass;
  return key.cls!;
}

/** ConfigSchema: one key's machine-readable value schema (null = unknown key). */
export function configSchema(name: string): Record<string, unknown> | null {
  if (name.startsWith(StepTiersSection + '.')) return { kind: 'model-list' };
  switch (name) {
    case 'server':
    case 'user_id':
    case 'claude_bin':
      return { kind: 'string' };
    case 'api_key':
      return { kind: 'secret' };
    case 'daemon_socket':
    case 'harness_root':
    case 'operator_agent_dir':
    case 'python':
      return { kind: 'path' };
    case 'container_engine':
      return { kind: 'enum', values: ['docker', 'podman'] };
    case 'step_timeout':
      return { kind: 'duration', min_exclusive: 0 };
    case 'stall_window':
      return { kind: 'duration', nonzero: true, allow_negative: true };
    case 'max_concurrent_jobs':
    case 'max_concurrent_tasks':
    case 'max_concurrent_bars':
    case 'cell_max_concurrent_jobs':
      return { kind: 'int', min: 1 };
    case 'bar_load_threshold':
      return { kind: 'number', min_exclusive: 0 };
    case 'machine_id':
    case 'command_path':
      return { kind: 'string' };
    case 'heartbeat_every':
      return { kind: 'duration', min_exclusive: 0 };
    case 'agent_language':
      return { kind: 'enum', values: [LangEN, LangZhCN] };
    case 'transient_error_patterns':
    case 'model_error_patterns':
      return { kind: 'regex-list' };
    case 'slow_model_median_latency':
    case 'slow_model_p90_latency':
      return { kind: 'duration', min_exclusive: 0 };
  }
  return null;
}
