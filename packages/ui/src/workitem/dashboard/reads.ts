import type { DashboardLens, DashboardStatus } from '@polyforge/contract';
import { HostError, hostJson } from '@polyforge/ui/kit/browser';

export { readDashboard, usePolledRead } from '@polyforge/ui/kit/browser';

export const refreshMs = { overview: 10_000, running: 10_000, live: 10_000, active: 30_000, machines: 30_000, agents: 60_000, project: 120_000, progress: 30_000 } as const;

const query = (values: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();

export const dashboardPaths = {
  overview: (profile: string, lens: DashboardLens, project?: string) => `/api/dashboard?${query({ profile, project, lens })}`,
  active: (profile: string, status: DashboardStatus, lens: DashboardLens, { project, bundle, cursor }: { project?: string; bundle?: string; cursor?: string }) =>
    `/api/dashboard/active?${query({ profile, status, project, bundle, lens, cursor })}`,
  item: (profile: string, wi: string) => `/api/dashboard/item?${query({ profile, wi })}`,
  progress: (profile: string, wi: string) => `/api/dashboard/progress?${query({ profile, wi })}`,
  project: (profile: string, project: string) => `/api/dashboard/project?${query({ profile, project })}`,
  machines: (profile: string) => `/api/dashboard/machines?${query({ profile })}`,
  agents: (profile: string) => `/api/dashboard/agents?${query({ profile })}`,
  live: (profile: string, lens: DashboardLens, project?: string) => `/api/dashboard/live?${query({ profile, project, lens })}`,
};

export async function removeMachine(profile: string, machine: string) {
  try {
    await hostJson('/api/settings/users', { method: 'POST', body: { action: 'machine-remove', profile, machine } });
  } catch (error) {
    throw error instanceof HostError && typeof error.body.error === 'string' ? error.reworded(error.body.error) : error;
  }
}
