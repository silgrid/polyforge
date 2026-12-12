// envs — declared environments deployed by this station: the host's values, the deploy runner, its records and the
// routes behind `pf ops envs`.

import type { Router } from '../../../../apps/station/src/routes/index.ts';
import { ENVS_ROUTES, type EnvsRoutesDeps } from './routes.ts';

export * from './hostconfig.ts';
export * from './state.ts';
export * from './deploy.ts';
export { ENVS_ROUTES, type EnvsRoutesDeps } from './routes.ts';

/** Attaches the environment rows (ENVS_ROUTES). */
export function registerEnvs(router: Pick<Router, 'registerRoute'>, deps: EnvsRoutesDeps): void {
  for (const r of ENVS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
