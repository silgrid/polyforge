import { errorText } from '@polyforge/contract';
import type { AutomationChange, AutomationsReply } from '@polyforge/contract';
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
