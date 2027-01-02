import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

export type ProjectsHub = { profile: string; server?: string } & Record<string, unknown>;

export const settingsCells = (cells: { profile: string; server?: string }[] = [{ profile: 'default', server: 'https://hub.example.test' }],
  harnessCatalogs?: Record<string, unknown>) => ({
  cells: cells.map(({ profile, server }) => ({ id: profile, name: profile, state: 'serving', server: server ?? `https://${profile}.example.test/`,
    limit: 0, effectiveLimit: 8, workspaces: [] })), canAddCells: true, canWriteCells: true,
  harnessCatalogs: harnessCatalogs ?? {
    pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture' },
      { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', providerName: 'gateway-fixture' }],
    antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', provider: 'antigravity', providerName: 'Antigravity' }],
  } });

export async function resetProjects(page: Page, projects?: { cells?: ProjectsHub[] } & Record<string, unknown>, extra?: Record<string, unknown>) {
  const { harnessCatalogs, tiers, ...rest } = extra ?? {};
  const settings = { ...settingsCells(projects?.cells, harnessCatalogs as Record<string, unknown> | undefined),
    ...(tiers ? { tiers } : {}) };
  expect((await page.request.post('/__fixture/reset', { data: { ...rest,
    ...(projects ? { projects } : {}), settings } })).ok()).toBe(true);
}

export const boundWork = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
  candidates: { default: [{ name: 'polyforge' }, { name: 'sandbox' }] } };

export const settingsPuts = (page: Page, project = 'polyforge') => {
  const puts: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === `/api/projects/default/${project}/settings`) puts.push(request.postDataJSON());
  });
  return puts;
};

export const seedProject = (page: Page, settings: Record<string, unknown>, settingsRev = 2, maxRunning = 4, project = 'polyforge') =>
  page.request.post('/__fixture/projects', { data: { profile: 'default', project, settings, settings_rev: settingsRev, max_running: maxRunning } });

export const workflowLane = (name: string, source: 'factory' | 'workspace',
  steps: { id: string; run: string; brief?: string; access?: { network?: string; files?: string; deny?: string[] } }[],
  params?: Record<string, string>, files?: Record<string, string>) => ({
  name, source, version: source === 'factory' ? 1 : 0, builtin: source === 'factory',
  versionLabel: '1', hash: `sha256:${'a'.repeat(64)}`,
  header: { format: 1, lane: name, summary: `${name} 流程`, steps, ...(params ? { params } : {}) },
  ...(files ? { files: { 'LANE.md': `---\n${JSON.stringify({ format: 1, lane: name, summary: `${name} 流程`, steps, ...(params ? { params } : {}) })}\n---\n正文\n`, ...files } } : {}),
});
