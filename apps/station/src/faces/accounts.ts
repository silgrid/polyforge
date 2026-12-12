import type { PageBindings } from './page.ts';
import { respond } from './page.ts';
import { createProjectsRoute, createUsersRoute } from '@polyforge/hub/host';
import type { createDevices } from '../../../../packages/identity/index.ts';
import type { Pf } from '@polyforge/contract/host';
import type { RouteHandler } from '../../../../packages/workspace/src/index.ts';
import { HttpError } from '../http.ts';
import type { PageHandler } from './page.ts';

export function accounts(pf: Pf, cwd: string, builtin: Parameters<typeof createProjectsRoute>[0]['builtin'],
  workspaces: { handle: RouteHandler }, devices: ReturnType<typeof createDevices>): PageBindings {
  const projects = respond(createProjectsRoute({ pf, cwd, builtin }));
  const users = respond(createUsersRoute({ pf, cwd, builtin }));
  const workspace = respond(workspaces.handle);
  const device = respond(devices.handle);
  const open: PageHandler = async ({ req, res, url, origin }) => {
    if (!await devices.handleOpen(req, res, url.pathname, origin)) throw new HttpError(404, 'Not found.');
  };
  return {
    'GET /api/settings/projects': projects,
    'POST /api/settings/projects': projects,
    'GET /api/settings/projects/detail': projects,
    'GET /api/settings/projects/users': projects,
    'GET /api/settings/users': users,
    'POST /api/settings/users': users,
    'GET /api/settings/users/list': users,
    'GET /api/workspaces': workspace,
    'PATCH /api/workspaces': workspace,
    'POST /api/workspaces/register': workspace,
    'POST /api/workspaces/deregister': workspace,
    'POST /api/workspaces/init': workspace,
    'GET /api/workspaces/projects': workspace,
    'PUT /api/workspaces/binding': workspace,
    'POST /api/devices/claim': open,
    'POST /api/devices/login': open,
    'POST /api/devices/pairing': device,
    'GET /api/devices': device,
    'DELETE /api/devices/pairing': device,
    'DELETE /api/devices/{id}': device,
  };
}
