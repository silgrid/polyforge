import { pageFailure, pageKey, selectPage } from '../../src/faces/http.ts';
import type { PageBindings, PageCall } from '../../src/faces/page.ts';
import { json } from '../../src/http.ts';

/** The fixture supplies an authenticated host login; production dispatch selects the operation. */
export function signedIn(pages: PageBindings, kind: 'user' | 'device' = 'user') {
  return async (req: PageCall['req'], res: PageCall['res'], url: URL, login: Pick<PageCall, 'token' | 'origin' | 'verify'>) => {
    try {
      const match = selectPage('http', req.method!, url.pathname, false);
      const handle = match && pages[pageKey(match.operation)];
      if (!match || !handle) return false;
      await handle({ ...match, ...login, url, req, res, principal: { kind }, admitWrite: login.verify });
    } catch (error) {
      const { status, value } = pageFailure(error);
      json(res, status, value);
    }
    return true;
  };
}
