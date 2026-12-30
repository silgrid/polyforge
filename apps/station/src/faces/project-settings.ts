import { parseProjectSettings, withoutButler } from '@polyforge/contract';
import type { Connected } from '@polyforge/execution';
import { errorText } from '@polyforge/kernel';
import { ConfigConflict, readProjectSettings, saveProjectSettings } from '@polyforge/settings';
import { HttpError, json, readJson } from '../http.ts';
import type { StationServices } from '../services.ts';
import type { PageBindings } from './page.ts';

export function projectSettingsPages(services: StationServices, configPath: string, workflows: () => Promise<string[]>): PageBindings {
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
      const names = await workflows(), record = readProjectSettings(configPath, hub, project);
      call.verify();
      json(call.res, 200, { ...record, settings: withoutButler(record.settings, names) });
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
      const given = withoutButler(body.settings, await workflows());
      let settings;
      try { settings = parseProjectSettings(given); }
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
