// The closed shape of a project's settings and the config-file validation combinators both the host config and
// AIHub project settings use. AIHub stores the object opaquely; every key and candidate rule is checked here.
import { candidateString, readCandidate } from './candidate.ts';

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

export interface WorkflowSettings {
  step?: Record<string, StepSettings>;
}

export interface ProjectSettings {
  memory_policy?: { record?: string[]; skip?: string[] };
  butler?: { auto_run?: boolean; file?: FilingRule[]; ticket?: { models: string[] } };
  default_workflow?: string;
  workflows?: Record<string, WorkflowSettings>;
}

export type ConfigCheck = (value: unknown, key: string) => void;
export type ConfigSchema<T> = { [K in keyof T]-?: ConfigCheck };

export function configInvalid(key: string, reason = 'Invalid config.toml', hint = ''): never {
  throw Object.assign(new Error(`${reason}: ${key}${hint}`), { key });
}

/** Where the entry a check refused stands, for settingsProblems; kept off the error, since the table may hold a secret. */
const places = new WeakMap<object, { table: object; name: string; unknown: boolean }>();

function checkEntry(table: object, name: string, unknown: boolean, check: () => void): void {
  try { check(); }
  catch (error) {
    if (!places.has(error as Error)) places.set(error as Error, { table, name, unknown });
    throw error;
  }
}

export function configRequireValue(ok: boolean, key: string, reason = 'Invalid config.toml'): void {
  if (!ok) configInvalid(key, reason);
}

function table(value: unknown, key: string, reason: string): asserts value is Record<string, unknown> {
  configRequireValue(!!value && typeof value === 'object' && !Array.isArray(value), key, reason);
}

export function configFields<T>(schema: ConfigSchema<T>, required: readonly (keyof T & string)[] = [], reason = 'Invalid config.toml'): ConfigCheck {
  return (value, path) => {
    table(value, path, reason);
    for (const [key, v] of Object.entries(value)) {
      const known = Object.hasOwn(schema, key);
      checkEntry(value, key, !known, () => {
        if (!known) configInvalid(`${path}.${key}`, reason, ` (allowed: ${Object.keys(schema).join(', ')})`);
        schema[key as keyof T](v, `${path}.${key}`);
      });
    }
    for (const key of required) configRequireValue(Object.hasOwn(value, key), `${path}.${key}`, reason);
  };
}

export function configNamed(valid: (key: string) => boolean, check: ConfigCheck, reason = 'Invalid config.toml'): ConfigCheck {
  return (value, path) => {
    table(value, path, reason);
    for (const [key, v] of Object.entries(value)) {
      checkEntry(value, key, false, () => {
        check(v, `${path}.${key}`);
        configRequireValue(valid(key), `${path}.${key}`, reason);
      });
    }
  };
}

export function configList(check: ConfigCheck, nonempty = false, reason = 'Expected list'): ConfigCheck {
  return (value, key) => {
    if (!Array.isArray(value) || (nonempty && !value.length)) configInvalid(key, reason);
    value.forEach((v, i) => checkEntry(value, String(i), false, () => check(v, `${key}[${i}]`)));
  };
}

export interface ConfigChecks {
  text(valid: (s: string) => boolean): ConfigCheck;
  nonblank(s: string): boolean;
  string: ConfigCheck;
  bool: ConfigCheck;
  positive: ConfigCheck;
  count: ConfigCheck;
}

/** The primitive value checks, with every refusal phrased in `reason`'s wording. */
export function configChecks(reason = 'Invalid config.toml'): ConfigChecks {
  const text = (valid: (s: string) => boolean): ConfigCheck => (v, k) => configRequireValue(typeof v === 'string' && valid(v), k, reason);
  const nonblank = (s: string) => s.trim().length > 0;
  const string = text(nonblank);
  const bool: ConfigCheck = (v, k) => configRequireValue(typeof v === 'boolean', k, reason);
  const positive: ConfigCheck = (v, k) => configRequireValue(typeof v === 'number' && v > 0 && Number.isFinite(v), k, reason);
  const count: ConfigCheck = (v, k) => { positive(v, k); configRequireValue(Number.isSafeInteger(v), k, reason); };
  return { text, nonblank, string, bool, positive, count };
}

/** A list of unique canonical model candidates in `reason`'s wording. */
export function configCandidateList(reason = 'Invalid config.toml'): ConfigCheck {
  return (value, key) => {
    const seen = new Set<string>();
    configList((raw, path) => {
      configRequireValue(typeof raw === 'string' && (() => {
        const candidate = readCandidate(raw);
        if (!candidate.ok) return false;
        const id = candidateString(candidate);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })(), path, reason);
    })(value, key);
  };
}

export function projectSettingsSchema(reason = 'Invalid config.toml'): ConfigSchema<ProjectSettings> {
  const { text, nonblank, string, bool, count } = configChecks(reason);
  const models = configCandidateList(reason);
  const policy: ConfigCheck = (v, k) => {
    configList(string)(v, k);
    if (Array.isArray(v)) configRequireValue(new Set(v).size === v.length, k, reason);
  };
  const stepFields = configFields<StepSettings>({
    models, skip: bool, by: text(s => s === 'human'),
    params: configNamed(s => /^[a-z][a-z0-9_]{0,63}$/.test(s),
      text(s => !/[\r\n]/.test(s) && new TextEncoder().encode(s).length <= 256), reason),
  }, [], reason);
  const step: ConfigCheck = (v, key) => {
    table(v, key, reason);
    stepFields(v, key);
    configRequireValue(Object.keys(v).length > 0 && !('skip' in v && 'by' in v), key, reason);
    if (v.params) configRequireValue(Object.keys(v.params).length > 0, `${key}.params`, reason);
  };
  const steps: ConfigCheck = configNamed(nonblank, step, reason);
  const workflow: ConfigCheck = configFields<{ step?: unknown }>({ step: steps }, [], reason);
  const rule = configFields<FilingRule>({
    lane: string, goal: string, count: configList(string, true), min: count, every_minutes: count,
  }, ['lane', 'goal', 'count', 'min', 'every_minutes'], reason);
  return {
    memory_policy: (v, k) => {
      table(v, k, reason);
      configFields({ record: policy, skip: policy }, [], reason)(v, k);
      configRequireValue('record' in v || 'skip' in v, k, reason);
    },
    butler: configFields({
      auto_run: bool,
      file: configList(rule),
      ticket: configFields<{ models: unknown }>({ models }, ['models'], reason),
    }, [], reason),
    default_workflow: string,
    workflows: configNamed(nonblank, workflow, reason),
  };
}

/** The workflow a project binds for tickets that name none. */
export const DEFAULT_WORKFLOW = 'develop';

export function defaultWorkflow(settings?: Pick<ProjectSettings, 'default_workflow'> | null): string {
  return settings?.default_workflow ?? DEFAULT_WORKFLOW;
}

const parse = configFields<ProjectSettings>(projectSettingsSchema('Invalid project settings'), [], 'Invalid project settings');

/** Validates one AIHub project's settings object (without its hub binding). */
export function parseProjectSettings(value: unknown, key = 'settings'): ProjectSettings {
  parse(value, key);
  return value as ProjectSettings;
}

/** What keeps stored settings from being read: every unknown key found, and the first known key without a valid value. */
export interface SettingsProblems { unknown: string[]; invalid?: string }

/**
 * Names what the strict parse refuses: each refused entry leaves a copy, which is parsed again. `rest` is the settings
 * without the unknown keys, everything else as it was; a step or memory policy that held nothing else goes with them,
 * for it may not be empty. No `rest` beside an `invalid`.
 */
export function settingsProblems(value: unknown): SettingsProblems & { rest?: ProjectSettings } {
  const copy = structuredClone(value);
  const unknown: string[] = [];
  const emptied = new Set<string>();
  let invalid: string | undefined;
  for (;;) {
    try {
      const rest = parseProjectSettings(copy);
      return { unknown, ...(invalid === undefined ? { rest } : { invalid }) };
    } catch (error) {
      const { key } = error as { key: string };
      const place = places.get(error as Error);
      const name = key.replace(/^settings\./, '');
      if (place?.unknown) unknown.push(name);
      else if (!emptied.has(key)) invalid ??= name;
      if (!place) return { unknown, invalid };
      Reflect.deleteProperty(place.table, place.name);
      if (place.unknown && !Object.keys(place.table).length) emptied.add(key.slice(0, -place.name.length - 1));
    }
  }
}
