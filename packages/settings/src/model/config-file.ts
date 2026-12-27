import { durationNanos } from '@polyforge/kernel';
import {
  configCandidateList, configChecks, configFields, configInvalid, configList, configNamed, configRequireValue, hubNamePattern,
  projectNamePattern, type ConfigCheck, type FilingRule, type ProjectSettings, type StepSettings,
} from '@polyforge/contract';

export type { FilingRule, ProjectSettings, StepSettings };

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

export interface ProjectBinding {
  hub: string;
}

export interface WorkspaceSection {
  name: string;
  disabled?: boolean;
  project?: Record<string, ProjectBinding>;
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

const { text, nonblank, string, bool, positive, count } = configChecks();
const path = text(s => /^(?:~)?\//.test(s) && !s.includes('\0'));
const models = configCandidateList();
const duration = (s: string) => (durationNanos(s) ?? 0n) > 0n;

const host = configFields<HostConfig>({
  socket: path, max_jobs: count, max_tasks: count, heavy_slots: count, heavy_load_threshold: positive,
  default_models: models, step_timeout: text(duration), stall_window: text(s => (durationNanos(s) ?? 0n) !== 0n),
  command_path: configList(text(s => s.startsWith('/') && !/[:\0]/.test(s)), true),
  claude_bin: text(s => nonblank(s) && !s.includes('\0')),
  agent_language: text(s => s === 'zh' || s === 'en'), harness_root: path, operator_agent_dir: path,
  transient_error_patterns: configList(string), model_error_patterns: configList(string), slow_model_median: text(duration),
  slow_model_p90: text(duration), container_engine: text(s => s === 'docker' || s === 'podman'),
}, []);

const hub = configFields<HubInput>({
  server: text(s => /^https?:\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::[1-9]\d*)?\/?$/i.test(s) && URL.canParse(s)),
  api_key: string, user_id: string, machine_id: string, heartbeat_every: text(duration), max_jobs: count,
}, ['server']);

const project: ConfigCheck = (value, key) => {
  configRequireValue(!!value && typeof value === 'object' && !Array.isArray(value), key);
  const record = value as Record<string, unknown>;
  for (const [name, item] of Object.entries(record)) {
    if (name !== 'hub') configInvalid(`${key}.${name}`, 'Invalid config.toml', ' (项目设置已迁到「设置 › AIHub › 项目」，存在 projects/<AIHub>/<项目>.json)');
    string(item, `${key}.${name}`);
  }
  configRequireValue(Object.hasOwn(record, 'hub'), `${key}.hub`);
};
const workspace = configFields<WorkspaceSection>({
  name: string, disabled: bool, project: configNamed(name => projectNamePattern.test(name), project),
}, ['name']);

const validPath = (p: string) => p.startsWith('/') && !/[\x00-\x1f\x7f]/.test(p) &&
  p.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
const document = configFields<ConfigDocument>({
  host, hub: configNamed(name => hubNamePattern.test(name), hub), workspace: configNamed(validPath, workspace),
}, []);

export function checkConfig(value: ConfigDocument): void {
  document(value, 'config');
  const mapped = new Map<string, string>();
  const paths = Object.keys(value.workspace);
  for (const path of paths) {
    configRequireValue(!paths.some(other => path.startsWith(`${other}/`)), `nested workspace ${path}`);
    for (const [name, settings] of Object.entries(value.workspace[path].project ?? {})) {
      configRequireValue(Object.hasOwn(value.hub, settings.hub), `unknown hub for ${name}`);
      const id = `${settings.hub}/${name}`;
      configRequireValue(!mapped.has(id), `duplicate mapping ${id} in ${mapped.get(id)} and ${path}`);
      mapped.set(id, path);
    }
  }
}
