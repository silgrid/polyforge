import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { connectionRecoveries, subscribeConnection } from '../shared/connection-status.ts';

/**
 * For a place whose read got no answer (host-login.ts connectionLost): it shows nothing of it, as the page's connection
 * bar says it, and calls `lost()`; `again` moves on once every link is up again, so the read's effect, which lists it
 * among its dependencies, reads once more. Nothing moves while no read is waiting.
 */
export function useAfterOutage(): { again: number; lost: () => void } {
  const recoveries = useSyncExternalStore(subscribeConnection, connectionRecoveries);
  // The recovery count when the read failed: the next one is the way back.
  const [waiting, setWaiting] = useState<number>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (waiting === undefined || recoveries === waiting) return;
    setWaiting(undefined);
    setAgain(value => value + 1);
  }, [recoveries, waiting]);
  const lost = useCallback(() => setWaiting(current => current ?? connectionRecoveries()), []);
  return { again, lost };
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
