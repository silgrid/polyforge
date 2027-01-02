import { createButlerFace, maxHandbookBytes } from '@polyforge/execution';
import type { workflow } from '@polyforge/workflow/host';
import type { StationServices } from '../services.ts';
import { HttpError, json, readJson, type Data } from '../http.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

export function butlerPages(services: StationServices, state: string, handbook: ReturnType<typeof workflow>['handbook']): PageBindings {
  const face = createButlerFace(services, state, handbook);
  const post = (run: (input: Data, params: PageCall['params']) => Promise<Data>): PageHandler => async call => {
    if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
    const input = await readJson(call.req, maxHandbookBytes + 1024);
    call.verify();
    json(call.res, 200, await run(input, call.params));
  };
  return {
    'GET /api/butler': async call => {
      const value = face.list(call.url.searchParams.get('wi') ?? undefined);
      call.verify();
      json(call.res, 200, value);
    },
    'PUT /api/butler/settings': post(async input => face.saveSettings(input)),
    'GET /api/butler/handbook': async call => {
      const query = call.url.searchParams;
      const value = await face.readHandbook(query.get('cell'), query.get('project'));
      call.verify();
      json(call.res, 200, value);
    },
    'PUT /api/butler/handbook': post(async input => face.writeHandbook(input)),
    'POST /api/butler/{profile}/{project}/restart': post(async (input, { profile, project }) => face.restart(profile, project, input)),
  };
}
