import { parseProjectSettings } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { ConfigConflict, readProjectSettings, saveProjectSettings } from '@polyforge/settings';
import { HttpError, json, readJson } from '../http.ts';
import type { Connected, StationServices } from '../services.ts';
import type { PageBindings } from './page.ts';

/** This host's settings of a project for the project page: any of the station's logged-in users reads and writes them. */
export function projectSettingsPages(services: StationServices, configPath: string): PageBindings {
  function connection(hub: string): Connected {
    const found = services.hubs.get(hub);
    if (!found) throw new HttpError(404, '未知的 AIHub。');
    return found;
  }
  return {
    'GET /api/projects/{hub}/{project}/settings': async call => {
      if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
      call.verify();
      const { hub, project } = call.params;
      connection(hub);
      json(call.res, 200, readProjectSettings(configPath, hub, project));
    },
    'PUT /api/projects/{hub}/{project}/settings': async call => {
      if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
      if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
      const body = await readJson(call.req, 96 * 1024);
      call.verify();
      const expected = body.expected_rev;
      if (Object.keys(body).sort().join(',') !== 'expected_rev,settings' || typeof expected !== 'string') {
        throw new HttpError(400, '需要 settings 与 expected_rev。');
      }
      let settings;
      try { settings = parseProjectSettings(body.settings); }
      catch (error) { throw new HttpError(400, errorText(error)); }
      const { hub, project } = call.params;
      const found = connection(hub);
      let record;
      try { record = saveProjectSettings(configPath, hub, project, settings, expected); }
      catch (error) { throw error instanceof ConfigConflict ? new HttpError(409, error.message) : error; }
      void found.reconcile().catch(error => services.log(errorText(error)));
      json(call.res, 200, record);
    },
  };
}
