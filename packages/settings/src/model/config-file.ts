import { durationNanos } from '@polyforge/kernel';
import { candidateString, harnessFacts, hubNamePattern, projectNamePattern, readCandidate } from '@polyforge/contract';

export interface HostConfig {
  socket?: string;
  max_jobs?: number;
  max_tasks?: number;
  heavy_slots?: number;
  heavy_load_threshold?: number;
  default_models?: string[];
  step_timeout?: string;
  stall_window?: string;
  command_path?: string[];
  claude_bin?: string;
  agent_language?: 'zh' | 'en';
  harness_root?: string;
  operator_agent_dir?: string;
  transient_error_patterns?: string[];
  model_error_patterns?: string[];
  slow_model_median?: string;
  slow_model_p90?: string;
  container_engine?: 'docker' | 'podman';
}

export interface HubSection {
  server: string;
  user_id?: string;
  machine_id?: string;
  heartbeat_every?: string;
  max_jobs?: number;
}

export interface StepSettings {
  models?: string[];
  params?: Record<string, string>;
  by?: 'human';
  skip?: boolean;
}

export interface FilingRule {
  lane: string;
  goal: string;
  count: string[];
  min: number;
  every_minutes: number;
}

export interface ProjectSettings {
  hub: string;
  models?: string[];
  task?: { models: string[] };
  memory_policy?: { record?: string[]; skip?: string[] };
  butler?: { auto_start?: boolean; file?: FilingRule[] };
  step?: Record<string, StepSettings>;
}

export interface WorkspaceSection {
  name: string;
  disabled?: boolean;
  project?: Record<string, ProjectSettings>;
}

export interface ConfigDocument {
  host: HostConfig;
  hub: Record<string, HubSection>;
  workspace: Record<string, WorkspaceSection>;
}

export type Section = 'host' | { hub: string } | { workspace: string };
export type SectionValue<S extends Section> = S extends 'host' ? HostConfig :
  S extends { hub: string } ? HubSection | undefined : WorkspaceSection | undefined;
export type Patch<T> = { [K in keyof T]?: T[K] | null };
export type HubInput = HubSection & { api_key?: string };
export type RuntimeConfig = ConfigDocument & { hub: Record<string, HubInput> };
export type SectionPatch<S extends Section> = S extends 'host' ? Patch<HostConfig> :
  S extends { hub: string } ? Patch<HubInput> | null : Patch<WorkspaceSection> | null;
export interface Version { cas: string }
export type Snapshot<T> = Version & { value: T };

type Check = (value: unknown, key: string) => void;
type Schema<T> = { [K in keyof T]-?: Check };

function invalid(key: string, reason = 'Invalid config.toml', hint = ''): never {
  throw Object.assign(new Error(`${reason}: ${key}${hint}`), { key });
}

function requireValue(ok: boolean, key: string) {
  if (!ok) invalid(key);
}

function table(value: unknown, key: string): asserts value is Record<string, unknown> {
  requireValue(!!value && typeof value === 'object' && !Array.isArray(value), key);
}

function fields<T>(schema: Schema<T>, ...required: (keyof T & string)[]): Check {
  return (value, path) => {
    table(value, path);
    for (const key of required) requireValue(Object.hasOwn(value, key), `${path}.${key}`);
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema, key)) {
        invalid(`${path}.${key}`, 'Invalid config.toml', ` (allowed: ${Object.keys(schema).join(', ')})`);
      }
      schema[key as keyof T](v, `${path}.${key}`);
    }
  };
}

function named(valid: (key: string) => boolean, check: Check): Check {
  return (value, path) => {
    table(value, path);
    for (const [key, v] of Object.entries(value)) {
      requireValue(valid(key), `${path}.${key}`);
      check(v, `${path}.${key}`);
    }
  };
}

function list(check: Check, nonempty = false): Check {
  return (value, key) => {
    if (!Array.isArray(value) || (nonempty && !value.length)) invalid(key, 'Expected list');
    value.forEach((v, i) => check(v, `${key}[${i}]`));
  };
}

const text = (valid: (s: string) => boolean): Check => (v, k) => requireValue(typeof v === 'string' && valid(v), k);
const nonblank = (s: string) => s.trim().length > 0;
const string = text(nonblank);
const bool: Check = (v, k) => requireValue(typeof v === 'boolean', k);
const positive: Check = (v, k) => requireValue(typeof v === 'number' && v > 0 && Number.isFinite(v), k);
const count: Check = (v, k) => { positive(v, k); requireValue(Number.isSafeInteger(v), k); };
const path = text(s => /^(?:~)?\//.test(s) && !s.includes('\0'));
const models: Check = (v, key) => {
  const seen = new Set<string>();
  list(text(s => {
    const candidate = readCandidate(s);
    if (!candidate.ok) return false;
    const id = candidateString(candidate);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }))(v, key);
};
const taskModels: Check = (v, key) => {
  models(v, key);
  for (const raw of v as string[]) {
    const candidate = readCandidate(raw);
    if (candidate.ok && !harnessFacts[candidate.harness].uses.task) {
      invalid(key, 'Invalid config.toml', ` (${harnessFacts[candidate.harness].displayName} does not support task)`);
    }
  }
};
const duration = (s: string) => (durationNanos(s) ?? 0n) > 0n;
const policy: Check = (v, k) => {
  list(string)(v, k);
  if (Array.isArray(v)) requireValue(new Set(v).size === v.length, k);
};

const host = fields<HostConfig>({
  socket: path, max_jobs: count, max_tasks: count, heavy_slots: count, heavy_load_threshold: positive,
  default_models: models, step_timeout: text(duration), stall_window: text(s => (durationNanos(s) ?? 0n) !== 0n),
  command_path: list(text(s => s.startsWith('/') && !/[:\0]/.test(s)), true),
  claude_bin: text(s => nonblank(s) && !s.includes('\0')),
  agent_language: text(s => s === 'zh' || s === 'en'), harness_root: path, operator_agent_dir: path,
  transient_error_patterns: list(string), model_error_patterns: list(string), slow_model_median: text(duration),
  slow_model_p90: text(duration), container_engine: text(s => s === 'docker' || s === 'podman'),
});

const hub = fields<HubInput>({
  server: text(s => /^https?:\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::[1-9]\d*)?\/?$/i.test(s) && URL.canParse(s)),
  api_key: string, user_id: string, machine_id: string, heartbeat_every: text(duration), max_jobs: count,
}, 'server');

const stepFields = fields<StepSettings>({
  models, skip: bool, by: text(s => s === 'human'),
  params: named(s => /^[a-z][a-z0-9_]{0,63}$/.test(s),
    text(s => !/[\r\n]/.test(s) && new TextEncoder().encode(s).length <= 256)),
});
const step: Check = (v, key) => {
  table(v, key);
  stepFields(v, key);
  requireValue(Object.keys(v).length > 0 && !('skip' in v && 'by' in v), key);
  if (v.params) requireValue(Object.keys(v.params).length > 0, `${key}.params`);
};
const rule = fields<FilingRule>({
  lane: string, goal: string, count: list(string, true), min: count, every_minutes: count,
}, 'lane', 'goal', 'count', 'min', 'every_minutes');
const project = fields<ProjectSettings>({
  hub: string, models, task: fields({ models: taskModels }, 'models'),
  memory_policy: (v, k) => {
    table(v, k);
    fields({ record: policy, skip: policy })(v, k);
    requireValue('record' in v || 'skip' in v, k);
  },
  butler: fields({ auto_start: bool, file: list(rule) }),
  step: named(nonblank, step),
}, 'hub');
const workspace = fields<WorkspaceSection>({
  name: string, disabled: bool, project: named(name => projectNamePattern.test(name), project),
}, 'name');

const validPath = (p: string) => p.startsWith('/') && !/[\x00-\x1f\x7f]/.test(p) &&
  p.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
const document = fields<ConfigDocument>({
  host, hub: named(name => hubNamePattern.test(name), hub), workspace: named(validPath, workspace),
});

export function checkConfig(value: ConfigDocument): void {
  document(value, 'config');
  const mapped = new Map<string, string>();
  const paths = Object.keys(value.workspace);
  for (const path of paths) {
    requireValue(!paths.some(other => path.startsWith(`${other}/`)), `nested workspace ${path}`);
    for (const [name, settings] of Object.entries(value.workspace[path].project ?? {})) {
      requireValue(Object.hasOwn(value.hub, settings.hub), `unknown hub for ${name}`);
      const id = `${settings.hub}/${name}`;
      requireValue(!mapped.has(id), `duplicate mapping ${id} in ${mapped.get(id)} and ${path}`);
      mapped.set(id, path);
    }
  }
}
