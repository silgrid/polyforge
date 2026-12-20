import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { connectionLost, HostError, hostJson } from '../kit/host-login.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { useReadAgain } from '../kit/after-outage.ts';

export type HarnessRead<T> = { snapshot?: T; error?: string; unsupported?: boolean };

/**
 * Reads one Harness settings document while its tab is active on a desktop: a 404 marks the host as older than that
 * setting, and a read with no answer runs again once the connection is back. `skip` leaves the host unasked; a changed
 * `basis` reads again (a tab switches Harness).
 */
export function useHarnessRead<T>(path: string, read: (value: unknown) => T, active: boolean,
  { skip = false, basis }: { skip?: boolean; basis?: unknown } = {}) {
  const phone = usePhone();
  const [load, setLoad] = useState<HarnessRead<T>>();
  // Counts reads asked for: 「重试」, a reread, and every refused write.
  const [revision, setRevision] = useState(0);
  const retry = () => setRevision(value => value + 1);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(retry);
  useEffect(() => {
    if (!active || phone || skip) return;
    const controller = new AbortController();
    hostJson(path, { signal: controller.signal }).then(data => setLoad({ snapshot: read(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => error instanceof HostError && error.status === 404 ? { unsupported: true }
        : { snapshot: previous?.snapshot, error: errorText(error) });
    });
    return () => controller.abort();
  }, [active, phone, skip, basis, revision, lost, path, read]);
  return { load, setLoad, retry };
}
