// What the client state (kit/client-state.ts) keeps of the AIHub 大盘; the page's own words are in
// packages/ui/src/workitem/dashboard/model.ts.
import type { DashboardLens } from '@polyforge/contract';

export type DashboardTab = 'overview' | 'active' | 'pools' | 'projects' | 'models';
export const isDashboardTab = (value: unknown): value is DashboardTab =>
  value === 'overview' || value === 'active' || value === 'pools' || value === 'projects' || value === 'models';
export const isDashboardLens = (value: unknown): value is DashboardLens => value === 'ops' || value === 'mine';
