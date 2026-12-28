import type { SubagentProfile } from './profiles.ts';
import type { SubagentModel, SubagentSettings } from './settings.ts';

/**
 * Which model a child Pi runs on, in order: a custom type's `pi-model`; its `model: parent` (the parent session's current
 * model); its `model: default` (`settings.default`, resolved by the host); otherwise the owner's 子代理模型 setting, else the
 * parent's model. A chosen model Pi's registry does not list falls back to the parent's and `note` says so: the run does
 * not fail. A type's `pi-thinking` applies whichever model runs.
 */

export interface ModelPick {
  /** Absent: the parent's current model. */
  model?: SubagentModel;
  /** Only for the parent's model: a type's `pi-thinking`. */
  thinking?: string;
  /** Why the chosen model is not used. */
  note?: string;
}

export interface ModelRegistryLike {
  find?(provider: string, modelId: string): unknown;
  getAll?(): readonly { id?: unknown }[];
}

/** True when the registry cannot be asked. */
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

export function pickModel(profile: SubagentProfile, settings: Pick<SubagentSettings, 'model' | 'default'>,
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
  } else if (profile.model === 'default') {
    const resolved = settings.default;
    if (!resolved) {
      return fallback(`of type ${profile.name} (the host default chain)`, resolved === null ? 'is not available: the chain has no Pi model Pi lists'
        : 'is not resolved yet: the host has not published its default chain (open 设置 → Harness → 子代理 once)');
    }
    chosen = resolved;
    what = `${resolved.model} (the host default chain, type ${profile.name})`;
  } else if (settings.model) {
    chosen = settings.model;
    what = `${settings.model.model} (the host default chain)`;
  }
  if (!chosen) return thinking ? { thinking } : {};
  if (!registryHas(registry, chosen.model)) return fallback(what, 'is not available in Pi (it was removed)');
  return { model: withThinking(chosen) };
}

/** Pi 1.4.0 and 1.7.0 exit 1 at startup with it. */
export const MISSING_MODEL = /Model "[^"\n]*" not found\b(?! for provider)/;
