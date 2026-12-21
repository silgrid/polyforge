import { parseProjectSettings } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { HttpError, json, readJson } from '../http.ts';
import type { Connected, StationServices } from '../services.ts';
import type { PageBindings } from './page.ts';

/** AIHub project settings for the project page: the station's logged-in users, forwarded on the Cell's own client. */
export function projectSettingsPages(services: StationServices): PageBindings {
  function connection(hub: string): Connected {
    const found = services.hubs.get(hub);
    if (!found) throw new HttpError(404, '未知的 AIHub。');
    return found;
  }
  return {
    'GET /api/projects/{hub}/{project}/settings': async call => {
      if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
      call.verify();
      const record = await connection(call.params.hub).client.getProjectSettings(call.params.project);
      json(call.res, 200, record as unknown as Record<string, unknown>);
    },
    'PUT /api/projects/{hub}/{project}/settings': async call => {
      if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
      if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
      const body = await readJson(call.req, 96 * 1024);
      call.verify();
      const expected = body.expected_rev;
      if (Object.keys(body).sort().join(',') !== 'expected_rev,settings' ||
          typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
        throw new HttpError(400, '需要 settings 与 expected_rev。');
      }
      let settings;
      try { settings = parseProjectSettings(body.settings); }
      catch (error) { throw new HttpError(400, errorText(error)); }
      const found = connection(call.params.hub);
      const record = await found.client.putProjectSettings(call.params.project, { settings, expected_rev: expected });
      void found.reconcile().catch(error => services.log(errorText(error)));
      json(call.res, 200, record as unknown as Record<string, unknown>);
    },
  };
}
