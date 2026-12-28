import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { connectionLost, hostJson } from '../kit/host-login.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { useReadAgain } from '../kit/after-outage.ts';

export type HarnessRead<T> = { snapshot?: T; error?: string };

export function useHarnessRead<T>(path: string, read: (value: unknown) => T, active: boolean,
  { skip = false, basis }: { skip?: boolean; basis?: unknown } = {}) {
  const phone = usePhone();
  const [load, setLoad] = useState<HarnessRead<T>>();
  const [revision, setRevision] = useState(0);
  const retry = () => setRevision(value => value + 1);
  const lost = useReadAgain(retry);
  useEffect(() => {
    if (!active || phone || skip) return;
    const controller = new AbortController();
    hostJson(path, { signal: controller.signal }).then(data => setLoad({ snapshot: read(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => ({ snapshot: previous?.snapshot, error: errorText(error) }));
    });
    return () => controller.abort();
  }, [active, phone, skip, basis, revision, lost, path, read]);
  return { load, setLoad, retry };
}
