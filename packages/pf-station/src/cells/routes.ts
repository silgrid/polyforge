// routes.ts — the Cell face's route handlers (polyforge#286 dev.29 E5). Go: cells.go profilesRoute, proxyRoute;
// lifecycle.go addProfileRoute, verifyKeyRoute, configReloadRoute; routes.go configReloadRoute, configCheckRoute.
//
// Reach (project rule: every entry states whether a step agent reaches it):
//   - Host GET /profiles, POST /profiles, POST /profiles/{profile}/verify-key, POST /config/reload and
//     ANY /aihub/{path...}: the user face only — E0's guard refuses a step or task token DAEMON-403 before the
//     handler (userOnly rows; /aihub adds "agents hold no AIHub access");
//   - Cell POST /config/reload, POST /config/check: writes — the guard refuses a step or task token DAEMON-403.
// No handler hands an agent the Cell's AIHub key: verify-key takes a key in and never echoes it; the proxy forwards
// on the Cell's own client inside the station.

import type { RouteHandler } from '../routes/index.ts';
import type { CellsDeps } from './index.ts';

/** Host GET /profiles. */
export function profilesRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: profilesRoute');
  };
}

/** Host POST /profiles {"profile"}: add or repair a Cell from its file. */
export function addProfileRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: addProfileRoute');
  };
}

/** Host POST /profiles/{profile}/verify-key {"api_key"}. */
export function verifyKeyRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: verifyKeyRoute');
  };
}

/** Host POST /config/reload: a named profile is the Host's to apply; default (or none) is the default Cell's own reload. */
export function hostConfigReloadRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: hostConfigReloadRoute');
  };
}

/** Host ANY /aihub/{path...}. */
export function proxyRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: proxyRoute');
  };
}

/** Cell POST /config/reload. */
export function cellConfigReloadRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: cellConfigReloadRoute');
  };
}

/** Cell POST /config/check {"mapping": [{workspace, projects}]}. */
export function configCheckRoute(deps: CellsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: configCheckRoute');
  };
}
