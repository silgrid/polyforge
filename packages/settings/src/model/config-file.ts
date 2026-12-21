import { durationNanos } from '@polyforge/kernel';
import {
  candidateList, fields, hubNamePattern, list, named, projectNamePattern, projectSettingsSchema, requireValue,
  type Check, type FilingRule, type ProjectSettings as ProjectSettingsValues, type StepSettings,
} from '@polyforge/contract';

export type { FilingRule, StepSettings };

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

export interface ProjectSettings extends ProjectSettingsValues {
  hub: string;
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

const text = (valid: (s: string) => boolean): Check => (v, k) => requireValue(typeof v === 'string' && valid(v), k);
const nonblank = (s: string) => s.trim().length > 0;
const string = text(nonblank);
const bool: Check = (v, k) => requireValue(typeof v === 'boolean', k);
const positive: Check = (v, k) => requireValue(typeof v === 'number' && v > 0 && Number.isFinite(v), k);
const count: Check = (v, k) => { positive(v, k); requireValue(Number.isSafeInteger(v), k); };
const path = text(s => /^(?:~)?\//.test(s) && !s.includes('\0'));
const models = candidateList();
const duration = (s: string) => (durationNanos(s) ?? 0n) > 0n;

const host = fields<HostConfig>({
  socket: path, max_jobs: count, max_tasks: count, heavy_slots: count, heavy_load_threshold: positive,
  default_models: models, step_timeout: text(duration), stall_window: text(s => (durationNanos(s) ?? 0n) !== 0n),
  command_path: list(text(s => s.startsWith('/') && !/[:\0]/.test(s)), true),
  claude_bin: text(s => nonblank(s) && !s.includes('\0')),
  agent_language: text(s => s === 'zh' || s === 'en'), harness_root: path, operator_agent_dir: path,
  transient_error_patterns: list(string), model_error_patterns: list(string), slow_model_median: text(duration),
  slow_model_p90: text(duration), container_engine: text(s => s === 'docker' || s === 'podman'),
}, []);

const hub = fields<HubInput>({
  server: text(s => /^https?:\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::[1-9]\d*)?\/?$/i.test(s) && URL.canParse(s)),
  api_key: string, user_id: string, machine_id: string, heartbeat_every: text(duration), max_jobs: count,
}, ['server']);

const project = fields<ProjectSettings>({ hub: string, ...projectSettingsSchema() }, ['hub']);
const workspace = fields<WorkspaceSection>({
  name: string, disabled: bool, project: named(name => projectNamePattern.test(name), project),
}, ['name']);

const validPath = (p: string) => p.startsWith('/') && !/[\x00-\x1f\x7f]/.test(p) &&
  p.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
const document = fields<ConfigDocument>({
  host, hub: named(name => hubNamePattern.test(name), hub), workspace: named(validPath, workspace),
}, []);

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
