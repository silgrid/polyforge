import { pageFailure, pageKey, selectPage } from '../../src/faces/http.ts';
import type { PageBindings, PageCall } from '../../src/faces/page.ts';
import { json } from '../../src/http.ts';

export function signedIn(pages: PageBindings) {
  return async (req: PageCall['req'], res: PageCall['res'], url: URL, login: Pick<PageCall, 'token' | 'origin' | 'verify'>) => {
    try {
      const match = selectPage('http', req.method!, url.pathname, false);
      const handle = match && pages[pageKey(match.operation)];
      if (!match || !handle) return false;
      await handle({ ...login, ...match, req, res, url, principal: { kind: 'user' }, admitWrite() {} });
    } catch (error) {
      const { status, value } = pageFailure(error);
      json(res, status, value);
    }
    return true;
  };
}
