import { DefaultKey, PfError } from '@polyforge/kernel';
import { normalizeCandidate, type protocol } from '@polyforge/contract/host';
import type { ProjectSettings, StepSettings } from '@polyforge/settings';
import { bundlelessKey, type WorkspaceConfig } from '../config/wsyaml.ts';
import { paramValueProblem } from './param.ts';

type Project = Pick<ProjectSettings, 'models' | 'step'>;
type Overlay = { models?: string[]; models_by?: string; skip?: boolean; skip_by?: string; params?: Record<string, { value: string; by: string }> };
type Settings = Project & { overrides?: Record<string, Overlay>; base?: Record<string, StepSettings> };
type Step = { id: string; run: string; brief?: string };
const sessionStep = (step: Step) => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief);
type Run = {
  wi: string; status: string; step: string; session?: string; settings: Record<string, unknown>;
  lane: { header: { steps: readonly Step[]; params?: Record<string, string> } };
};

export function projectSettings(cfg: WorkspaceConfig | null, project: string): Project {
  const models = cfg?.models?.get(project);
  const step: Record<string, StepSettings> = {};
  for (const [id, chain] of models ?? []) if (!bundlelessKey(id)) step[id] = { models: chain };
  for (const [id, skip] of cfg?.skip?.get(project) ?? []) (step[id] ??= {}).skip = skip;
  for (const [id, by] of cfg?.by?.get(project) ?? []) if (by === 'human') (step[id] ??= {}).by = by;
  for (const [id, params] of cfg?.params?.get(project) ?? []) (step[id] ??= {}).params = Object.fromEntries(params);
  return { models: models?.get(DefaultKey), step };
}

export function freezeSettings(project: Partial<ProjectSettings>, defaultModels?: string[]): Project {
  const models = project.models ?? defaultModels;
  return structuredClone({ ...(models && { models }), ...(project.step && { step: project.step }) });
}

function terminal(run: Run) { return run.status === 'done' || run.status === 'fail'; }

function row(run: Run, step: Step): protocol.OverrideStepView {
  const { id } = step;
  const settings: Settings = run.settings;
  const overlay = settings.overrides?.[id];
  const effective = settings.step?.[id]?.models ?? settings.models;
  const session = sessionStep(step);
  const can = session && !terminal(run);
  return {
    id, skippable: step.run === 'session', can_override_models: can,
    ...(can ? { model_effect_scope: 'next_dispatch' } : { model_override_reason: session ? `Run is ${run.status}` : 'Tool step' }),
    ...(session && effective && { effective: [...effective], source: overlay?.models ? 'step override' : settings.step?.[id]?.models ? 'step' : 'project' }),
    ...(overlay?.models && { models: [...overlay.models], models_by: overlay.models_by }),
    ...(overlay?.skip && { skip: true, skip_by: overlay.skip_by }),
    ...(overlay?.params && { params: Object.keys(overlay.params).sort().map(name => ({ name, ...overlay.params![name]! })) }),
  };
}

export function overrideView(run: Run): protocol.OverrideView {
  return { work_item: run.wi, posture: run.status, steps: run.lane.header.steps.map(step => row(run, step)) };
}

export function paramsView(run: Run): protocol.ParamsView {
  const settings: Settings = run.settings;
  const defaults = run.lane.header.params ?? {};
  return { work_item: run.wi, posture: run.status, steps: run.lane.header.steps.map(({ id }) => ({ id,
    params: Object.keys(defaults).sort().map(name => {
      const step = settings.step?.[id]?.params?.[name];
      const source = settings.overrides?.[id]?.params?.[name] ? 'step override' : step === undefined ? 'lane' : 'step';
      return { name, value: step ?? defaults[name]!, source };
    }),
  })) };
}

function invalid(message: string): never { throw new PfError('DAEMON-400', message); }

// The guard calls this in the ticket turn. Only the first change needs to save the original step for later clears.
export function override(run: Run, request: protocol.OverrideWriteRequest): { settings: Settings; result: Omit<protocol.OverrideWriteResult, 'published'> } {
  const { step: id, operator: by = '', models, clear_models, skip, param, clear_param } = request;
  const spec = run.lane.header.steps.find(s => s.id === id);
  if (!spec) invalid(`The lane declares no step ${id}`);
  if (terminal(run)) throw new PfError('DAEMON-409', `Run is ${run.status}.`);
  if (Object.keys(request).some(key => !['step', 'operator', 'models', 'clear_models', 'skip', 'param', 'clear_param'].includes(key)) ||
      [models != null, clear_models === true, skip != null, param != null, !!clear_param].filter(Boolean).length !== 1) {
    invalid('Expected exactly one override action.');
  }
  if (skip != null && spec.run !== 'session') {
    throw new PfError('DAEMON-409', `Step ${id} is not skippable. Use pf answer to waive a failed gate if the lane allows it.`);
  }
  if ((models || clear_models) && !sessionStep(spec)) invalid('Expected a session step.');
  if (run.session && run.step === id && !models && !clear_models) throw new PfError('DAEMON-409', 'Step is running.');
  const settings: Settings = structuredClone(run.settings);
  const original = settings.base?.[id] ?? settings.step?.[id] ?? {};
  const overlay = settings.overrides?.[id] ?? {};
  const before = JSON.stringify(overlay);
  if (models != null) {
    if (!Array.isArray(models) || !models.length || models.some(m => typeof m !== 'string')) invalid('Expected a model chain.');
    try { overlay.models = models.map(normalizeCandidate); }
    catch (e) { invalid((e as Error).message); }
    if (new Set(overlay.models).size !== models.length) invalid('Duplicate model.');
    overlay.models_by = by;
  } else if (clear_models) {
    delete overlay.models;
    delete overlay.models_by;
  } else if (skip != null) {
    if (typeof skip !== 'boolean') invalid('Expected a boolean skip.');
    if (skip) { overlay.skip = true; overlay.skip_by = by; }
    else {
      if (original.skip) throw new PfError('DAEMON-409', 'Cannot unskip a project-level skip.');
      delete overlay.skip;
      delete overlay.skip_by;
    }
  } else {
    const name = param?.name ?? clear_param!;
    if (!Object.hasOwn(run.lane.header.params ?? {}, name)) invalid(`Undeclared parameter ${name}`);
    if (param) {
      if (typeof param.value !== 'string') invalid('Expected a string value.');
      const why = paramValueProblem(param.value);
      if (why) invalid(why);
      (overlay.params ??= {})[name] = { value: param.value, by };
    } else if (overlay.params) {
      delete overlay.params[name];
      if (!Object.keys(overlay.params).length) delete overlay.params;
    }
  }
  const changed = before !== JSON.stringify(overlay);
  if (changed) {
    (settings.base ??= {})[id] = original;
    (settings.overrides ??= {})[id] = overlay;
    const step = { ...original };
    if (overlay.models) step.models = overlay.models;
    if (overlay.skip) step.skip = true;
    if (overlay.params) {
      step.params = { ...original.params };
      for (const [key, entry] of Object.entries(overlay.params)) step.params[key] = entry.value;
    }
    (settings.step ??= {})[id] = step;
  }
  return { settings, result: { work_item: run.wi, posture: run.status, changed, step: row({ ...run, settings }, spec) } };
}
