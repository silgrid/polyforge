import { maxHandbookBytes, type createButler } from '@polyforge/execution';
import { HttpError, json, readJson, type Data } from '../http.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

export function butlerPages(butler: ReturnType<typeof createButler>): PageBindings {
  function reply({ verify, res }: PageCall, body: Data) {
    verify();
    json(res, 200, body);
  }
  const write = (limit: number, run: (input: Data, params: PageCall['params']) => Data | Promise<Data>): PageHandler => async call => {
    if (call.req.headers.origin !== call.origin.origin) {
      throw new HttpError(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
    }
    const input = await readJson(call.req, limit);
    call.verify();
    reply(call, await run(input, call.params));
  };
  return {
    'GET /api/butler': call => {
      call.verify();
      reply(call, { handoverThreshold: butler.threshold(), rows: butler.view() });
    },
    'PUT /api/butler/settings': write(1024, butler.settings),
    'GET /api/butler/handbook': async call => {
      const query = call.url.searchParams;
      call.verify();
      reply(call, await butler.handbookOf(query.get('cell') ?? '', query.get('project') ?? ''));
    },
    'PUT /api/butler/handbook': write(maxHandbookBytes + 1024, input => butler.editHandbook(input, false)),
    'POST /api/butler/handbook/restore': write(maxHandbookBytes + 1024, input => butler.editHandbook(input, true)),
    'POST /api/butler/{profile}/{project}/restart': write(16 * 1024, (input, { profile, project }) => butler.act(profile, project, input, 'restart')),
    'POST /api/butler/{profile}/{project}/answer': write(16 * 1024, (input, { profile, project }) => butler.act(profile, project, input, 'answer')),
  };
}
