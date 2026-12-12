import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PageBindings } from '../../src/faces/page.ts';
import { pageFailure, pageKey, selectPage } from '../../src/faces/http.ts';
import { json } from '../../src/http.ts';

/** The fixture supplies an authenticated host login; production dispatch selects the operation. */
export function signedIn(pages: PageBindings) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL, context: { origin: URL; token: string; verify(): void }) => {
    try {
      const found = selectPage('http', req.method!, url.pathname, false);
      if (!found) return false;
      const run = pages[pageKey(found.operation)];
      if (!run) return false;
      await run({ ...found, ...context, url, req, res, principal: { kind: 'user' }, admitWrite: context.verify });
    } catch (error) {
      const { status, value } = pageFailure(error);
      json(res, status, value);
    }
    return true;
  };
}
