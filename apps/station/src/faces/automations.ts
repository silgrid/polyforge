import type { Automations } from '@polyforge/automation/host';
import { maxAgentRequestBytes } from '@polyforge/session/host';
import { HttpError, json, queryKeys, readJson, type Data } from '../http.ts';
import type { PageBindings, PageCall } from './page.ts';

const plain = (read: (call: PageCall) => Data | null) => (call: PageCall) => {
  if (call.url.search) throw new HttpError(400, 'Automation routes do not accept query parameters.');
  return json(call.res, 200, read(call));
};

export function automationPages({ automations }: { automations: Automations }): PageBindings {
  async function collection(call: PageCall) {
    if (call.url.search) throw new HttpError(400, 'Automation routes do not accept query parameters.');
    if (call.operation.method === 'GET') return json(call.res, 200, automations.read());
    const body = await readJson(call.req, maxAgentRequestBytes);
    call.verify();
    return json(call.res, 200, await automations.change(call.principal, body));
  }

  return {
    'GET /api/automations': collection,
    'POST /api/automations': collection,
    'GET /api/automations/{id}': plain(({ params }) => automations.detail(params.id)),
    'GET /api/automations/{id}/versions': plain(({ params }) => automations.versions(params.id)),
    'GET /api/automations/{id}/runs/{runId}': plain(({ params }) => automations.readRun(params.id, params.runId)),
    'GET /api/automation-events': ({ res, url }) => {
      queryKeys(url.searchParams, ['topic', 'automationId', 'limit']);
      const raw = url.searchParams.get('limit');
      const limit = raw === null ? undefined : Number(raw);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > 500)) {
        throw new HttpError(400, 'limit 须为 0 到 500 的整数。');
      }
      json(res, 200, automations.listEvents({
        topic: url.searchParams.get('topic') ?? undefined,
        automationId: url.searchParams.get('automationId') ?? undefined,
        limit,
      }));
    },
  };
}
