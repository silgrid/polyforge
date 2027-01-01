import type { Automations } from '@polyforge/automation/host';
import { maxAgentRequestBytes } from '@polyforge/session/host';
import { HttpError, json, queryKeys, readJson } from '../http.ts';
import type { PageBindings, PageCall } from './page.ts';

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 500) {
    throw new HttpError(400, 'limit 须为 0 到 500 的整数。');
  }
  return value;
}

export function automationPages({ automations }: { automations: Automations }): PageBindings {
  async function collection(call: PageCall) {
    const { req, res, url, verify } = call;
    if (url.search) throw new HttpError(400, 'Automation routes do not accept query parameters.');
    if (call.operation.method === 'GET') return json(res, 200, automations.read());
    const body = await readJson(req, maxAgentRequestBytes);
    verify();
    return json(res, 200, await automations.change(call.principal, body));
  }

  function detail({ res, url, params }: PageCall) {
    if (url.search) throw new HttpError(400, 'Automation detail does not accept query parameters.');
    return json(res, 200, automations.detail(params.id));
  }

  function versions({ res, url, params }: PageCall) {
    if (url.search) throw new HttpError(400, 'Automation versions do not accept query parameters.');
    return json(res, 200, automations.versions(params.id));
  }

  function runOutput({ res, url, params }: PageCall) {
    if (url.search) throw new HttpError(400, 'Automation run output does not accept query parameters.');
    return json(res, 200, automations.readRun(params.id, params.runId));
  }

  function listEvents({ res, url }: PageCall) {
    queryKeys(url.searchParams, ['topic', 'automationId', 'limit']);
    const topic = url.searchParams.get('topic') ?? undefined;
    const automationId = url.searchParams.get('automationId') ?? undefined;
    const limit = parseLimit(url.searchParams.get('limit'));
    return json(res, 200, automations.listEvents({ topic, automationId, limit }));
  }

  return {
    'GET /api/automations': collection,
    'POST /api/automations': collection,
    'GET /api/automations/{id}': detail,
    'GET /api/automations/{id}/versions': versions,
    'GET /api/automations/{id}/runs/{runId}': runOutput,
    'GET /api/automation-events': listEvents,
  };
}
