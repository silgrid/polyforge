import type { SocketRegistrar } from '@polyforge/contract/host';
import { ENVS_ROUTES, type EnvsRoutesDeps } from './routes.ts';

export * from './hostconfig.ts';
export * from './state.ts';
export * from './deploy.ts';
export { ENVS_ROUTES, type EnvsRoutesDeps } from './routes.ts';

export function registerEnvs(router: SocketRegistrar, deps: EnvsRoutesDeps): void {
  for (const r of ENVS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
