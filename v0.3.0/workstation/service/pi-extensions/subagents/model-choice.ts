import type { SubagentProfile } from './profiles.ts';
import type { SubagentModel, SubagentSettings } from './settings.ts';

/**
 * Which model a child Pi runs on. In order:
 * 1. a custom type's `pi-model` (with its `pi-thinking`);
 * 2. a custom type's `model: parent` → the parent session's current model;
 * 3. a custom type's `model: tier:<id>` → the host's resolution of that tier (`settings.tiers`, PROTOCOL.md §9.3/§10);
 * 4. otherwise (`inherit`, built-ins) the owner's 子代理模型 setting (`settings.model`), else the parent's model.
 * A chosen model Pi's model registry does not list (removed since the host resolved it), or a tier with no usable Pi
 * model, falls back to the parent's model, and `note` says so: the result tells the model, the run does not fail.
 * A type's `pi-thinking` applies whichever model runs.
 */

export interface ModelPick {
  /** Absent: the parent's current model (and thinking level, unless `thinking` is set). */
  model?: SubagentModel;
  /** The thinking level when the parent's model runs (a type's `pi-thinking`). */
  thinking?: string;
  /** Why the chosen model is not used, for the result. */
  note?: string;
}

export interface ModelRegistryLike {
  find?(provider: string, modelId: string): unknown;
  getAll?(): readonly { id?: unknown }[];
}

/** Whether Pi knows `model` (`provider/id` or a bare id); true when the registry cannot be asked. */
export function registryHas(registry: ModelRegistryLike | undefined, model: string): boolean {
  try {
    const slash = model.indexOf('/');
    if (slash > 0 && typeof registry?.find === 'function') return registry.find(model.slice(0, slash), model.slice(slash + 1)) !== undefined;
    if (slash <= 0 && typeof registry?.getAll === 'function') return registry.getAll().some(entry => entry?.id === model);
  } catch {
    // An API this Pi does not have: the child reports a missing model itself (runtime.ts relaunches on the parent's).
  }
  return true;
}

export function pickModel(profile: SubagentProfile, settings: Pick<SubagentSettings, 'model' | 'tiers'>,
  registry: ModelRegistryLike | undefined, parent: string | undefined): ModelPick {
  const thinking = profile.piThinking;
  const withThinking = (model: SubagentModel): SubagentModel => thinking ? { ...model, thinking } : model;
  const fallback = (what: string, why: string): ModelPick => ({
    ...(thinking ? { thinking } : {}),
    note: `The subagent model ${what} ${why}; this agent runs on the parent session's model${parent ? ` (${parent})` : ''} instead.`,
  });
  let chosen: SubagentModel | undefined;
  let what = '';
  if (profile.piModel) {
    chosen = { model: profile.piModel };
    what = `${profile.piModel} (pi-model of type ${profile.name})`;
  } else if (profile.model === 'parent') {
    return thinking ? { thinking } : {};
  } else if (profile.model?.startsWith('tier:')) {
    const tier = profile.model.slice(5);
    const resolved = settings.tiers[tier];
    if (!resolved) {
      return fallback(`of type ${profile.name} (tier ${tier})`, resolved === null ? 'is not available: the tier has no Pi model Pi lists'
        : 'is not resolved yet: the host has not published that tier (open 设置 → Harness → 子代理 once)');
    }
    chosen = resolved;
    what = `${resolved.model} (tier ${tier}, type ${profile.name})`;
  } else if (settings.model) {
    chosen = settings.model;
    what = `${settings.model.model}${settings.model.tier ? ` (tier ${settings.model.tier})` : ''}`;
  }
  if (!chosen) return thinking ? { thinking } : {};
  if (!registryHas(registry, chosen.model)) return fallback(what, 'is not available in Pi (it was removed)');
  return { model: withThinking(chosen) };
}

/** Pi's startup error for a model it cannot resolve (Pi 1.4.0 and 1.7.0: `Error: Model "<m>" not found. …`, exit 1). */
export const MISSING_MODEL = /Model "[^"\n]*" not found\b(?! for provider)/;
