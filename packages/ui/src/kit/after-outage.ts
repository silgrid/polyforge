import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { connectionLost } from './host-login.ts';
import { connectionRecoveries, subscribeConnection } from './connection-status.ts';

/**
 * For a place whose read got no answer (host-login.ts connectionLost): it shows nothing of it, as the page's connection
 * bar says it, and calls `lost()` with `count()` as the failed read began; `again` moves on once every link is up again,
 * so the read's effect, which lists it among its dependencies, reads once more. Nothing moves while no read is waiting.
 */
export function useAfterOutage(): { again: number; lost: (before?: number) => void; count: () => number } {
  const recoveries = useSyncExternalStore(subscribeConnection, connectionRecoveries);
  // The recovery count when the read failed: the next one is the way back.
  const [waiting, setWaiting] = useState<number>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (waiting === undefined || recoveries === waiting) return;
    setWaiting(undefined);
    setAgain(value => value + 1);
  }, [recoveries, waiting]);
  // `before`: the count when the read began — a recovery that lands while the read is still failing must still be the
  // way back, not a count the read can never pass.
  const lost = useCallback((before?: number) => setWaiting(current => current ?? before ?? connectionRecoveries()), []);
  const count = useCallback(() => connectionRecoveries(), []);
  return { again, lost, count };
}

/**
 * useAfterOutage for a read that a function runs (its page's load, its 重试): `lost()` after it got no answer, and
 * `reload` runs once every link is up again.
 */
export function useReadAgain(reload: () => void): () => void {
  const { again, lost } = useAfterOutage();
  const latest = useRef(reload);
  latest.current = reload;
  const seen = useRef(again);
  useEffect(() => {
    if (again === seen.current) return;
    seen.current = again;
    latest.current();
  }, [again]);
  return lost;
}

/** A scope's reads and writes: `epoch` counts its writes, so a read that started before one is not shown. */
type ReadScope = { epoch: number };
type ScopedLoad<T, F> = { scope: ReadScope; revision: number; data?: T; failure?: F };

/**
 * One host read kept per scope (pass a changed scope on reconnect), read while `active` and again on refresh(). A
 * write (`wrote`) ends the reads already running: an answer from before it is dropped and read again, so it never
 * shows over the write; `project` updates what is shown meanwhile. A failed read keeps what this scope read before.
 */
export function useScopedRead<T, F>(scope: string | undefined, active: boolean, read: (signal: AbortSignal) => Promise<T>,
  failed: (error: unknown) => F) {
  const generation = useMemo<ReadScope | undefined>(() => scope ? { epoch: 0 } : undefined, [scope]);
  const [load, setLoad] = useState<ScopedLoad<T, F>>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  // No answer leaves the read running as far as the page shows (the connection bar says why); it goes again once back.
  const lost = useReadAgain(refresh);
  useEffect(() => {
    if (!generation) { setLoad(undefined); return; }
    if (!active) return;
    const controller = new AbortController();
    const epoch = generation.epoch;
    function finish(commit: () => void) {
      if (controller.signal.aborted) return;
      if (epoch !== generation!.epoch) refresh();
      else commit();
    }
    read(controller.signal).then(data => finish(() => setLoad({ scope: generation, revision, data })),
      error => finish(() => connectionLost(error) ? lost() : setLoad(previous => ({ scope: generation, revision,
        data: previous?.scope === generation ? previous.data : undefined, failure: failed(error) }))));
    return () => controller.abort();
  }, [generation, active, revision, refresh, read, failed, lost]);
  const current = generation && load?.scope === generation ? load : undefined;
  const loading = Boolean(active && generation && current?.revision !== revision);
  function wrote(project?: (data: T) => T) {
    if (!generation) return;
    generation.epoch++;
    if (project) setLoad(previous => previous?.scope === generation && previous.data ? { ...previous, data: project(previous.data) } : previous);
  }
  return { current, loading, refresh, wrote };
}
