import { useContext, useEffect } from 'react';
import { errorText } from '@polyforge/contract';
import type { AutomationChange, AutomationsReply } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { TopicContext, type TopicSource } from '@polyforge/ui/kit';
import { createLibrarySync, hostJson } from '@polyforge/ui/kit/browser';

const endpoint = '/api/automations';
const noop = () => {};

export type AutomationChangeResult = AutomationsReply & {
  version?: string;
  newVersion?: string;
};

export function readAutomations(): Promise<AutomationsReply> {
  return hostJson(endpoint, { timeoutMs: 25_000 }) as Promise<AutomationsReply>;
}

export function changeAutomation(input: AutomationChange): Promise<AutomationsReply> {
  return hostJson(endpoint, { method: 'POST', body: input }) as Promise<AutomationsReply>;
}

type StoreState = {
  reply?: AutomationsReply;
  error?: string;
  writingIds: ReadonlySet<string>;
  writeRevs: Readonly<Record<string, number>>;
};

export function createAutomationStore(
  read: () => Promise<AutomationsReply> = readAutomations,
  write: (input: AutomationChange) => Promise<AutomationsReply> = changeAutomation,
) {
  let state: StoreState = { writingIds: new Set(), writeRevs: {} };
  const listeners = new Set<() => void>();

  function publish(next: StoreState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function withWriting(id: string | undefined, active: boolean): ReadonlySet<string> {
    if (!id) return state.writingIds;
    const next = new Set(state.writingIds);
    if (active) next.add(id);
    else next.delete(id);
    return next;
  }

  const sync = createLibrarySync<AutomationsReply>({
    read,
    versionOf: (reply, id) => (id ? reply?.automations.find(row => row.id === id)?.version : undefined),
    current: () => state.reply,
    onRead: reply => publish({ ...state, reply, error: undefined }),
    onReadError: error => publish({ ...state, error: errorText(error) }),
  });

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read(lost: () => void = noop, quiet = false): Promise<void> {
      return sync.read({ lost, quiet });
    },
    reset() {
      sync.reset();
      if (state.reply === undefined && state.error === undefined && state.writingIds.size === 0) return;
      publish({ writingIds: new Set(), writeRevs: {} });
    },
    async change(input: AutomationChange): Promise<AutomationChangeResult> {
      const id = 'id' in input ? input.id : undefined;
      if (id) publish({ ...state, writingIds: withWriting(id, true) });
      let outcome: AutomationChangeResult | undefined;
      try {
        const reply = await sync.write(
          () => write(input),
          (saved, baseline) => {
            const targetId = saved.saved ?? id;
            const { version, newVersion } = baseline(saved, targetId);
            const writeRevs = id
              ? { ...state.writeRevs, [id]: (state.writeRevs[id] ?? 0) + 1 }
              : state.writeRevs;
            publish({ reply: saved, error: undefined, writingIds: withWriting(id, false), writeRevs });
            outcome = { ...saved, ...(version && { version }), ...(newVersion && { newVersion }) };
          },
        );
        return outcome ?? reply;
      } catch (caught) {
        if (id && state.writingIds.has(id)) publish({ ...state, writingIds: withWriting(id, false) });
        throw caught;
      }
    },
  };
}

export const automationStore = createAutomationStore();

type TopicWatch = { count: number; losts: Set<() => void>; stop: () => void };

export function createAutomationTopicHub(
  read: (lost: () => void, quiet: boolean) => Promise<void>,
) {
  const watches = new WeakMap<TopicSource, TopicWatch>();
  const noSource = {} as TopicSource;
  return (subscribe: TopicSource | null, onLost?: () => void) => {
    const key = subscribe ?? noSource;
    let watch = watches.get(key);
    if (!watch) {
      const losts = new Set<() => void>();
      const notifyLost = () => { for (const lost of losts) lost(); };
      const refresh = () => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') void read(notifyLost, true);
      };
      const stopTopic = subscribe?.(topics.automations, refresh);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh);
      watch = {
        count: 0,
        losts,
        stop() {
          stopTopic?.();
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh);
        },
      };
      watches.set(key, watch);
    }
    watch.count += 1;
    if (onLost) watch.losts.add(onLost);
    return () => {
      if (onLost) watch.losts.delete(onLost);
      watch.count -= 1;
      if (watch.count === 0) {
        watch.stop();
        watches.delete(key);
      }
    };
  };
}

const attachAutomationTopic = createAutomationTopicHub((lost, quiet) => automationStore.read(lost, quiet));

export function useAutomationTopic(enabled: boolean, onLost?: () => void) {
  const subscribe = useContext(TopicContext);
  useEffect(() => (enabled ? attachAutomationTopic(subscribe, onLost) : undefined), [subscribe, enabled, onLost]);
}
