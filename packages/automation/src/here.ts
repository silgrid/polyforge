import type {
  HereAutomation,
  HereEventDataType,
  HereTopicEvent,
} from '@polyforge/contract';
import { mask } from '@polyforge/kernel';
import type { EventStore } from './events.ts';
import { formatScheduleText } from './schedule.ts';
import type { Automations } from './service.ts';

export function hereAutomations(automations: Pick<Automations, 'read'>): HereAutomation[] {
  return automations.read().automations.map(item => ({
    id: item.id,
    name: item.name,
    note: mask(item.note),
    source: item.origin ? 'aihub' : 'custom',
    enabled: item.enabled,
    schedule: formatScheduleText(item.schedule),
    topics: [...item.topics],
    ...(item.lastRun && {
      lastRun: {
        status: item.lastRun.status,
        at: item.lastRun.endedAt ?? item.lastRun.startedAt,
        ...(item.lastRun.reason && { reason: mask(item.lastRun.reason) }),
      },
    }),
  }));
}

function eventShape(at: number, data: unknown): HereTopicEvent {
  if (data === undefined) return { at };
  if (data === null) return { at, dataType: 'null' };
  if (Array.isArray(data)) return { at, dataType: 'array' };
  if (typeof data === 'object') {
    const keys = Object.keys(data as Record<string, unknown>).sort();
    return { at, dataType: 'object', dataKeys: keys };
  }
  return { at, dataType: typeof data as HereEventDataType };
}

export function hereTopicEvents(events: Pick<EventStore, 'list'>): Map<string, HereTopicEvent> {
  const latest = new Map<string, HereTopicEvent>();
  for (const event of events.list()) {
    const prev = latest.get(event.topic);
    if (prev !== undefined && event.at < prev.at) continue;
    latest.set(event.topic, eventShape(event.at, event.data));
  }
  return latest;
}
