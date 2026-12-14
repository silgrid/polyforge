// The AIHub 大盘's saved client state (kit/client-state.ts): which sub-page the owner picked last. The page's own
// words — its tabs' labels, the lens hints, the numbers' texts — moved with it to ui/workitem/dashboard/model.ts.
import type { DashboardLens } from '@polyforge/contract';

/** The AIHub 大盘's sub-pages, as the client state names them. */
export type DashboardTab = 'overview' | 'active' | 'pools' | 'projects' | 'models';
export const isDashboardTab = (value: unknown): value is DashboardTab =>
  value === 'overview' || value === 'active' || value === 'pools' || value === 'projects' || value === 'models';
export const isDashboardLens = (value: unknown): value is DashboardLens => value === 'ops' || value === 'mine';
