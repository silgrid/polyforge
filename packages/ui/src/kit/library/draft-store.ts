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
export type DraftStore<Reply, Change> = ReturnType<typeof createDraftStore<Reply, Change>>;

export function createDraftStore<Reply, Change>(host: Host<Reply, Change>) {
  let state: State<Reply> = { reply: host.none };
  let turn = 0;
  let writing = 0;
  let pendingRead: { lost: () => void; quiet: boolean; waiters: (() => void)[] } | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: State<Reply>) => {
    state = next;
    host.shown(state.reply);
    for (const listener of listeners) listener();
  };
  const versionOf = (reply: Reply, id?: string) => host.rows(reply).find(row => row.id === id)?.version;

  async function runRead(lost: () => void, quiet: boolean) {
    const mine = ++turn;
    try {
      const reply = await host.read();
      if (turn === mine) publish({ reply });
    } catch (error) {
      if (quiet) return;
      if (connectionLost(error)) lost();
      else publish({ ...state, error: errorText(error) });
    }
  }

  function flushPendingRead() {
    if (writing > 0 || !pendingRead) return;
    const queued = pendingRead;
    pendingRead = undefined;
    void runRead(queued.lost, queued.quiet).finally(() => {
      for (const done of queued.waiters) done();
    });
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read(lost: () => void, quiet = false) {
      if (writing === 0) return runRead(lost, quiet);
      return new Promise<void>(resolve => {
        if (pendingRead) {
          pendingRead.lost = lost;
          pendingRead.quiet = pendingRead.quiet && quiet;
          pendingRead.waiters.push(resolve);
        } else {
          pendingRead = { lost, quiet, waiters: [resolve] };
        }
      });
    },
    async change(input: Change) {
      const prior = state.reply;
      writing++;
      turn++;
      try {
        const { saved, ...next } = await host.change(input);
        turn++;
        const reply = next as Reply;
        const before = versionOf(prior, saved);
        const version = versionOf(reply, saved);
        publish({ reply });
        return { saved, version, ...(version !== before && { newVersion: version }) };
      } finally {
        writing--;
        flushPendingRead();
      }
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
