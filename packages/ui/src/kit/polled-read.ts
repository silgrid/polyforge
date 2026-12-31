import { useCallback, useState } from 'react';
import { useReadAgain } from './after-outage.ts';
import { connectionLost, HostError, hostJson } from './host-login.ts';
import { usePoll } from './poll.ts';

export async function readDashboard(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  return hostJson(path, { signal });
}

type ReadState<T> = { key: string; value?: T; error?: HostError; reading: boolean };

export function usePolledRead<T>(
  key: string | undefined,
  read: (key: string, signal: AbortSignal) => Promise<T>,
  everyMs?: number,
  token = 0,
) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ReadState<T>>();
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const lost = useReadAgain(refresh);
  usePoll(useCallback(async (signal: AbortSignal) => {
    if (key === undefined) return;
    setState(current => current?.key === key ? { ...current, reading: true } : { key, reading: true });
    try {
      const value = await read(key, signal);
      if (!signal.aborted) setState({ key, value, reading: false });
    } catch (error) {
      if (signal.aborted) return;
      if (everyMs === undefined && connectionLost(error)) {
        lost();
        return;
      }
      setState(current => ({
        key,
        value: current?.key === key ? current.value : undefined,
        error: error instanceof HostError ? error : new HostError('无法读取主机数据。'),
        reading: false,
      }));
    }
  }, [key, read, everyMs, lost]), everyMs, [key, revision, token]);
  const current = key !== undefined && state?.key === key ? state : undefined;
  return {
    value: current?.value,
    error: current?.error,
    reading: key !== undefined && (current?.reading ?? true),
    refresh,
  };
}
