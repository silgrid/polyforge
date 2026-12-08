// schedules — the Cell's schedule clock, its runs and the routes behind `pf ops schedules`.

import type { Router } from '../routes/index.ts';
import { SCHEDULE_ROUTES, type ScheduleRoutesDeps } from './routes.ts';

export * from './runner.ts';
export * from './runlog.ts';
export * from './scheduler.ts';
export * from './capabilities.ts';
export * from './landingbatches.ts';
export * from './followupsweep.ts';
export * from './parentwrap.ts';
export * from './rehearsal.ts';
export * from './stallwatch.ts';
export * from './modelwait.ts';
export * from './stalllocal.ts';
export { PullReady, ScheduleListT, ScheduleRowT, ScheduleRunAnswerT, SCHEDULE_ROUTES, rowOf, type ScheduleRow, type ScheduleRoutesDeps } from './routes.ts';

/** Attaches the four schedule rows (SCHEDULE_ROUTES). */
export function registerSchedules(router: Pick<Router, 'registerRoute'>, deps: ScheduleRoutesDeps): void {
  for (const r of SCHEDULE_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
