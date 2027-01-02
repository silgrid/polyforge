import type { Automations } from '@polyforge/automation/host';
import type { AutomationsReply, LibraryEditingState } from '@polyforge/contract';
import { topics, type Bus } from '@polyforge/events';
import { attachDraftEditing, libraryEditTarget, type LibraryEditKind, type Session } from '@polyforge/session/host';

const defaultThrottleMs = 300;

function isUserMessageEnd(data: Record<string, unknown>): boolean {
  if (data.type !== 'message_end') return false;
  const { message } = data;
  return typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'user';
}

function isImmediateRow(data: Record<string, unknown>): boolean {
  switch (data.type) {
    case 'agent_start':
    case 'extension_ui_request':
    case 'extension_ui_closed':
    case 'agent_settled':
    case 'prompt_done':
      return true;
    default:
      return isUserMessageEnd(data);
  }
}

export function createLibraryEvents(bus: Bus, throttleMs = defaultThrottleMs) {
  const timers = new Map<LibraryEditKind, ReturnType<typeof setTimeout>>();

  function clear(kind: LibraryEditKind): void {
    const timer = timers.get(kind);
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(kind);
  }

  function notify(kind: LibraryEditKind): void {
    clear(kind);
    bus.publish(topics.library(kind), 'copy.changed', { kind });
  }

  function throttle(kind: LibraryEditKind): void {
    if (timers.has(kind)) return;
    const timer = setTimeout(() => {
      timers.delete(kind);
      bus.publish(topics.library(kind), 'copy.changed', { kind });
    }, throttleMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as NodeJS.Timeout).unref();
    }
    timers.set(kind, timer);
  }

  function onSessionRow(session: Session | undefined, data: Record<string, unknown>): void {
    const target = session ? libraryEditTarget(session) : undefined;
    if (!target) return;
    if (data.type === 'tool_execution_end') {
      throttle(target.kind);
      return;
    }
    if (isImmediateRow(data)) notify(target.kind);
  }

  function stop(): void {
    for (const kind of [...timers.keys()]) clear(kind);
  }

  return { notify, onSessionRow, stop };
}

export function wrapAutomations(
  automations: Automations,
  editing: () => ReadonlyMap<string, LibraryEditingState>,
): Automations {
  const attach = (reply: AutomationsReply): AutomationsReply => ({
    ...reply,
    drafts: attachDraftEditing(reply.drafts, editing()),
  });
  return {
    ...automations,
    read: () => attach(automations.read()),
    change: async (principal, input) => attach(await automations.change(principal, input)),
  };
}
