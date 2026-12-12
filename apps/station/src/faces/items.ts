import type { PageBindings } from './page.ts';
import { respond } from './page.ts';
import { createDashboardRoute, createWorkItemsRoute } from '../../../../packages/workitem/index.ts';
import { createMemoryRoute } from '../../../../packages/memory/index.ts';
import type { WorkspaceScope } from '../../../../packages/workspace/src/index.ts';
import type { Pf } from '@polyforge/contract/host';

export function items(pf: Pf, cwd: string, scope: WorkspaceScope, builtin: Parameters<typeof createDashboardRoute>[0]['builtin']): PageBindings {
  const dashboard = respond(createDashboardRoute({ pf, cwd, scope, builtin }));
  const memory = respond(createMemoryRoute(pf, scope));
  const work = respond(createWorkItemsRoute(pf, scope));
  return {
    'GET /api/dashboard': dashboard,
    'GET /api/dashboard/active': dashboard,
    'GET /api/dashboard/item': dashboard,
    'GET /api/dashboard/progress': dashboard,
    'GET /api/dashboard/project': dashboard,
    'GET /api/dashboard/machines': dashboard,
    'GET /api/dashboard/live': dashboard,
    'GET /api/memory': memory,
    'GET /api/memory/{id}': memory,
    'GET /api/polyforge/work-items': work,
    'POST /api/polyforge/work-items': work,
    'GET /api/polyforge/work-items/{id}': work,
    'GET /api/polyforge/tasks': work,
    'GET /api/polyforge/tasks/{id}': work,
    'GET /api/polyforge/cards': work,
    'GET /api/polyforge/running': work,
    'GET /api/polyforge/watch': work,
    'GET /api/polyforge/run': work,
    'POST /api/polyforge/prep': work,
    'GET /api/polyforge/override': work,
    'POST /api/polyforge/override': work,
    'GET /api/polyforge/transcript': work,
  };
}
