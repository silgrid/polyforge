import type { ShareMark, ShareOrigin } from './shares.ts';
import type { DraftSave } from './wire/client/contract.ts';

export const automationAuthoringId = 'automation-authoring';
export const automationDraftDir = 'automation-drafts';
export const AUTOMATION_RUN_ENV = 'PF_AUTOMATION_RUN';
export const DEFAULT_EVENT_TOPIC = 'default';
export const EVENT_TOPIC_MAX_LENGTH = 64;
export const EVENT_DATA_MAX_BYTES = 16 * 1024;
export const EVENT_TOPIC_PATTERN = /^[A-Za-z0-9._-]+$/;

export const automationMinuteIntervals = [1, 5, 10, 15, 30] as const;
export type AutomationMinuteInterval = (typeof automationMinuteIntervals)[number];
export const automationHourIntervals = [1, 2, 3, 4, 6, 8, 12] as const;
export type AutomationHourInterval = (typeof automationHourIntervals)[number];

export type AutomationSchedule =
  | { kind: 'repeat'; everyMinutes: AutomationMinuteInterval; zone?: string }
  | { kind: 'repeat'; at: string; zone: string; everyHours?: AutomationHourInterval; days?: number[] }
  | { kind: 'once'; at: string; zone: string }
  | { kind: 'continuous' };

export type AutomationText = {
  name: string;
  note: string;
  script: string;
  schedule: AutomationSchedule;
  topics: string[];
  timeoutMinutes?: number;
};

export type AutomationRunStatus =
  | 'running'
  | 'ok'
  | 'failed'
  | 'timeout'
  | 'skipped'
  | 'missed'
  | 'restarted'
  | 'stopped';

export type AutomationRun = {
  id: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: AutomationRunStatus;
  reason?: string;
  outputTail?: string;
  eventCount?: number;
  trial?: true;
};

export type AutomationTrialEvent = {
  topic: string;
  id: string;
  title: string;
  data?: unknown;
  seen: boolean;
  at: number;
};

export type AutomationTrial = {
  runId: string;
  status: AutomationRunStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  reason?: string;
  outputTail?: string;
  events: AutomationTrialEvent[];
};

export type Automation = AutomationText & {
  id: string;
  enabled: boolean;
  version?: string;
  news?: true;
  origin?: ShareOrigin;
  shared?: ShareMark[];
  nextAt?: number;
  lastRun?: AutomationRun;
  running?: boolean;
  consecutiveFailures?: number;
};

export type AutomationDraft = {
  id: string;
  name: string;
  note: string;
  script: string;
  schedule?: AutomationSchedule;
  topics: string[];
  timeoutMinutes?: number;
  slug?: string;
  fresh?: true;
  untouched?: true;
  moved?: true;
  problem?: string;
  save?: DraftSave;
};

export type AutomationsReply = {
  automations: Automation[];
  drafts: AutomationDraft[];
  saved?: string;
};

export type EventMode = 'live' | 'trial' | 'draft';
export type EventSource = 'automation' | 'session' | 'cli';

export type EventDelivery = {
  listenerId: string;
  agentId: string;
  status: 'pending' | 'consumed';
  sessionId?: string;
  deliveredAt?: number;
  consumedAt?: number;
  attempts: number;
  lastError?: string;
  nextRetryAt?: number;
  notifiedFailed?: true;
};

export type AutomationEvent = {
  eventId: string;
  topic: string;
  id: string;
  title: string;
  data?: unknown;
  at: number;
  source: EventSource;
  automationId?: string;
  runId?: string;
  sessionId?: string;
  noListener?: true;
  deliveries: EventDelivery[];
};

export type EventSendInput = {
  topic?: string;
  id: string;
  title: string;
  data?: unknown;
};

export type EventSendResult = {
  ok: true;
  eventId?: string;
  topic: string;
  id: string;
  deduped: boolean;
  mode: EventMode;
  noListener?: true;
};

export type AgentListener = {
  id: string;
  topic: string;
  workspace: string;
  project?: string;
  text: string;
  allowDispatch?: boolean;
  paused?: true;
};

export type AgentListeners = {
  on: boolean;
  listeners: AgentListener[];
};

export function isValidEventTopic(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= EVENT_TOPIC_MAX_LENGTH &&
    EVENT_TOPIC_PATTERN.test(value)
  );
}

export function normalizeEventTopic(value: unknown): string | undefined {
  if (value === undefined || value === '') return DEFAULT_EVENT_TOPIC;
  return isValidEventTopic(value) ? value : undefined;
}

export function eventSendId(eventId: string, listenerId: string): string {
  return `event:${listenerId}:${eventId}`;
}

export function isEventSendId(sendId?: string): boolean {
  return parseEventSendId(sendId) !== undefined;
}

export function parseEventSendId(sendId?: string): { listenerId: string; eventId: string } | undefined {
  if (!sendId?.startsWith('event:')) return undefined;
  const rest = sendId.slice('event:'.length);
  const split = rest.indexOf(':');
  if (split <= 0 || split === rest.length - 1) return undefined;
  return {
    listenerId: rest.slice(0, split),
    eventId: rest.slice(split + 1),
  };
}

export function eventFromAddress(topic: string): string {
  return `event:${topic}`;
}
