import type { EventStore } from '@polyforge/automation/host';
import type { RetryDeliveryOutcome } from '@polyforge/session/host';
import { HttpError, json, queryKeys } from '../http.ts';
import type { PageBindings, PageCall } from './page.ts';

const maxEventLimit = 500;

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maxEventLimit) {
    throw new HttpError(400, `limit 须为 1 到 ${maxEventLimit} 之间的整数。`);
  }
  return value;
}

export function eventsPages({ events, retry }: {
  events: EventStore;
  retry(eventId: string, listenerId: string): RetryDeliveryOutcome;
}): PageBindings {
  function list(call: PageCall): void {
    const query = call.url.searchParams;
    queryKeys(query, ['topic', 'automationId', 'listenerId', 'agentId', 'limit']);
    const topic = query.get('topic') ?? undefined;
    const automationId = query.get('automationId') ?? undefined;
    const listenerId = query.get('listenerId') ?? undefined;
    const agentId = query.get('agentId') ?? undefined;
    const limit = parseLimit(query.get('limit'));
    call.verify();
    let rows = events.list({
      ...(topic !== undefined && { topic }),
      ...(automationId !== undefined && { automationId }),
    });
    if (listenerId !== undefined) {
      rows = rows.filter(event => event.deliveries.some(d => d.listenerId === listenerId));
    }
    if (agentId !== undefined) {
      rows = rows.filter(event => event.deliveries.some(d => d.agentId === agentId));
    }
    if (limit !== undefined) rows = rows.slice(0, limit);
    json(call.res, 200, { events: rows });
  }

  function retryDelivery(call: PageCall): void {
    if (call.url.search) throw new HttpError(400, '重试投递不接受查询参数。');
    call.verify();
    const eventId = call.params.id!;
    const listenerId = call.params.listener!;
    const outcome = retry(eventId, listenerId);
    if (outcome === 'not-found') {
      throw new HttpError(404, '找不到这条投递。', { ok: false, outcome: 'refused' });
    }
    if (outcome === 'busy') {
      throw new HttpError(409, '正在处理，不用再送。', { ok: false, outcome: 'refused' });
    }
    json(call.res, 200, { ok: true, event: events.get(eventId) });
  }

  return {
    'GET /api/events': list,
    'POST /api/events/{id}/deliveries/{listener}/retry': retryDelivery,
  };
}
