// Only the station holds the AIHub key. No route returns it.

import type { Route, Router } from '../../../../apps/station/src/routes/index.ts';
import type { SessionWriterStamp } from './proxy.ts';
import type { HubRegistry } from './registry.ts';
import { addProfileRoute, configCheckRoute, configReloadRoute, prepareServerRoute, profilesRoute, proxyRoute, verifyKeyRoute } from './routes.ts';

export * from './files.ts';
export * from './core.ts';
export * from './lock.ts';
export * from './drain.ts';
export * from './capabilities.ts';
export * from './heartbeat.ts';
export * from './machineface.ts';
export * from './identity.ts';
export * from './reload.ts';
export * from './registry.ts';
export * from './lifecycle.ts';
export * from './profiles.ts';
export * from './proxy.ts';
export * from './routes.ts';

/** registerHubs' dependencies. */
export interface HubsDeps {
  /** the Host's Cell registry (also the Router's HubResolver) */
  registry: HubRegistry;
  /**
   * the session-writer stamp of a proxied session memory create: undefined = E1's (sessionWriterStamp, the
   * production wiring); null = none (a test's unstamped relay)
   */
  stampSessionWriter?: SessionWriterStamp | null;
}

/** The Cell face's rows: six Host rows and one Cell row. */
export const HUBS_ROUTES: readonly Route<HubsDeps>[] = Object.freeze([
  { scope: 'host', method: 'GET', path: '/profiles', handler: profilesRoute },
  { scope: 'host', method: 'POST', path: '/profiles', handler: addProfileRoute },
  { scope: 'host', method: 'POST', path: '/profiles/{profile}/verify-key', handler: verifyKeyRoute },
  { scope: 'host', method: 'POST', path: '/profiles/{profile}/prepare-server', handler: prepareServerRoute },
  { scope: 'host', method: 'POST', path: '/config/reload', handler: configReloadRoute },
  { scope: 'host', method: '', path: '/aihub/{path...}', handler: proxyRoute },
  { scope: 'cell', method: 'POST', path: '/config/check', handler: configCheckRoute },
]);

/** Attaches the Cell face's rows (HUBS_ROUTES). */
export function registerHubs(router: Pick<Router, 'registerRoute'>, deps: HubsDeps): void {
  for (const r of HUBS_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(deps));
}
