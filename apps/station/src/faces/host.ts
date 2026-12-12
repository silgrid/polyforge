import type { PageBindings } from './page.ts';
import { respond } from './page.ts';
import { createFeedbackRoute, createGitHub, createGitIdentity, createHostHealth, handleDebug, handleResources,
  type DebugSources, type startResourceSampler } from '../../../../packages/host/index.ts';
import { createTeamMessagesRoute, createAlertsRoute } from '../../../../packages/messaging/index.ts';
import type { WorkspaceScope } from '../../../../packages/workspace/src/index.ts';
import type { Pf } from '@polyforge/contract/host';

export function host(pf: Pf, cwd: string, scope: WorkspaceScope, github: ReturnType<typeof createGitHub>,
  health: ReturnType<typeof createHostHealth>, debug: DebugSources, sampler: ReturnType<typeof startResourceSampler>,
  authorize: (token: string) => void): PageBindings {
  const team = respond(createTeamMessagesRoute(pf, scope));
  const feedback = respond(createFeedbackRoute({ pf, cwd, scope }));
  const git = respond(createGitIdentity().handle);
  const account = respond(github.handle);
  const check = respond(health.handle);
  return {
    'GET /api/alerts': respond(createAlertsRoute({ pf, cwd })),
    'GET /api/workstation/debug': ({ req, res, url, token }) => handleDebug(req, res, url, token, debug, authorize),
    'GET /api/workstation/resources': ({ req, res, url, token }) => handleResources(req, res, url, token, authorize, sampler.history),
    'GET /api/team-messages': team,
    'POST /api/team-messages': team,
    'GET /api/team-messages/{id}': team,
    'POST /api/team-messages/{id}/read': team,
    'POST /api/team-groups': team,
    'DELETE /api/team-groups/{id}': team,
    'POST /api/feedback/preview': feedback,
    'POST /api/feedback/issue': feedback,
    'GET /api/settings/git-identity': git,
    'POST /api/settings/git-identity': git,
    'GET /api/settings/github': account,
    'POST /api/settings/github': account,
    'GET /api/host/health': check,
    'POST /api/host/health': check,
  };
}
