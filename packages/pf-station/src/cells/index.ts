// @polyforge/pf-station/cells — the station's Cell face (polyforge#286 dev.29 E5): the Host's Cell registry (E0's
// CellResolver), the Cell lifecycle (add, repair, reload, key verification), the config reload and its drain-before-
// switch rule, the /aihub data-plane proxy, and each Cell's machine identity (daemon id, machine key, identity domain,
// heartbeat, machine-face state). Go: internal/polyforge/daemon/{lifecycle,profiles,reload,drain,proxy,exclusive,
// heartbeat,machineface,machinekey,identity}.go, cells.go's registry part, routes.go configReload/configCheck, and the
// identity half of main.go cellConfig.
//
// The routes (registerCells) are the user face only; see routes.ts for each row's reach. The AIHub key lives in the
// Cell's hub client inside the station process; no route returns it.

import type { Router } from '../routes/index.ts';
import type { SessionWriterStamp } from './proxy.ts';
import type { CellRegistry } from './registry.ts';
import {
  addProfileRoute,
  cellConfigReloadRoute,
  configCheckRoute,
  hostConfigReloadRoute,
  profilesRoute,
  proxyRoute,
  verifyKeyRoute,
} from './routes.ts';

export * from './files.ts';
export * from './core.ts';
export * from './lock.ts';
export * from './drain.ts';
export * from './heartbeat.ts';
export * from './machineface.ts';
export * from './identity.ts';
export * from './reload.ts';
export * from './registry.ts';
export * from './lifecycle.ts';
export * from './profiles.ts';
export * from './proxy.ts';
export * from './routes.ts';

/** registerCells' dependencies. */
export interface CellsDeps {
  /** the Host's Cell registry (also the Router's CellResolver) */
  registry: CellRegistry;
  /**
   * the session-writer stamp of a proxied session memory create: undefined = E1's (sessionWriterStamp, the
   * production wiring); null = none (a test's unstamped relay)
   */
  stampSessionWriter?: SessionWriterStamp | null;
}

/** The Cell face's rows (uds-routes.json): five Host rows and two Cell rows. */
export const CELLS_ROUTES = Object.freeze([
  { scope: 'host', method: 'GET', path: '/profiles' },
  { scope: 'host', method: 'POST', path: '/profiles' },
  { scope: 'host', method: 'POST', path: '/profiles/{profile}/verify-key' },
  { scope: 'host', method: 'POST', path: '/config/reload' },
  { scope: 'host', method: '', path: '/aihub/{path...}' },
  { scope: 'cell', method: 'POST', path: '/config/reload' },
  { scope: 'cell', method: 'POST', path: '/config/check' },
] as const);

/** Attaches the Cell face's seven rows (CELLS_ROUTES). */
export function registerCells(router: Pick<Router, 'registerRoute'>, deps: CellsDeps): void {
  router.registerRoute('GET', '/profiles', 'host', profilesRoute(deps));
  router.registerRoute('POST', '/profiles', 'host', addProfileRoute(deps));
  router.registerRoute('POST', '/profiles/{profile}/verify-key', 'host', verifyKeyRoute(deps));
  router.registerRoute('POST', '/config/reload', 'host', hostConfigReloadRoute(deps));
  router.registerRoute('', '/aihub/{path...}', 'host', proxyRoute(deps));
  router.registerRoute('POST', '/config/reload', 'cell', cellConfigReloadRoute(deps));
  router.registerRoute('POST', '/config/check', 'cell', configCheckRoute(deps));
}
