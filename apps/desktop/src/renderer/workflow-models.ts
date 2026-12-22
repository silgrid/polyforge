// The workflow page's model view reads host defaults from the host config and project models/step chains
// from the AIHub project settings record ({settings, settings_rev}).
import type { WorkflowModels } from '@polyforge/ui';

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;

/** The hub profile a workspace binds a project to in the host settings read. */
export function projectHub(config: Record<string, unknown>, workspace: string, project: string): string | undefined {
  if (!project) return undefined;
  const hub = (config.workspace as Record<string, { value?: { project?: Record<string, { hub?: unknown }> } }> | undefined)
    ?.[workspace]?.value?.project?.[project]?.hub;
  return typeof hub === 'string' && hub ? hub : undefined;
}

export function configModels(config: Record<string, unknown>, settings: unknown, workspace: string, project: string, lane?: string): WorkflowModels {
  const host = strings((config.host as { value?: { default_models?: unknown } } | undefined)?.value?.default_models) ?? [];
  const value = (settings as { settings?: unknown } | undefined)?.settings;
  const proj = project && value && typeof value === 'object' && !Array.isArray(value)
    ? value as { models?: unknown; workflows?: Record<string, { step?: Record<string, { models?: unknown }> }> } : undefined;
  const projectModels = strings(proj?.models); const steps: Record<string, string[]> = {};
  for (const [id, row] of Object.entries((lane && proj?.workflows?.[lane]?.step) || {})) {
    const chain = strings(row?.models); if (chain?.length) steps[id] = chain;
  }
  return { host, ...(projectModels ? { project: projectModels } : {}), ...(Object.keys(steps).length ? { steps } : {}) };
}
