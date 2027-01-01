import type { TestContext } from 'node:test';
import type { WorkspaceScope } from '@polyforge/workspace';
import type { DefaultHub } from '@polyforge/hub/host';
import { items } from '../../src/faces/items.ts';
import { selectPage, pageKey, pageFailure } from '../../src/faces/http.ts';
import { json } from '../../src/http.ts';
import type { Pf } from '@polyforge/contract/host';
import type { LaneEntry, LocalCardFacts } from '@polyforge/contract';
import { serveRoute } from '../data-routes.ts';

export function serveItems(t: TestContext, pf: Pf, cwd: string, scope: WorkspaceScope,
  { builtin, ...options }: { builtin?: () => Promise<DefaultHub>; now?: () => number; listTimeoutMs?: number; jobsShareMs?: number;
    localCards?: (profile: string) => Promise<LocalCardFacts> | LocalCardFacts;
    listLanes?: () => Promise<readonly Pick<LaneEntry, 'name' | 'source'>[]>;
    machinesRevision?: (profile: string) => number;
    retryClaimed?: (profile: string, wi: string) => unknown; closed?: (profile: string, project: string, wi: string) => unknown } = {}) {
  const bindings = items(pf, cwd, scope, builtin, options);
  return serveRoute(t, async (req, res, url, context) => {
    try {
      const match = selectPage('http', req.method!, url.pathname, false);
      if (!match) return false;
      const handle = bindings[pageKey(match.operation)];
      if (!handle) return false;
      await handle({ ...match, ...context, req, res, url, principal: { kind: 'user' }, admitWrite: context.verify });
    } catch (error) {
      const { status, value } = pageFailure(error);
      json(res, status, value);
    }
    return true;
  });
}
