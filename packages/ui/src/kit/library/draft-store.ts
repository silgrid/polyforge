import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import { useReadAgain } from '../after-outage.ts';
import { connectionLost } from '../host-login.ts';
import { useTopic } from '../useTopic.ts';

type Row = { id: string; version?: string };
type State<Reply> = { reply: Reply; error?: string };
type Host<Reply, Change> = {
  none: Reply;
  read: () => Promise<Reply>;
  change: (input: Change) => Promise<Reply & { saved?: string }>;
  rows: (reply: Reply) => readonly Row[];
  shown: (reply: Reply) => void;
};
type ReadTask = { lost: () => void; quiet: boolean };
type QueuedRead = { losts: Set<() => void>; quiet: boolean; waiters: (() => void)[] };
type VersionBaseline<Reply> = (reply: Reply, id?: string) => { before?: string; version?: string; newVersion?: string };
export type DraftStore<Reply, Change> = ReturnType<typeof createDraftStore<Reply, Change>>;

export function createLibrarySync<Reply>(options: {
  read: () => Promise<Reply>;
  versionOf: (reply: Reply | undefined, id?: string) => string | undefined;
  current: () => Reply | undefined;
  onRead: (reply: Reply) => void;
  onReadError: (error: unknown, offline: boolean) => void;
}) {
  let turn = 0;
  let epoch = 0;
  let writing = 0;
  let active: number | undefined;
  let pending: QueuedRead | undefined;

  async function runRead(losts: Set<() => void>, quiet: boolean, waiters: (() => void)[]): Promise<void> {
    const mine = ++turn;
    active = mine;
    try {
      const reply = await options.read();
      if (turn === mine) options.onRead(reply);
    } catch (error) {
      if (turn === mine) {
        const offline = connectionLost(error);
        if (offline) for (const lost of losts) lost();
        if (!quiet) options.onReadError(error, offline);
      }
    } finally {
      if (active === mine) active = undefined;
      for (const done of waiters) done();
      flushPending();
    }
  }

  function flushPending(): void {
    if (active !== undefined || writing > 0 || !pending) return;
    const queued = pending;
    pending = undefined;
    void runRead(queued.losts, queued.quiet, queued.waiters);
  }

  return {
    reset() {
      turn += 1;
      epoch += 1;
      active = undefined;
      if (!pending) return;
      const queued = pending;
      pending = undefined;
      for (const done of queued.waiters) done();
    },
    read({ lost, quiet }: ReadTask): Promise<void> {
      if (active === undefined && writing === 0) return runRead(new Set([lost]), quiet, []);
      return new Promise<void>(resolve => {
        if (pending) {
          pending.losts.add(lost);
          pending.quiet = pending.quiet && quiet;
          pending.waiters.push(resolve);
        } else {
          pending = { losts: new Set([lost]), quiet, waiters: [resolve] };
        }
      });
    },
    async write<Result>(
      run: () => Promise<Result>,
      commit: (result: Result, baseline: VersionBaseline<Reply>) => void,
    ): Promise<Result> {
      const prior = options.current();
      const myEpoch = epoch;
      writing += 1;
      try {
        const result = await run();
        if (myEpoch === epoch) {
          turn += 1;
          commit(result, (reply, id) => {
            const before = options.versionOf(prior, id);
            const version = options.versionOf(reply, id);
            return { before, version, ...(version !== undefined && version !== before && { newVersion: version }) };
          });
        }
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
    read: () => host.read(),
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
    read(lost: () => void, quiet = false) {
      return sync.read({ lost, quiet });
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
  useTopic(store ? topic : undefined, () => store?.read(lost, true), [store, lost], false);
  const change = useCallback(async (input: Change) => store?.change(input), [store]);
  const latestDraft = useCallback(
    (id: string) => store?.snapshot().reply.drafts.find(row => row.id === id) as Reply['drafts'][number] | undefined,
    [store],
  );
  return { ...state, change, reload, refresh, latestDraft };
}
