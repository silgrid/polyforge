import { diagnosticString } from '@polyforge/kernel';
import { DefaultKey } from '@polyforge/kernel';
import { TaskKey, type WorkspaceConfig } from '@polyforge/workspace';
import { normalizeCandidate, parseCandidate, trimSpace } from '@polyforge/contract/host';

export type Catalog = ReadonlyMap<string, readonly string[]> | null;

type Lists = ReadonlyMap<string, string[]> | null;

/** A list and the level it came from (list null and from "" when none applies). */
export interface Sourced {
  list: string[] | null;
  from: string;
}

/**
 * TaskModels: the one-shot task lane's effective candidate list of project —
 * `steps.<project>.task.models` when declared, else the default chain's
 * shared tail (the yaml project default, else the catalog's `default` row).
 * list is non-null exactly when a level governs (present-empty answers []);
 * from names the level ("" when none).
 */
export function taskModels(cfg: WorkspaceConfig | null, project: string, catalog: Catalog): Sourced {
  const pm = cfg?.models?.get(project) ?? null;
  const l = pm?.get(TaskKey);
  if (l !== undefined) return { list: l, from: `steps.${project}.${TaskKey}.models` };
  return projectDefault(pm, catalog, project);
}

/**
 * MissingTaskModelsError: the refusal naming every key a task spawn of
 * project needs one of (there is no hardcoded model).
 */
export function missingTaskModelsError(project: string): Error {
  return new Error(
    `task model candidates for project ${diagnosticString(project)} are not configured: set steps.${project}.${TaskKey}.models or fall back to steps.${project}.${DefaultKey}.models or the Host catalog's ${catalogSource(DefaultTierName)} (\`pf config set ${catalogSource(DefaultTierName)} '["<harness>:<model>"]' --host\`; there is no default model)`,
  );
}

/**
 * projectDefault: the default chain's shared tail — the yaml's
 * `steps.<project>.default.models` (present-empty governs), else the
 * catalog's `default` row (a copy), else nothing.
 */
function projectDefault(pm: Lists, catalog: Catalog, project: string): Sourced {
  const l = pm?.get(DefaultKey);
  if (l !== undefined) return { list: l, from: `steps.${project}.${DefaultKey}.models` };
  const row = catalog?.get(DefaultTierName);
  if (row !== undefined && row.length > 0) return { list: [...row], from: catalogSource(DefaultTierName) };
  return { list: null, from: '' };
}

/** DefaultTierName: the [step_tiers] row that holds the host default chain (the one row read). */
export const DefaultTierName = 'default';

/** catalogSource: the label of the host default chain, its config key `step_tiers.default`. */
function catalogSource(tier: string): string {
  return 'step_tiers.' + tier;
}

/** PlaceholderPrefix opens a placeholder model name (`<harness>:example-…`). */
export const PlaceholderPrefix = 'example-';

/** IsPlaceholder: whether a candidate names a placeholder model (an unparseable one does not). */
export function isPlaceholder(candidate: string): boolean {
  let model: string;
  try {
    model = parseCandidate(candidate).model;
  } catch {
    return false;
  }
  return model.startsWith(PlaceholderPrefix);
}
export function normalizeModels(list: readonly string[] | null): string[] {
  if (list === null || list.length === 0) throw new Error('models list is empty');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (trimSpace(m) === '') throw new Error('models list has an empty candidate');
    const c = normalizeCandidate(m);
    if (seen.has(c)) throw new Error(`models list repeats ${diagnosticString(c)}`);
    seen.add(c);
    out.push(c);
  }
  return out;
}
