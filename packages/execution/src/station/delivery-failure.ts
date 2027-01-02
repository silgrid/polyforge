import { OwnerLocalAddress } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { createMailbox } from '@polyforge/messaging';
import type { ListenerFailureNotice } from '@polyforge/session/host';

export function recordDeliveryFailureNotice(
  mailbox: ReturnType<typeof createMailbox>,
  log: (line: string) => void,
  { event, listener, agentId, agentName, error, round }: ListenerFailureNotice,
): void {
  const box = OwnerLocalAddress;
  const reason = `topic ${event.topic}（${event.title}）：${error}`;
  void mailbox.ingest({
    id: `event-delivery:${event.eventId}:${listener.id}:${round}`,
    from: box,
    to: box,
    toName: agentName ?? agentId,
    text: reason,
    reason,
    at: new Date().toISOString(),
    read: false,
    status: 'delivered',
    source: 'system',
    notice: true,
  }).catch(err => log(errorText(err)));
}
