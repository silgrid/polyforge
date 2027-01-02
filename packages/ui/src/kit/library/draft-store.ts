import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import { useReadAgain } from '../after-outage.ts';
import { connectionLost } from '../host-login.ts';
import { useTopic } from '../useTopic.ts';

type Row = { id: string; version?: string };
type State<Reply> = { reply: Reply; error?: string };
type Host<Reply, Change> = {
  none: Reply;
  read: (signal?: AbortSignal) => Promise<Reply>;
  change: (input: Change) => Promise<Reply & { saved?: string }>;
  rows: (reply: Reply) => readonly Row[];
  shown: (reply: Reply) => void;
};
type ReadTask = { lost: () => void; quiet: boolean; signal?: AbortSignal };
type ReadWaiter = { resolve: () => void; signal?: AbortSignal };
type VersionBaseline<Reply> = (reply: Reply, id?: string) => { before?: string; version?: string; newVersion?: string };
export type DraftStore<Reply, Change> = ReturnType<typeof createDraftStore<Reply, Change>>;

function linkSignals(waiters: readonly ReadWaiter[]): { signal?: AbortSignal; cleanup: () => void } {
  if (waiters.some(waiter => !waiter.signal)) return { cleanup: () => {} };
  const signals = waiters.map(waiter => waiter.signal!).filter(signal => !signal.aborted);
  const controller = new AbortController();
  const onAbort = () => {
    if (signals.every(signal => signal.aborted)) controller.abort();
  };
  for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const signal of signals) signal.removeEventListener('abort', onAbort);
    },
  };
}

export function createLibrarySync<Reply>(options: {
  read: (signal?: AbortSignal) => Promise<Reply>;
  versionOf: (reply: Reply | undefined, id?: string) => string | undefined;
  current: () => Reply | undefined;
  onRead: (reply: Reply) => void;
  onReadError: (error: unknown, offline: boolean) => void;
}) {
  let turn = 0;
  let writing = 0;
  let pending: { lost: () => void; quiet: boolean; waiters: ReadWaiter[] } | undefined;

  async function runRead({ lost, quiet, signal }: ReadTask): Promise<void> {
    if (signal?.aborted) return;
    const mine = ++turn;
    try {
      const reply = await options.read(signal);
      if (signal?.aborted || turn !== mine) return;
      options.onRead(reply);
    } catch (error) {
      if (signal?.aborted || turn !== mine) return;
      const offline = connectionLost(error);
      if (offline) lost();
      if (quiet) return;
      options.onReadError(error, offline);
    }
  }

  function flushPending(): void {
    if (writing > 0 || !pending) return;
    const queued = pending;
    pending = undefined;
    if (!queued.waiters.some(waiter => !waiter.signal?.aborted)) {
      for (const waiter of queued.waiters) waiter.resolve();
      return;
    }
    const { signal, cleanup } = linkSignals(queued.waiters);
    void runRead({ lost: queued.lost, quiet: queued.quiet, signal }).finally(() => {
      cleanup();
      for (const waiter of queued.waiters) waiter.resolve();
    });
  }

  return {
    read(task: ReadTask): Promise<void> {
      if (task.signal?.aborted) return Promise.resolve();
      if (writing === 0) return runRead(task);
      return new Promise<void>(resolve => {
        if (pending) {
          pending.lost = task.lost;
          pending.quiet = pending.quiet && task.quiet;
          pending.waiters.push({ resolve, signal: task.signal });
        } else {
          pending = { lost: task.lost, quiet: task.quiet, waiters: [{ resolve, signal: task.signal }] };
        }
      });
    },
    async write<Result>(
      run: () => Promise<Result>,
      commit: (result: Result, baseline: VersionBaseline<Reply>) => void,
    ): Promise<Result> {
      const prior = options.current();
      writing += 1;
      turn += 1;
      try {
        const result = await run();
        turn += 1;
        commit(result, (reply, id) => {
          const before = options.versionOf(prior, id);
          const version = options.versionOf(reply, id);
          return { before, version, ...(version !== undefined && version !== before && { newVersion: version }) };
        });
        return result;
      } finally {
        writing -= 1;
        flushPending();
      }
    },
  };
}

export function createDraftStore<Reply, Change>(host: Host<Reply, Change>) {
  let state: State<Reply> = { reply: host.none };
  const listeners = new Set<() => void>();
  const publish = (next: State<Reply>) => {
    state = next;
    host.shown(state.reply);
    for (const listener of listeners) listener();
  };
  const sync = createLibrarySync<Reply>({
    read: signal => host.read(signal),
    versionOf: (reply, id) => reply ? host.rows(reply).find(row => row.id === id)?.version : undefined,
    current: () => state.reply,
    onRead: reply => publish({ reply }),
    onReadError: (error, offline) => {
      if (!offline) publish({ ...state, error: errorText(error) });
    },
  });

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read(lost: () => void, quiet = false, signal?: AbortSignal) {
      return sync.read({ lost, quiet, signal });
    },
    async change(input: Change) {
      let outcome!: { saved?: string; version?: string; newVersion?: string };
      await sync.write(
        () => host.change(input),
        ({ saved, ...next }, baseline) => {
          const reply = next as Reply;
          const { before, version } = baseline(reply, saved);
          publish({ reply });
          outcome = { saved, version, ...(version !== before && { newVersion: version }) };
        },
      );
      return outcome;
    },
  };
}

const still = () => () => {};

export function useDraftStore<Reply extends { drafts: readonly { id: string }[] }, Change>(
  store: DraftStore<Reply, Change> | undefined,
  none: State<Reply>,
  topic?: string,
) {
  const state = useSyncExternalStore(store?.subscribe ?? still, store?.snapshot ?? (() => none));
  const lost = useReadAgain(() => reload());
  const reload = useCallback(() => { void store?.read(lost); }, [store, lost]);
  const refresh = useCallback(() => { void store?.read(lost, true); }, [store, lost]);
  useEffect(reload, [reload]);
  useTopic(store ? topic : undefined, signal => store?.read(lost, true, signal), [store, lost], false);
  const change = useCallback(async (input: Change) => store?.change(input), [store]);
  const latestDraft = useCallback(
    (id: string) => store?.snapshot().reply.drafts.find(row => row.id === id) as Reply['drafts'][number] | undefined,
    [store],
  );
  return { ...state, change, reload, refresh, latestDraft };
}
