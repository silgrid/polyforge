import type { AutomationEvent } from '@polyforge/contract';
import { hostJson } from './host-login.ts';

export function retryEventDelivery(
  eventId: string,
  listenerId: string,
): Promise<{ ok: true; event?: AutomationEvent }> {
  return hostJson(
    `/api/events/${encodeURIComponent(eventId)}/deliveries/${encodeURIComponent(listenerId)}/retry`,
    { method: 'POST', body: {} },
  ) as Promise<{ ok: true; event?: AutomationEvent }>;
}
