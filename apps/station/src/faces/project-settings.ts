import type { AihubClient } from '@polyforge/hub';
import { HttpError, json, readJson } from '../http.ts';
import type { StationServices } from '../services.ts';
import type { PageBindings } from './page.ts';

/** AIHub project settings for the project page: the station's logged-in users, forwarded on the Cell's own client. */
export function projectSettingsPages(services: StationServices): PageBindings {
  function client(hub: string): AihubClient {
    const connection = services.hubs.get(hub);
    if (!connection) throw new HttpError(404, '未知的 AIHub。');
    return connection.client;
  }
  return {
    'GET /api/projects/{hub}/{project}/settings': async call => {
      if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
      call.verify();
      json(call.res, 200, await client(call.params.hub).getProjectSettings(call.params.project) as unknown as Record<string, unknown>);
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
      const record = await client(call.params.hub).putProjectSettings(call.params.project,
        { settings: body.settings, expected_rev: expected });
      json(call.res, 200, record as unknown as Record<string, unknown>);
    },
  };
}
