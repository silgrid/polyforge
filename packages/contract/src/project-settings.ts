// The closed shape of a project's settings and the config-file validation combinators both the host config and
// AIHub project settings use. AIHub stores the object opaquely; every key and candidate rule is checked here.
import { candidateString, harnessFacts, readCandidate } from './candidate.ts';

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
  models?: string[];
  task?: { models: string[] };
  memory_policy?: { record?: string[]; skip?: string[] };
  butler?: { auto_start?: boolean; file?: FilingRule[] };
  step?: Record<string, StepSettings>;
}

export type Check = (value: unknown, key: string) => void;
export type Schema<T> = { [K in keyof T]-?: Check };

export function invalid(key: string, reason = 'Invalid config.toml', hint = ''): never {
  throw Object.assign(new Error(`${reason}: ${key}${hint}`), { key });
}

export function requireValue(ok: boolean, key: string, reason = 'Invalid config.toml'): void {
  if (!ok) invalid(key, reason);
}

function table(value: unknown, key: string, reason: string): asserts value is Record<string, unknown> {
  requireValue(!!value && typeof value === 'object' && !Array.isArray(value), key, reason);
}

export function fields<T>(schema: Schema<T>, required: readonly (keyof T & string)[] = [], reason = 'Invalid config.toml'): Check {
  return (value, path) => {
    table(value, path, reason);
    for (const key of required) requireValue(Object.hasOwn(value, key), `${path}.${key}`, reason);
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema, key)) {
        invalid(`${path}.${key}`, reason, ` (allowed: ${Object.keys(schema).join(', ')})`);
      }
      schema[key as keyof T](v, `${path}.${key}`);
    }
  };
}

export function named(valid: (key: string) => boolean, check: Check, reason = 'Invalid config.toml'): Check {
  return (value, path) => {
    table(value, path, reason);
    for (const [key, v] of Object.entries(value)) {
      requireValue(valid(key), `${path}.${key}`, reason);
      check(v, `${path}.${key}`);
    }
  };
}

export function list(check: Check, nonempty = false, reason = 'Expected list'): Check {
  return (value, key) => {
    if (!Array.isArray(value) || (nonempty && !value.length)) invalid(key, reason);
    value.forEach((v, i) => check(v, `${key}[${i}]`));
  };
}

/** A list of unique canonical model candidates in `reason`'s wording. */
export function candidateList(reason = 'Invalid config.toml'): Check {
  return (value, key) => {
    const seen = new Set<string>();
    list((raw, path) => {
      requireValue(typeof raw === 'string' && (() => {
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

export function projectSettingsSchema(reason = 'Invalid config.toml'): Schema<ProjectSettings> {
  const text = (valid: (s: string) => boolean): Check => (v, k) => requireValue(typeof v === 'string' && valid(v), k, reason);
  const nonblank = (s: string) => s.trim().length > 0;
  const string = text(nonblank);
  const bool: Check = (v, k) => requireValue(typeof v === 'boolean', k, reason);
  const positive: Check = (v, k) => requireValue(typeof v === 'number' && v > 0 && Number.isFinite(v), k, reason);
  const count: Check = (v, k) => { positive(v, k); requireValue(Number.isSafeInteger(v), k, reason); };
  const models = candidateList(reason);
  const taskModels: Check = (v, key) => {
    models(v, key);
    for (const raw of v as string[]) {
      const candidate = readCandidate(raw);
      if (candidate.ok && !harnessFacts[candidate.harness].uses.task) {
        invalid(key, reason, ` (${harnessFacts[candidate.harness].displayName} does not support task)`);
      }
    }
  };
  const policy: Check = (v, k) => {
    list(string)(v, k);
    if (Array.isArray(v)) requireValue(new Set(v).size === v.length, k, reason);
  };
  const stepFields = fields<StepSettings>({
    models, skip: bool, by: text(s => s === 'human'),
    params: named(s => /^[a-z][a-z0-9_]{0,63}$/.test(s),
      text(s => !/[\r\n]/.test(s) && new TextEncoder().encode(s).length <= 256), reason),
  }, [], reason);
  const step: Check = (v, key) => {
    table(v, key, reason);
    stepFields(v, key);
    requireValue(Object.keys(v).length > 0 && !('skip' in v && 'by' in v), key, reason);
    if (v.params) requireValue(Object.keys(v.params).length > 0, `${key}.params`, reason);
  };
  const rule = fields<FilingRule>({
    lane: string, goal: string, count: list(string, true), min: count, every_minutes: count,
  }, ['lane', 'goal', 'count', 'min', 'every_minutes'], reason);
  return {
    models,
    task: fields<{ models: unknown }>({ models: taskModels }, ['models'], reason),
    memory_policy: (v, k) => {
      table(v, k, reason);
      fields({ record: policy, skip: policy }, [], reason)(v, k);
      requireValue('record' in v || 'skip' in v, k, reason);
    },
    butler: fields({ auto_start: bool, file: list(rule) }, [], reason),
    step: named(nonblank, step, reason),
  };
}

const parse = fields<ProjectSettings>(projectSettingsSchema('Invalid project settings'), [], 'Invalid project settings');

/** Validates one AIHub project's settings object (without its hub binding) and returns it unchanged. */
export function parseProjectSettings(value: unknown, key = 'settings'): ProjectSettings {
  parse(value, key);
  return value as ProjectSettings;
}
